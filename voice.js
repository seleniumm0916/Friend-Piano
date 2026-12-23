'use strict';
// 내 목소리로 가사 부르기: 29개 소리를 녹음해 초성·중성·받침을 조합한다 (AI 모델 아님)
const Voice = (() => {
  const VOW = [...'아야어여오요우유으이애에'], CON = [...'가나다라마바사자차카타파하'], END = [...'안암앙알'];
  const ABC = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  const bank = {};                       // 이름 → { buf, f(음높이 Hz) }
  let db = null, ctxOf = () => getCtx();

  // 한글 한 글자 → 조합할 녹음 이름
  function parts(ch) {
    const n = ch.charCodeAt(0) - 0xAC00;
    if (n < 0 || n > 11171) return null;
    const L = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'[Math.floor(n / 588)];
    const on = { ㄱ:'가', ㄲ:'가', ㄴ:'나', ㄷ:'다', ㄸ:'다', ㄹ:'라', ㅁ:'마', ㅂ:'바', ㅃ:'바', ㅅ:'사', ㅆ:'사', ㅈ:'자', ㅉ:'자', ㅊ:'차', ㅋ:'카', ㅌ:'타', ㅍ:'파', ㅎ:'하' }[L] || '';
    const V = ['아','애','야','애','어','에','여','에','오','오아','오애','오에','요','우','우어','우에','우이','유','으','으이','이'][Math.floor(n % 588 / 28)];
    const T = n % 28;                    // 받침 번호
    const end = !T ? '' : [4,5,6].includes(T) ? '안' : [10,16].includes(T) ? '암' : T === 21 ? '앙' : [8,11,12,13,15].includes(T) ? '알' : 'stop';
    return { on, vow: [...V], end };
  }

  function pitch(d, rate) {              // 가운데 부분의 자기상관으로 음높이 추정
    const a = Math.floor(d.length * 0.4), N = Math.min(2048, d.length - a - 700);
    let best = 0, lag = 0;
    for (let l = Math.floor(rate / 450); l < rate / 70 && N > 0; l++) {
      let s = 0, e = 0;
      for (let i = 0; i < N; i++) { s += d[a + i] * d[a + i + l]; e += d[a + i + l] ** 2; }
      const v = s / Math.sqrt(e || 1);
      if (v > best * 1.05) { best = v; lag = l; }
    }
    return lag ? rate / lag : 200;
  }
  function keep(name, data, rate) {
    const buf = ctxOf().createBuffer(1, data.length, rate);
    buf.copyToChannel(data, 0);
    bank[name] = { buf, f: pitch(data, rate) };
  }
  function trim(d) {                     // 앞뒤 무음 제거 + 크기 맞춤
    let peak = 0; for (const x of d) peak = Math.max(peak, Math.abs(x));
    if (peak < 0.02) return null;
    let a = 0, b = d.length - 1;
    while (Math.abs(d[a]) < peak * 0.08) a++;
    while (Math.abs(d[b]) < peak * 0.08) b--;
    return d.slice(a, b + 1).map(x => x * 0.7 / peak);
  }
  async function record(name) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(stream), chunks = [];
    rec.ondataavailable = e => chunks.push(e.data);
    const done = new Promise(r => { rec.onstop = r; });
    rec.start(); setTimeout(() => rec.stop(), 1500);
    await done; stream.getTracks().forEach(t => t.stop());
    const audio = await ctxOf().decodeAudioData(await new Blob(chunks).arrayBuffer());
    const data = trim(audio.getChannelData(0));
    if (!data || data.length < audio.sampleRate * 0.15) throw new Error('소리가 너무 작거나 짧아요. 다시 녹음하세요.');
    keep(name, data, audio.sampleRate);
    if (db) db.transaction('v', 'readwrite').objectStore('v').put({ data, rate: audio.sampleRate }, name);
  }

  // 녹음 조각 하나를 t부터 len초 재생. from은 시작 위치(초), loop는 긴 음 늘이기
  function piece(name, t, len, rate, from = 0, loop = false) {
    const c = ctxOf(), s = c.createBufferSource(), g = c.createGain(), b = bank[name].buf;
    s.buffer = b; s.playbackRate.value = rate;
    if (loop) { s.loop = true; s.loopStart = b.duration * 0.35; s.loopEnd = b.duration * 0.75; }
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(1, t + 0.015);
    g.gain.setValueAtTime(1, t + Math.max(0.02, len - 0.03)); g.gain.linearRampToValueAtTime(0, t + len + 0.01);
    s.connect(g); g.connect(typeof outBus !== 'undefined' && outBus ? outBus : c.destination);
    s.start(t, from); s.stop(t + len + 0.02);
  }
  function sing(ch, midi, dur) {
    const c = ctxOf(), t = c.currentTime + 0.01, up = ch.toUpperCase();
    if (bank[up] && ABC.includes(up)) { piece(up, t, Math.min(dur, bank[up].buf.duration), 1); return; }
    const p = parts(ch);
    if (!p || p.vow.some(v => !bank[v])) return;
    let f = 440 * 2 ** ((midi - 69) / 12);
    const base = bank[p.vow[p.vow.length - 1]].f;
    while (f > base * 1.42) f /= 2;      // 내 목소리 음역에 가까운 옥타브로
    while (f < base / 1.42) f *= 2;
    let at = t, left = Math.max(0.15, dur);
    if (p.on && bank[p.on]) { piece(p.on, at, 0.1, f / bank[p.on].f); at += 0.085; left -= 0.085; }
    const tail = p.end && p.end !== 'stop' && bank[p.end] ? Math.min(0.18, left * 0.4) : 0;
    if (p.vow.length > 1) { const v = p.vow[0]; piece(v, at, 0.08, f / bank[v].f, bank[v].buf.duration * 0.3); at += 0.065; left -= 0.065; }
    const v = p.vow[p.vow.length - 1], vlen = Math.max(0.05, left - tail - (p.end === 'stop' ? 0.08 : 0));
    piece(v, at, vlen, f / bank[v].f, p.on || p.vow.length > 1 ? bank[v].buf.duration * 0.3 : 0, true);
    if (tail) { const d = bank[p.end].buf.duration; piece(p.end, at + vlen - 0.02, tail, f / bank[p.end].f, Math.max(0, d - tail * f / bank[p.end].f)); }
  }

  // ── 게임 연결 ──
  const lyricsOf = id => { try { return localStorage.getItem('lyric:' + id) || ''; } catch (e) { return ''; } };
  let auto = true;
  function attach(run, id, partNo) {     // 멜로디 파트의 음마다 글자를 하나씩 붙인다 ( - 는 건너뜀 )
    if (partNo > 0) return;
    const chars = [...lyricsOf(id).replace(/[^가-힣A-Za-z-]/g, '')];
    run.seq.forEach((n, i) => { if (chars[i] && chars[i] !== '-') n.syl = chars[i]; });
  }
  function tick(n, now) { if (auto && n.syl && !n.sung && now >= n.at) { n.sung = true; sing(n.syl, n.midi, n.dur); } }
  function hit(n) { if (!auto && n.syl) sing(n.syl, n.midi, n.dur); }

  // ── 화면 ──
  function ui() {
    const box = document.createElement('details');
    box.innerHTML = `<summary>🎤 내 목소리로 가사 부르기</summary>
      <p>본인 또는 허락받은 사람의 목소리만 녹음하세요. 버튼을 누르고 1.5초 안에 그 글자를 길게 말해 주세요. 녹음은 이 브라우저에만 저장됩니다.</p>
      <div id="vList"></div><p id="vMsg" aria-live="polite"></p>
      <div><select id="vSong" aria-label="가사를 넣을 곡">${(window.SONG_LIST || []).map(s => `<option value="${s[0]}">${s[1]}</option>`).join('')}</select>
      <label><input type="checkbox" id="vAuto" checked> 자동으로 부르기 (끄면 음을 맞게 칠 때 재생)</label></div>
      <textarea id="vText" rows="3" style="width:100%" placeholder="음 하나에 한 글자. 건너뛸 음은 -  (예: 라라라-라)"></textarea>
      <button type="button" id="vTest">가사 첫 8글자 들어보기</button>`;
    document.getElementById('fall').parentElement.appendChild(box);
    const $v = id => box.querySelector('#' + id), say = m => { $v('vMsg').textContent = m; };
    let busy = false;
    const mark = () => box.querySelectorAll('[data-n]').forEach(b => { b.textContent = (bank[b.dataset.n] ? '✓ ' : '') + b.dataset.n; });
    for (const [title, names] of [['모음', VOW], ['자음', CON], ['받침', END], ['알파벳(선택)', ABC]]) {
      const row = document.createElement('div'); row.append(title + ' ');
      for (const name of names) {
        const b = document.createElement('button'); b.type = 'button'; b.dataset.n = name;
        b.onclick = async () => {
          if (busy) return; busy = true; say(`"${name}" 녹음 중…`);
          try { await record(name); say(`"${name}" 저장됨`); } catch (e) { say(e.message); }
          busy = false; mark();
        };
        row.appendChild(b);
      }
      $v('vList').appendChild(row);
    }
    const load = () => { $v('vText').value = lyricsOf($v('vSong').value); };
    $v('vSong').onchange = load; load();
    $v('vText').oninput = () => { try { localStorage.setItem('lyric:' + $v('vSong').value, $v('vText').value); } catch (e) { say('가사를 저장할 수 없어요.'); } };
    $v('vText').onkeydown = e => e.stopPropagation();   // 가사 입력 중에는 건반이 울리지 않게
    $v('vAuto').onchange = () => { auto = $v('vAuto').checked; };
    $v('vTest').onclick = () => [...$v('vText').value.replace(/[^가-힣A-Za-z]/g, '')].slice(0, 8).forEach((ch, i) => setTimeout(() => sing(ch, 60, 0.45), i * 500));
    mark();
    const open = indexedDB.open('voice', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('v');
    open.onsuccess = () => {
      db = open.result;
      db.transaction('v').objectStore('v').openCursor().onsuccess = e => {
        const cur = e.target.result;
        if (!cur) { mark(); return; }
        keep(cur.key, cur.value.data, cur.value.rate); cur.continue();
      };
    };
  }
  if (typeof document !== 'undefined') ui();
  return { attach, tick, hit, parts };
})();
if (typeof window !== 'undefined') window.Voice = Voice;
