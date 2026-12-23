'use strict';
// 온라인 합주 중계 서버: 소리를 만들지 않고, 한 사람이 친 건반 정보를 같은 방 사람들에게 전달만 한다.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
// 접속을 허용할 사이트 주소(쉼표로 여러 개). 비워 두면 아무 사이트나 접속 가능 → 배포 때는 꼭 설정할 것
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const MAX_PLAYERS = 8;
const rooms = new Map();   // 방 코드 → { pw, players: Map(id → { ws, name }) }
let nextId = 1;

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

const server = http.createServer((req, res) => {          // 호스팅 서비스의 상태 확인용
  const o = req.headers.origin;
  const cors = o && (!ALLOWED.length || ALLOWED.includes(o)) ? { 'Access-Control-Allow-Origin': o } : {};
  if (req.url === '/rooms') {                             // 방 목록: 비공개방과 비밀번호는 내보내지 않는다
    const list = [...rooms].filter(([, r]) => r.type !== 'private' && r.players.size).map(([code, r]) => ({ code, title: r.title, host: (r.players.get(r.host) || {}).name || '', type: r.type, n: r.players.size, max: MAX_PLAYERS }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors });
    return res.end(JSON.stringify(list));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...cors });
  res.end('piano jam server ok');
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16384 });   // 메시지 16KB 초과는 거부

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (ALLOWED.length && !ALLOWED.includes(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

const all = (r, o) => { for (const p of r.players.values()) send(p.ws, o); };
// 차단 목록은 방장에게만, IP는 앞자리만 보여준다
const sendBans = r => {
  const host = r.players.get(r.host);
  if (host) send(host.ws, { t: 'bans', list: [...r.bans].map(([b, x]) => ({ b, name: x.name, ip: x.ip.split(/[.:]/).find(Boolean) + (x.ip.includes('.') ? '.XXX' : ':XXX') })) });
};
const songState = r => all(r, { t: 'song', id: r.song || '', speed: r.speed || 100, key: r.key || 0, ready: [...r.players.values()].filter(p => p.ready).length, total: r.players.size, taken: [...r.players].filter(([, p]) => p.part >= 0).map(([id, p]) => ({ id, name: p.name, part: p.part })) });
const claim = (r, self, part) => {                  // 다른 사람이 고른 파트는 거절. -1은 선택 해제
  if (!Number.isInteger(part) || part < -1 || part > 7) return false;
  if (part >= 0 && [...r.players.values()].some(p => p !== self && p.part === part)) return false;
  self.part = part; return true;
};
const maybeStart = r => {                          // 모두 준비되면 시작
  if (!r.song || !r.players.size || ![...r.players.values()].every(p => p.ready)) return;
  for (const p of r.players.values()) send(p.ws, { t: 'play', id: r.song, part: p.part, speed: r.speed || 100, key: r.key || 0 });
  for (const p of r.players.values()) p.ready = false;
  songState(r);
};
const metroState = r => ({ ...r.metro, elapsed: Date.now() - r.since });

// x-forwarded-for의 앞부분은 접속자가 꾸밀 수 있다. Render는 앞단(Cloudflare)이 넣는 값을 쓴다
function clientIp(req) {
  const h = req.headers;
  if (process.env.RENDER && h['cf-connecting-ip']) return String(h['cf-connecting-ip']);
  if (process.env.TRUST_PROXY && h['x-forwarded-for']) return String(h['x-forwarded-for']).split(',').pop().trim();
  return req.socket.remoteAddress || '';
}

wss.on('connection', (ws, req) => {
  // IP는 서버 메모리에만 둔다
  const ip = clientIp(req);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let me = null, room = null, roomCode = '';
  let lastChat = 0, lastFx = 0;
  let tokens = 60, last = Date.now();                      // 초당 60개까지만 처리(도배 방지)
  setTimeout(() => { if (!me) ws.close(); }, 10000);       // 10초 안에 입장 안 하면 끊음

  const relay = o => { for (const [id, p] of room.players) if (id !== me.id) send(p.ws, o); };

  function join(m) {
    const name = clean(m.name, 12), pw = clean(m.pw, 32);
    const fail = msg => { send(ws, { t: 'error', msg }); ws.close(); };
    if (!name) return fail('닉네임(1~12자)을 입력하세요.');
    let code = clean(m.code, 6), r = rooms.get(code);
    if (m.create) {
      const type = ['public', 'locked', 'private'].includes(m.create.type) ? m.create.type : 'public';
      if (type === 'locked' && !pw) return fail('잠김 방은 비밀번호가 필요합니다.');
      if (rooms.size >= 100) return fail('방이 너무 많습니다. 잠시 후 다시 시도하세요.');
      do code = String(Math.floor(100000 + Math.random() * 900000)); while (rooms.has(code));
      r = { title: clean(m.create.title, 20) || `${name}의 방`, type, pw: type === 'locked' ? pw : '', players: new Map(), bans: new Map(), host: 0, metro: { on: false, bpm: 90, beats: 4 }, since: 0 };
      rooms.set(code, r);
    } else if (!r) return fail('해당 코드의 방이 없습니다.');
    else if (r.type === 'locked' && r.pw !== pw) return fail('방 비밀번호가 맞지 않습니다.');
    const cid = clean(m.cid, 40);
    if ([...r.bans.values()].some(b => b.ip === ip || (cid && b.cid === cid))) return fail('이 방에서 차단되었습니다.');
    if (m.rejoin && cid) {                                 // 새로고침: 아직 안 끊긴 내 이전 접속을 정리
      for (const [id, p] of r.players) {
        if (p.cid !== cid || p.name !== name) continue;
        r.players.delete(id);
        for (const q of r.players.values()) send(q.ws, { t: 'leave', id });
        if (r.host === id) { r.host = 0; r.old = { cid, until: Date.now() + 30000 }; }
        p.ws.terminate();
      }
    }
    if (r.players.size >= MAX_PLAYERS) return fail(`방이 가득 찼습니다. (최대 ${MAX_PLAYERS}명)`);
    if ([...r.players.values()].some(p => p.name === name)) return fail('이미 사용 중인 닉네임입니다.');
    clearTimeout(r.timer);                                  // 새로고침으로 돌아온 경우 방 삭제 취소
    room = r; roomCode = code; me = { id: nextId++, name, cid };
    r.players.set(me.id, { ws, name, cid, ip, part: -1 });
    if (!r.host) r.host = me.id;                           // 처음 들어온 사람(만든 사람)이 방장
    send(ws, { t: 'joined', host: r.host, metro: metroState(r), id: me.id, room: code, title: r.title, type: r.type, players: [...r.players].filter(([id]) => id !== me.id).map(([id, p]) => ({ id, name: p.name })) });
    relay({ t: 'peer-join', id: me.id, name });
    if (r.old && cid && r.old.cid === cid && Date.now() < r.old.until) {   // 방장이 30초 안에 돌아오면 다시 방장
      r.host = me.id; r.old = null; all(r, { t: 'host', id: me.id });
    }
    if (r.host === me.id) sendBans(r);
    songState(r);
  }

  ws.on('message', raw => {
    const now = Date.now();
    tokens = Math.min(60, tokens + (now - last) * 0.06); last = now;
    tokens -= 1;
    if (tokens < -120) { tokens = -120; return; }
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    // 한도를 넘어도 '건반 뗌'과 '페달 뗌'은 전달해야 소리가 계속 남지 않는다
    if (tokens < 0 && !((m.t === 'note' && m.k === 'off') || (m.t === 'pedal' && !m.on))) return;
    if (!me) { if (m.t === 'join') join(m); return; }
    if (!room.players.has(me.id)) return;                   // 내보낸 사람의 남은 메시지는 무시
    if (m.t === 'chat') {
      const text = String(m.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      if (text && now - lastChat >= 500) { lastChat = now; all(room, { t: 'chat', name: me.name, text }); }
    } else if (m.t === 'pick') {
      if (room.host !== me.id) return;
      room.song = /^[a-z]{0,12}$/.test(m.id) ? m.id : '';
      for (const p of room.players.values()) { p.ready = false; p.part = -1; }
      songState(room);
    } else if (m.t === 'speed') {                          // 합주 속도(%)는 방장만 바꾼다
      if (room.host === me.id && [50, 60, 70, 80, 90, 100, 120].includes(m.v)) {
        room.speed = m.v;
        for (const p of room.players.values()) p.ready = false;
      }
      songState(room);
    } else if (m.t === 'key') {                            // 조옮김(반음)은 방장만 바꾼다
      if (room.host === me.id && Number.isInteger(m.v) && m.v >= -6 && m.v <= 6) {
        room.key = m.v;
        for (const p of room.players.values()) p.ready = false;
      }
      songState(room);
    } else if (m.t === 'ctl') {                            // 합주 일시정지·계속·멈춤은 방장만
      if (room.host === me.id && ['pause', 'resume', 'stop'].includes(m.v)) all(room, { t: 'ctl', v: m.v });
    } else if (m.t === 'suggest') {
      if (/^[a-z]{1,12}$/.test(m.id) && now - lastFx >= 300) { lastFx = now; all(room, { t: 'suggest', id: m.id, name: me.name }); }
    } else if (m.t === 'part') {
      const self = room.players.get(me.id);
      if (room.song && claim(room, self, m.part)) self.ready = false;
      songState(room);                                      // 거절돼도 최신 상태를 다시 알려준다
    } else if (m.t === 'ready') {
      const self = room.players.get(me.id);
      self.ready = !!m.on && !!room.song && claim(room, self, m.part);
      songState(room);
      maybeStart(room);
    } else if (m.t === 'count') {
      if (room.host === me.id) all(room, { t: 'count' });
    } else if (m.t === 'react') {
      if (['👏', '🔥', '😂', '❤️'].includes(m.e) && now - lastFx >= 300) { lastFx = now; all(room, { t: 'react', e: m.e, name: me.name }); }
    } else if (m.t === 'battle') {                          // 리듬게임 악보 [[시각, 음], …]
      if (Array.isArray(m.notes) && m.notes.length && m.notes.length <= 600 && m.notes.every(n => Array.isArray(n) && n[0] >= 0 && n[0] <= 600 && Number.isInteger(n[1]) && n[1] >= 0 && n[1] <= 127))
        all(room, { t: 'battle', name: me.name, notes: m.notes.map(n => [+n[0], n[1]]) });
    } else if (m.t === 'score') {
      if (Number.isInteger(m.score) && Number.isInteger(m.acc)) all(room, { t: 'chat', name: '🏆 ' + me.name, text: `${m.score}점, 정확도 ${m.acc}%` });
    } else if (m.t === 'kick' || m.t === 'ban') {
      const target = room.players.get(m.id);
      if (room.host !== me.id || m.id === me.id || !target) return;
      if (m.t === 'ban') {
        room.bans.set(nextId++, { name: target.name, ip: target.ip, cid: target.cid });
        sendBans(room);
      }
      send(target.ws, { t: 'kicked', msg: m.t === 'ban' ? '방장이 차단했습니다.' : '방장이 내보냈습니다.' });
      target.ws.close();
    } else if (m.t === 'unban') {
      if (room.host === me.id && room.bans.delete(m.b)) sendBans(room);
    } else if (m.t === 'metro') {
      if (room.host !== me.id) return;
      const bpm = Math.round(Number(m.bpm)), beats = Number(m.beats);
      if (!(bpm >= 40 && bpm <= 240) || ![2, 3, 4, 6].includes(beats)) return;
      room.metro = { on: !!m.on, bpm, beats }; room.since = now;
      all(room, { t: 'metro', metro: metroState(room) });
    } else if (m.t === 'note') {                                  // 건반 누름/뗌: 값 검사 후 같은 방 사람들에게 전달
      const k = m.k === 'on' ? 'on' : m.k === 'off' ? 'off' : null;
      const midi = Number.isInteger(m.m) ? m.m : -1;
      const clip = Number.isInteger(m.c) ? m.c : undefined;
      if (!k || midi < 0 || midi > 127 || (clip !== undefined && (clip < 0 || clip > 31))) return;
      relay({ t: 'note', id: me.id, k, m: midi, c: clip, p: !!m.p, rv: +m.rv || 0, len: +m.len || 0, rel: +m.rel || 0, loop: !!m.loop, v: Math.min(1.4, Math.max(0, Number(m.v ?? 0.7) || 0)), i: clean(m.i, 12) });
    } else if (m.t === 'smp') {                            // 녹음한 소리 조각 전달
      const ok = [m.s, m.r, m.i, m.n].every(Number.isInteger) && m.s >= 0 && m.s <= 32 && m.r >= 0 && m.r <= 127 && m.n <= 32 && m.i >= 0 && m.i < m.n;
      if (ok && typeof m.d === 'string' && m.d.length <= 12000) relay({ t: 'smp', id: me.id, s: m.s, r: m.r, i: m.i, n: m.n, d: m.d });
    } else if (m.t === 'pedal') {
      relay({ t: 'pedal', id: me.id, on: !!m.on });
    }
  });

  ws.on('close', () => {
    if (!room) return;
    room.players.delete(me.id);
    relay({ t: 'leave', id: me.id });
    songState(room);                                        // 나간 사람의 파트를 비운다
    maybeStart(room);
    if (room.host === me.id) {
      room.old = { cid: me.cid, until: Date.now() + 30000 };
      room.host = room.players.size ? room.players.keys().next().value : 0;
      if (room.host) { all(room, { t: 'host', id: room.host }); sendBans(room); }
    }
    if (!room.players.size) {                              // 빈 방은 30초 뒤 정리(새로고침 대비)
      const r = room, code = roomCode;
      r.timer = setTimeout(() => { if (!r.players.size) rooms.delete(code); }, 30000);
    }
  });
  ws.on('error', () => {});
});

setInterval(() => {                                        // 응답 없는 접속 정리 + 연결 유지
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`합주 서버 시작: 포트 ${PORT}` + (ALLOWED.length ? `, 허용 사이트: ${ALLOWED.join(', ')}` : ' (모든 사이트 허용)')));
