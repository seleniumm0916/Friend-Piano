'use strict';
// 내 음악 만들기: 오디오 자동 분석, MIDI, 직접 연주로 멜로디를 넣으면 파트를 나눠 혼자 연주 곡으로 추가한다
(() => {
  const NAMES = ['c', 'c#', 'd', 'd#', 'e', 'f', 'f#', 'g', 'g#', 'a', 'a#', 'b'];
  const box = document.createElement('details');
  box.innerHTML = `<summary>🎼 내 음악 만들기</summary>
    <p><b>1. 멜로디 넣기</b> (직접 만들었거나 사용 허락이 있는 곡만)</p>
    <div class="row"><label>자동: 오디오 파일(한 음씩 나는 소리)<input type="file" id="eAudio" accept="audio/*"></label>
    <label>MIDI 파일<input type="file" id="eMidi" accept=".mid,.midi"></label>
    <button type="button" id="eRec">● 건반으로 직접 치기</button></div>
    <p><b>2. 다듬기</b>: c d e = 도레미, 뒤에 ' 는 위, , 는 아래, 숫자는 박, - 는 쉼표</p>
    <textarea id="eMel" rows="5" style="width:100%" aria-label="멜로디"></textarea>
    <p><b>3. 파트 나누기</b></p>
    <div class="row"><label>곡 이름<input id="eName" maxlength="20"></label><label>빠르기<input id="eBpm" type="number" min="40" max="220" value="100"></label><span id="eBand"></span></div>
    <div class="row"><button type="button" id="eSave">곡 추가</button><select id="eList" aria-label="내 곡"></select><button type="button" id="eDel">삭제</button></div>
    <p id="eMsg" aria-live="polite"></p>`;
  document.querySelector('main').appendChild(box);
  const q = id => box.querySelector('#' + id), say = t => { q('eMsg').textContent = t; };
  box.addEventListener('keydown', e => e.stopPropagation());
  const BAND = [['piano:mel', '멜로디'], ['strings:harm', '화음'], ['guitar:arp', '반주'], ['bass:bass', '베이스'], ['drums:drum', '드럼']];
  q('eBand').innerHTML = BAND.map(([v, t], i) => `<label><input type="checkbox" value="${v}" checked${i ? '' : ' disabled'}> ${t}</label>`).join(' ');

  // [{midi, start(박), len(박)}] → 악보 글자. 반 박 단위로 맞추고 겹치면 높은 음을 남긴다
  function write(notes) {
    const half = x => Math.round(x * 2) / 2, at = new Map();
    for (const n of notes) { const s = half(n.start); if (!at.has(s) || at.get(s).midi < n.midi) at.set(s, { ...n, start: s }); }
    const list = [...at.values()].sort((a, b) => a.start - b.start), out = [];
    let pos = list.length ? list[0].start : 0;
    list.forEach((n, i) => {
      if (n.start > pos) out.push('-' + (n.start - pos));
      const next = list[i + 1], len = Math.min(Math.max(0.5, half(n.len)), next ? next.start - n.start : 8);
      let m = n.midi; while (m < 48) m += 12; while (m > 83) m -= 12;
      out.push(NAMES[m % 12] + (m >= 72 ? "'" : m < 60 ? ',' : '') + (len === 1 ? '' : len));
      pos = n.start + len;
    });
    q('eMel').value = out.join(' ');
    say(list.length ? `음 ${list.length}개를 읽었습니다. 확인하고 "곡 추가"를 누르세요.` : '음을 찾지 못했습니다.');
  }

  function readMidi(buf) {
    const d = new DataView(buf); let p = 14;
    if (d.getUint32(0) !== 0x4D546864 || d.getUint16(12) & 0x8000) throw new Error('지원하지 않는 MIDI입니다.');
    const div = d.getUint16(12), tracks = []; let tempo = 0;
    const vlq = () => { let v = 0, b; do { b = d.getUint8(p++); v = v * 128 + (b & 127); } while (b & 128); return v; };
    while (p + 8 <= d.byteLength) {
      const id = d.getUint32(p), end = p + 8 + d.getUint32(p + 4); p += 8;
      if (id === 0x4D54726B) {
        const notes = [], open = {}; let t = 0, st = 0;
        while (p < end) {
          t += vlq();
          if (d.getUint8(p) & 128) st = d.getUint8(p++);
          if (st === 255) { const type = d.getUint8(p++), n = vlq(); if (type === 81 && !tempo) tempo = 60000000 / (d.getUint32(p - 1) & 0xFFFFFF); p += n; }
          else if (st >= 240) { const n = vlq(); p += n; }
          else {
            const cmd = st >> 4, a = d.getUint8(p++), b = cmd === 12 || cmd === 13 ? 0 : d.getUint8(p++), key = (st & 15) * 128 + a;
            if ((st & 15) === 9) continue;               // 드럼 채널 제외
            if (cmd === 9 && b) open[key] = t;
            else if ((cmd === 8 || cmd === 9) && key in open) { notes.push({ midi: a, start: open[key] / div, len: (t - open[key]) / div }); delete open[key]; }
          }
        }
        if (notes.length) tracks.push(notes);
      }
      p = end;
    }
    const avg = l => l.reduce((s, n) => s + n.midi, 0) / l.length;
    tracks.sort((a, b) => avg(b) - avg(a));              // 가장 높은 트랙을 멜로디로 본다
    return { notes: tracks[0] || [], bpm: Math.round(tempo || 120) };
  }

  async function readAudio(file) {
    const a = await getCtx().decodeAudioData(await file.arrayBuffer());
    const d = a.getChannelData(0), rate = a.sampleRate, step = Math.floor(rate * 0.05), bpm = +q('eBpm').value || 100;
    const notes = []; let cur = null;
    const limit = Math.min(d.length - 2048, rate * 90);
    for (let s = 0, i = 0; s < limit; s += step, i++) {
      let energy = 0; for (let k = 0; k < 1024; k++) energy += d[s + k] ** 2;
      let midi = null;
      if (Math.sqrt(energy / 1024) > 0.02) {
        const corr = [], lo = Math.floor(rate / 1000), hi = Math.floor(rate / 120);
        for (let l = lo; l <= hi; l++) { let c = 0, e = 0; for (let k = 0; k < 1024; k += 2) { c += d[s + k] * d[s + k + l]; e += d[s + k] ** 2 + d[s + k + l] ** 2; } corr[l] = 2 * c / (e || 1); }
        const top = Math.max(...corr.slice(lo));
        let l = lo; while (l < hi && corr[l] > 0) l++;    // 첫 봉우리 뒤부터 찾는다
        while (l < hi && corr[l] < top * 0.9) l++;
        while (l < hi && corr[l + 1] > corr[l]) l++;
        if (top > 0.6) midi = Math.round(69 + 12 * Math.log2(rate / l / 440));
      }
      const beat = i * 0.05 * bpm / 60;
      if (cur && cur.midi !== midi) { if (cur.midi && beat - cur.start > 0.2) notes.push({ ...cur, len: beat - cur.start }); cur = null; }
      if (!cur) cur = { midi, start: beat };
    }
    return notes;
  }

  // 직접 치기: 녹음 중에 누른 건반을 적는다
  let rec = null;
  const press = window.noteOn, release = window.noteOff;
  window.noteOn = function (m, ...r) { if (rec) rec.open[m] = performance.now(); return press.call(this, m, ...r); };
  window.noteOff = function (m, ...r) {
    if (rec && rec.open[m]) { const k = (+q('eBpm').value || 100) / 60000; rec.notes.push({ midi: m, start: (rec.open[m] - rec.t0) * k, len: (performance.now() - rec.open[m]) * k }); delete rec.open[m]; }
    return release.call(this, m, ...r);
  };
  q('eRec').onclick = () => {
    q('eRec').blur();
    if (!rec) { rec = { notes: [], open: {}, t0: performance.now() }; q('eRec').textContent = '■ 치기 끝'; say('지금부터 건반을 치세요.'); return; }
    const first = Math.min(...rec.notes.map(n => n.start));
    write(rec.notes.map(n => ({ ...n, start: n.start - first }))); rec = null; q('eRec').textContent = '● 건반으로 직접 치기';
  };
  q('eAudio').onchange = async e => { say('분석 중…'); try { write(await readAudio(e.target.files[0])); } catch (x) { say('오디오를 읽지 못했습니다.'); } e.target.value = ''; };
  q('eMidi').onchange = async e => { try { const m = readMidi(await e.target.files[0].arrayBuffer()); q('eBpm').value = m.bpm; write(m.notes); } catch (x) { say('MIDI를 읽지 못했습니다.'); } e.target.value = ''; };

  // 마디(4박)마다 멜로디와 가장 잘 맞는 코드를 고른다
  function chords(mel) {
    const set = { C: [0, 4, 7], Dm: [2, 5, 9], Em: [4, 7, 11], F: [5, 9, 0], G: [7, 11, 2], Am: [9, 0, 4] }, bars = [];
    let t = 0;
    for (const tok of mel.split(' ')) {
      const m = tok.match(/^([a-g-]#?)[',]?([\d.]*)$/), len = +m[2] || 1, bar = Math.floor(t / 4);
      bars[bar] = bars[bar] || [];
      if (m[1] !== '-') bars[bar].push([NAMES.indexOf(m[1]), len]);
      t += len;
    }
    return Array.from(bars, (b = []) => Object.keys(set).map(c => [c, b.reduce((s, [n, l]) => s + (set[c].includes(n) ? l : 0), 0)]).sort((x, y) => y[1] - x[1])[0][0]).join(' ');
  }

  let mine = [];
  try { mine = JSON.parse(localStorage.getItem('mySongs')) || []; } catch (e) { /* 저장소 없음 */ }
  const store = () => { try { localStorage.setItem('mySongs', JSON.stringify(mine)); } catch (e) { say('저장 공간이 없어 새로고침하면 사라집니다.'); } };
  function show(row) {
    addSong(...row);
    $('soloSong').add(new Option('★ ' + row[1], row[0]));
    q('eList').add(new Option(row[1], row[0]));
  }
  mine.forEach(show);
  q('eSave').onclick = () => {
    const mel = q('eMel').value.trim().split(/\s+/).join(' '), name = q('eName').value.replace(/[<>&"]/g, '').trim();
    if (!name || !mel.split(' ').every(t => /^(c#?|d#?|e|f#?|g#?|a#?|b|-)[',]?(\d+(\.\d+)?)?$/.test(t))) return say('곡 이름과 멜로디 표기를 확인하세요.');
    const band = [...box.querySelectorAll('#eBand input:checked')].map(i => i.value).join(' ');
    const row = ['my' + Date.now() % 1e9, name, '내 음악', Math.min(220, Math.max(40, +q('eBpm').value || 100)), 4, band, chords(mel), mel, 1];
    mine.push(row); store(); show(row);
    $('soloSong').value = row[0]; $('soloSong').dispatchEvent(new Event('change'));
    say(`"${name}"을 혼자 연주 곡 목록에 추가했습니다.`);
  };
  q('eDel').onclick = () => {
    const id = q('eList').value; if (!id) return;
    mine = mine.filter(r => r[0] !== id); delete SONGS[id]; store();
    [q('eList'), $('soloSong')].forEach(s => { const o = [...s.options].find(o => o.value === id); if (o) o.remove(); });
    $('soloSong').dispatchEvent(new Event('change')); say('삭제했습니다.');
  };
})();
