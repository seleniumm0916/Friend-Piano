'use strict';
// 내 악기 만들기: 건반마다 원하는 소리를 지정해 하나의 악기로 저장한다
(() => {
  const MAX = 32;                                       // 한 악기에 넣는 서로 다른 소리 수(합주 서버가 받는 한도)
  const css = document.createElement('style');
  css.textContent = `
  #kitDlg { width:min(1120px, calc(100vw - 24px)); max-height:92vh; border:0; border-radius:12px; background:var(--panel); color:var(--ink); padding:16px 18px; }
  #kitDlg::backdrop { background:rgb(27 42 58 / .5); }
  #kitDlg h2 { margin:0; font-size:1.15rem; }
  #kitDlg h3 { margin:14px 0 6px; font-size:.95rem; }
  #kitDlg input:not([type=checkbox]):not([type=range]):not([type=file]), #kitDlg select { font:inherit; padding:7px 9px; border:1px solid var(--line); border-radius:6px; background:#fff; color:var(--ink); }
  #kitDlg label:not(.filebtn) { white-space:nowrap; flex-direction:row; align-items:center; gap:6px; }
  #kitDlg .push { margin-left:auto; }
  #kitDlg .main { background:var(--wave); border-color:var(--wave); color:#fff; font-weight:600; }
  #kitWrap { overflow-x:auto; margin:12px 0; }
  #kitKeys { position:relative; display:flex; height:170px; min-width:960px; }
  #kitKeys > div { cursor:pointer; touch-action:manipulation; }
  #kitKeys span { writing-mode:vertical-rl; font-weight:600; font-size:.74rem; max-height:84px; overflow:hidden; white-space:nowrap; margin-bottom:6px; }
  #kitKeys .white, #kitKeys .black { flex-direction:column; align-items:center; justify-content:flex-end; }
  #kitKeys .set.white { background:#ffd9a0; color:#5b3300; }
  #kitKeys .set.black { background:#b8610f; color:#fff; }
  #kitKeys .sel { box-shadow:inset 0 0 0 4px var(--wave); }
  #kitNow { background:#fff; border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
  #kitNow b { min-width:9em; }
  .kitCols { display:grid; grid-template-columns:1fr 1fr; gap:0 24px; }
  .kitPads { display:flex; flex-wrap:wrap; gap:6px; }
  .kitPads button { padding:6px 11px; }
  #kitMsg { min-height:1.5em; margin:10px 0 0; } #kitMsg.err { color:var(--rec); font-weight:600; }
  @media (max-width:760px) { .kitCols { grid-template-columns:1fr; } }`;
  document.head.appendChild(css);
  const openBtn = document.createElement('button');
  openBtn.type = 'button'; openBtn.id = 'kitOpen'; openBtn.textContent = '🎹 내 악기 만들기';
  $('pianoWrap').before(openBtn);
  const dlg = document.createElement('dialog'); dlg.id = 'kitDlg';
  dlg.innerHTML = `
  <div class="row"><h2>내 악기 만들기</h2><select id="kitSel" aria-label="편집할 악기"></select><label>이름 <input type="text" id="kitName" maxlength="14" style="width:150px"></label>
    <button type="button" id="kitSave" class="main push">저장하고 연주</button><button type="button" id="kitDel">악기 삭제</button><button type="button" id="kitClose">닫기</button></div>
  <div id="kitWrap"><div id="kitKeys"></div></div>
  <div id="kitNow" class="row"><b id="kitWhich"></b><button type="button" id="kitHear">▶ 듣기</button><label>높이 <input type="range" id="kitSemi" min="-12" max="12" step="1"><span id="kitSemiVal"></span></label><button type="button" id="kitClear">이 건반 비우기</button>
    <label class="push"><input type="checkbox" id="kitNext" checked> 넣은 뒤 다음 건반으로</label></div>
  <div class="kitCols"><div>
    <h3>내 조각</h3><div class="row"><select id="kitSet" aria-label="조각 세트"></select><button type="button" id="kitFill">선택한 건반부터 흰 건반에 차례로 넣기</button></div><div class="kitPads" id="kitClips" style="margin-top:8px"></div>
    <h3>새 소리</h3><div class="row"><button type="button" id="kitMic">● 마이크로 녹음</button><label class="filebtn">오디오 파일 넣기<input type="file" id="kitFile" accept="audio/*" multiple></label></div>
    <h3>악기 전체 설정</h3><div class="row"><label>비어 있는 건반 <select id="kitBase"></select></label><label><input type="checkbox" id="kitHold"> 손을 떼면 멈추기</label></div>
  </div><div>
    <h3>악기 소리 (선택한 건반의 음높이로)</h3><div class="row"><select id="kitInst" aria-label="악기"></select><button type="button" id="kitInstAdd">넣기</button></div>
    <h3>드럼</h3><div class="kitPads" id="kitDrums"></div><h3>퍼커션</h3><div class="kitPads" id="kitPerc"></div>
  </div></div><p id="kitMsg" role="status"></p>`;
  document.body.appendChild(dlg);
  const q = id => dlg.querySelector('#' + id), say = (t, err) => { q('kitMsg').textContent = t; q('kitMsg').className = err ? 'err' : ''; };
  dlg.addEventListener('click', e => { const b = e.target.closest('button'); if (b) b.blur(); });
  dlg.addEventListener('change', e => { if (e.target.matches('select,[type=checkbox],[type=range]')) e.target.blur(); });

  // D = 편집 중인 악기. map: 건반 → { name, buffer, semi }
  const blank = () => ({ id: '', name: '', base: '', hold: false, map: {} });
  let D = blank(), at = 60, dirty = false, voice = null;
  const heard = x => applyFx(x.buffer, x.semi || 0, 1);
  function hear(x) {
    if (voice) try { voice.stop(); } catch (e) { /* 이미 끝남 */ }
    if (!x) return; const c = getCtx(); voice = c.createBufferSource(); voice.buffer = heard(x); voice.connect(masterGain); voice.start();
  }
  const keys = q('kitKeys');
  for (const k of $('piano').children) { const d = k.cloneNode(false); d.dataset.n = d.dataset.midi; delete d.dataset.midi; d.classList.remove('on', 'rem'); keys.appendChild(d); }
  keys.onclick = e => { const k = e.target.closest('[data-n]'); if (k) pick(+k.dataset.n); };
  function pick(m) { at = m; ui(); hear(D.map[m]); }
  function ui() {
    for (const k of keys.children) {
      const m = +k.dataset.n, x = D.map[m]; k.textContent = '';
      if (x) { const s = document.createElement('span'); s.textContent = x.name; k.append(s); }
      k.append(keyName(m)); k.classList.toggle('set', !!x); k.classList.toggle('sel', m === at);
    }
    const x = D.map[at];
    q('kitWhich').textContent = `${midiName(at)} (${keyName(at).replace('␣', 'Space+')}): ${x ? x.name : '비어 있음'}`;
    q('kitHear').disabled = q('kitClear').disabled = q('kitSemi').disabled = !x; q('kitSemi').value = x ? x.semi || 0 : 0; q('kitSemiVal').textContent = `${q('kitSemi').value}반음`;
    q('kitName').value = D.name; q('kitBase').value = D.base; q('kitHold').checked = D.hold; q('kitDel').disabled = !D.id;
  }
  const kinds = map => { const l = []; for (const x of Object.values(map)) if (!l.some(y => y.buffer === x.buffer && (y.semi || 0) === (x.semi || 0))) l.push(x); return l; };
  function put(name, buffer, quiet) {                   // 고른 건반에 넣고 다음 건반으로
    const next = { ...D.map, [at]: { name, buffer, semi: 0 } };
    if (kinds(next).length > MAX) { say(`한 악기에는 서로 다른 소리를 ${MAX}개까지 넣을 수 있습니다.`, true); return false; }
    D.map = next; dirty = true; if (!quiet) hear(D.map[at]);
    say(`${midiName(at)}에 "${name}"을 넣었습니다.`);
    if (q('kitNext').checked && at < LAST_MIDI) at++;
    ui(); return true;
  }
  q('kitHear').onclick = () => hear(D.map[at]);
  q('kitClear').onclick = () => { delete D.map[at]; dirty = true; ui(); };
  q('kitSemi').oninput = () => { q('kitSemiVal').textContent = `${q('kitSemi').value}반음`; };
  q('kitSemi').onchange = () => {
    const old = D.map[at], next = { ...D.map, [at]: { ...old, semi: +q('kitSemi').value } };
    if (kinds(next).length > MAX) { say(`서로 다른 소리는 ${MAX}개까지입니다.`, true); return ui(); }
    D.map = next; dirty = true; ui(); hear(D.map[at]);
  };
  q('kitName').oninput = () => { D.name = q('kitName').value; dirty = true; };
  q('kitBase').onchange = () => { D.base = q('kitBase').value; dirty = true; };
  q('kitHold').onchange = () => { D.hold = q('kitHold').checked; dirty = true; };

  // ── 넣을 소리들 ──
  function pads(box, list) { box.textContent = list.length ? '' : '조각이 없습니다. "내 소리 만들기"에서 먼저 만들어 주세요.'; for (const [name, get] of list) { const b = document.createElement('button'); b.type = 'button'; b.textContent = name; b.onclick = () => put(name, get()); box.appendChild(b); } }
  for (const [id, kit] of [['kitDrums', 'drums'], ['kitPerc', 'perc']]) pads(q(id), kits[kit].sounds.map((s, i) => [s[0], () => drumCopy(kit, i)]));
  const copies = {};                                    // 합주 중 드럼 볼륨 자동 조절에 영향받지 않게 복사본을 쓴다
  function drumCopy(kit, i) {
    const k = kit + i; if (copies[k]) return copies[k];
    const src = kitBufs(kit)[i], b = new AudioBuffer({ length: src.length, sampleRate: src.sampleRate, numberOfChannels: 1 });
    b.copyToChannel(kit === 'drums' && drumOrig ? drumOrig[i] : src.getChannelData(0), 0); return copies[k] = b;
  }
  const setNow = () => sets[+q('kitSet').value] || sets[0];
  function clipPads() { pads(q('kitClips'), setNow().map(c => [c.name, () => played(c)])); q('kitFill').disabled = !setNow().length; }
  q('kitSet').onchange = clipPads;
  q('kitFill').onclick = () => {
    const list = setNow(); let n = 0; const auto = q('kitNext').checked, from = at; q('kitNext').checked = false;
    for (const c of list) {
      while (at <= LAST_MIDI && isBlackKey(at)) at++;
      if (at > LAST_MIDI || !put(c.name, played(c), true)) break;
      n++; at++;
    }
    q('kitNext').checked = auto; at = Math.min(LAST_MIDI, from); ui();
    if (n) say(n < list.length ? `자리가 모자라 조각 ${n}개만 넣었습니다.` : `조각 ${n}개를 차례로 넣었습니다.`, n < list.length);
  };
  function instBuffer(inst, midi) {                     // 악기 소리를 그 음높이로 2.5초 만든다
    const hit = sfNear(inst, midi), src = hit ? hit[1] : presets[inst] || presets.piano, root = hit ? hit[0] : presetRoot[inst] || 60, loop = !hit && sustainedPresets.has(inst);
    const d = src.getChannelData(0), sr = 44100, step = 2 ** ((midi - root) / 12) * src.sampleRate / sr, n = Math.floor(loop ? sr * 2.5 : Math.min(sr * 2.5, (d.length - 1) / step));
    const b = new AudioBuffer({ length: Math.max(1, n), sampleRate: sr, numberOfChannels: 1 }), o = b.getChannelData(0), fade = Math.min(n / 2, sr * 0.3);
    for (let i = 0; i < n; i++) { const t = i * step % d.length, a = Math.floor(t), v = d[a], w = d[(a + 1) % d.length]; o[i] = (v + (w - v) * (t - a)) * Math.min(1, i / 200, (n - i) / fade); }
    return b;
  }
  const names = Object.entries(INST).filter(([k]) => k !== 'drums');
  q('kitInst').innerHTML = names.map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  q('kitInst').onchange = () => sfLoad(q('kitInst').value);      // 실제 음원을 미리 받아 둔다
  q('kitInstAdd').onclick = () => { const i = q('kitInst').value; put(`${INST[i]} ${SOL12[at % 12]}`, instBuffer(i, at)); };

  function cutQuiet(buf, maxSec) {                      // 앞뒤 조용한 부분을 자르고 크기를 맞춘다
    const d = buf.getChannelData(0); let peak = 0; for (const v of d) peak = Math.max(peak, Math.abs(v));
    if (peak < 0.01) throw new Error('소리가 너무 작습니다. 다시 해 주세요.');
    let a = 0, b = d.length - 1; while (Math.abs(d[a]) < peak * 0.05) a++; while (Math.abs(d[b]) < peak * 0.03) b--;
    return sliceBuffer(buf, a / d.length, Math.min(b + 1, a + maxSec * buf.sampleRate) / d.length);
  }
  let mic = null;
  q('kitMic').onclick = async () => {
    if (mic) return mic.stop();
    let stream; try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); } catch (e) { return say('마이크를 쓸 수 없습니다. 브라우저의 마이크 권한을 확인하세요.', true); }
    const rec = mic = new MediaRecorder(stream), chunks = [], stopAt = setTimeout(() => rec.stop(), 8000);
    rec.ondataavailable = e => chunks.push(e.data);
    rec.onstop = async () => {
      clearTimeout(stopAt); mic = null; stream.getTracks().forEach(t => t.stop()); q('kitMic').textContent = '● 마이크로 녹음';
      if (!dlg.open) return;
      try { put(`녹음 ${++recNo}`, cutQuiet(await getCtx().decodeAudioData(await new Blob(chunks, { type: rec.mimeType }).arrayBuffer()), 8)); } catch (e) { say(e.message, true); }
    };
    rec.start(); q('kitMic').textContent = '■ 녹음 끝내기'; say(`${midiName(at)}에 넣을 소리를 녹음하는 중… (최대 8초)`);
  };
  let recNo = 0;
  q('kitFile').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    for (const f of files) { try { if (!put(f.name.replace(/\.[^.]+$/, '').slice(0, 12), cutQuiet(await getCtx().decodeAudioData(await f.arrayBuffer()), 8))) break; } catch (x) { say(`${f.name}: 소리를 읽지 못했습니다.`, true); } }
  };

  // ── 저장 / 목록 ──
  const group = document.createElement('optgroup'); group.label = '내 악기'; $('soundSel').prepend(group);
  const mineKits = () => Object.entries(kits).filter(([, k]) => k.custom);
  function register(id, o) {                            // o: { name, base, hold, raw: [{name, buffer, semi}], map: {건반: 번호} }
    kits[id] = { custom: true, name: o.name, base: o.base || '', hold: !!o.hold, raw: o.raw, map: o.map, sounds: o.raw.map(x => [x.name]), bufs: o.raw.map(heard), help: `${o.name}: 주황색으로 지정한 건반에서 내가 고른 소리가 납니다. "내 악기 만들기"에서 바꿀 수 있습니다.` };
    let opt = [...group.children].find(x => x.value === id); if (!opt) { opt = new Option('', id); group.appendChild(opt); }
    opt.textContent = o.name;
  }
  const persist = () => dbRun('readwrite', st => st.put(mineKits().map(([id, k]) => ({ id, name: k.name, base: k.base, hold: k.hold, map: k.map, raw: k.raw.map(x => ({ name: x.name, semi: x.semi || 0, data: bufToData(x.buffer) })) })), 'customKits'));
  (async () => {
    try {
      const list = await dbRun('readonly', st => st.get('customKits')), cache = new Map();
      for (const k of list || []) register(k.id, { ...k, raw: k.raw.map(x => { if (!cache.has(x.data)) cache.set(x.data, dataToBuffer(x.data)); return { name: x.name, semi: x.semi, buffer: cache.get(x.data) }; }) });
      if (dlg.open) lists();
    } catch (e) { /* 저장소를 못 쓰면 빈 목록 */ }
  })();
  function lists() {
    q('kitSel').textContent = ''; q('kitSel').add(new Option('＋ 새 악기', '')); mineKits().forEach(([id, k]) => q('kitSel').add(new Option(k.name, id))); q('kitSel').value = D.id;
    q('kitSet').textContent = ''; sets.forEach((l, i) => q('kitSet').add(new Option(`${setLabel(i)} (${l.length})`, i))); q('kitSet').value = setIdx; clipPads();
    q('kitBase').innerHTML = `<option value="">소리 없음</option>${customBuffer ? '<option value="mine">내 소리</option>' : ''}` + names.map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
    ui();
  }
  function edit(id) {
    const k = kits[id]; D = k ? { id, name: k.name, base: k.base, hold: k.hold, map: Object.fromEntries(Object.entries(k.map).map(([m, i]) => [m, k.raw[i]])) } : blank();
    dirty = false; at = +Object.keys(D.map)[0] || 60; lists(); say(k ? '' : '건반을 고른 다음 넣을 소리를 누르세요. 컴퓨터 키보드로도 건반을 고를 수 있습니다.');
  }
  const leave = () => !dirty || confirm('저장하지 않은 내용이 있습니다. 버릴까요?');
  q('kitSel').onchange = () => { if (leave()) edit(q('kitSel').value); else q('kitSel').value = D.id; };
  q('kitSave').onclick = async () => {
    if (!Object.keys(D.map).length) return say('건반에 소리를 하나 이상 넣어 주세요.', true);
    if (takeRecording) return say('연주 녹음을 끝낸 뒤에 저장할 수 있습니다.', true);
    const raw = kinds(D.map), map = {};
    for (const [m, x] of Object.entries(D.map)) map[m] = raw.findIndex(y => y.buffer === x.buffer && (y.semi || 0) === (x.semi || 0));
    D.id = D.id || 'kit' + (Date.now() % 1e8).toString(36); D.name = D.name.trim() || `내 악기 ${mineKits().length + 1}`;
    stopAllVoices(); register(D.id, { ...D, raw, map }); dirty = false;
    if ($('modeSel').value !== 'inst') { $('modeSel').value = 'inst'; $('modeSel').dispatchEvent(new Event('change')); }
    $('soundSel').value = D.id; $('soundSel').dispatchEvent(new Event('change')); dlg.close(); mark();
    try { await persist(); } catch (e) { setStatus('저장 공간이 부족해 이 악기는 새로고침하면 사라집니다.', true); }
  };
  q('kitDel').onclick = async () => {
    if (!D.id || !confirm(`"${D.name}"을 삭제할까요?`)) return;
    const id = D.id; if ($('soundSel').value === id) { $('soundSel').value = 'piano'; $('soundSel').dispatchEvent(new Event('change')); }
    if (beforeSeq === id) beforeSeq = 'piano';
    delete kits[id]; [...group.children].forEach(o => { if (o.value === id) o.remove(); });
    edit(''); try { await persist(); say('삭제했습니다.'); } catch (e) { say('저장소에서 지우지 못했습니다.', true); }
  };
  function shut() { if (!leave()) return; if (mic) mic.stop(); hear(null); dirty = false; dlg.close(); }
  q('kitClose').onclick = shut; dlg.addEventListener('cancel', e => { e.preventDefault(); shut(); });
  openBtn.onclick = () => { openBtn.blur(); if (takeRecording) return setStatus('연주 녹음을 끝낸 뒤에 열 수 있습니다.', true); stopAllVoices(); dlg.showModal(); edit(curKit && kits[curKit].custom ? curKit : ''); q('kitName').blur(); };
  // 창이 열려 있으면 컴퓨터 키보드는 건반 고르기로 쓴다
  let up = 0;
  ['keydown', 'keyup'].forEach(t => window.addEventListener(t, e => {
    if (!dlg.open || e.key === 'Escape' || e.key === 'Tab') return;
    e.stopImmediatePropagation();
    if (e.target.matches('input:not([type=checkbox]):not([type=range]),select') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); up = t === 'keydown' ? 24 : 0; return; }
    if (t === 'keydown' && !e.repeat && codeToMidi[e.code] !== undefined) { e.preventDefault(); pick(codeToMidi[e.code] + up); }
  }, true));

  // 연주 화면의 건반에도 지정한 자리를 주황색으로 보여 준다
  const css2 = document.createElement('style'); css2.textContent = '#piano .white.mykit:not(.on):not(.rem) { background:#ffd9a0; } #piano .black.mykit:not(.on):not(.rem) { background:#b8610f; }'; document.head.appendChild(css2);
  function mark() { const k = !seqMode && curKit && kits[curKit].custom ? kits[curKit] : null; for (const el of $('piano').children) { const m = +el.dataset.midi, on = !!k && m in k.map; el.classList.toggle('mykit', on); el.title = on ? k.sounds[k.map[m]][0] : m % 12 ? '' : midiName(m); } }
  $('soundSel').addEventListener('change', mark); $('modeSel').addEventListener('change', mark);
})();
