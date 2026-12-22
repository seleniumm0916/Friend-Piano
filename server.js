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
    const list = [...rooms].filter(([, r]) => r.type !== 'private').map(([code, r]) => ({ code, title: r.title, type: r.type, n: r.players.size, max: MAX_PLAYERS }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors });
    return res.end(JSON.stringify(list));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...cors });
  res.end('piano jam server ok');
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });   // 메시지 1KB 초과는 거부

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (ALLOWED.length && !ALLOWED.includes(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let me = null, room = null, roomCode = '';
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
      r = { title: clean(m.create.title, 20) || `${name}의 방`, type, pw: type === 'locked' ? pw : '', players: new Map() };
      rooms.set(code, r);
    } else if (!r) return fail('해당 코드의 방이 없습니다.');
    else if (r.type === 'locked' && r.pw !== pw) return fail('방 비밀번호가 맞지 않습니다.');
    if (r.players.size >= MAX_PLAYERS) return fail(`방이 가득 찼습니다. (최대 ${MAX_PLAYERS}명)`);
    if ([...r.players.values()].some(p => p.name === name)) return fail('이미 사용 중인 닉네임입니다.');
    room = r; roomCode = code; me = { id: nextId++, name };
    r.players.set(me.id, { ws, name });
    send(ws, { t: 'joined', id: me.id, room: code, title: r.title, type: r.type, players: [...r.players].filter(([id]) => id !== me.id).map(([id, p]) => ({ id, name: p.name })) });
    relay({ t: 'peer-join', id: me.id, name });
  }

  ws.on('message', raw => {
    const now = Date.now();
    tokens = Math.min(60, tokens + (now - last) * 0.06); last = now;
    if (--tokens < 0) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (!me) { if (m.t === 'join') join(m); return; }
    if (m.t === 'note') {                                  // 건반 누름/뗌: 값 검사 후 같은 방 사람들에게 전달
      const k = m.k === 'on' ? 'on' : m.k === 'off' ? 'off' : null;
      const midi = Number.isInteger(m.m) ? m.m : -1;
      const clip = Number.isInteger(m.c) ? m.c : undefined;
      if (!k || midi < 0 || midi > 127 || (clip !== undefined && (clip < 0 || clip > 31))) return;
      relay({ t: 'note', id: me.id, k, m: midi, c: clip, i: clean(m.i, 12) });
    } else if (m.t === 'pedal') {
      relay({ t: 'pedal', id: me.id, on: !!m.on });
    }
  });

  ws.on('close', () => {
    if (!room) return;
    room.players.delete(me.id);
    relay({ t: 'leave', id: me.id });
    if (!room.players.size) rooms.delete(roomCode);        // 빈 방은 정리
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
