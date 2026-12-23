'use strict';
// 나만의 음악 편집: 자동 추가(유튜브·오디오를 AI가 채보)와 수동 추가(MIDI, 직접 치기, 노트 찍기)
(() => {
  const LO = FIRST_MIDI, HI = LAST_MIDI, MAX_TRACKS = 8, MAX_SEC = 300;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), tidy = s => String(s || '').replace(/[<>&"]/g, '').trim();
  const colorOf = i => ['#0f8a80', '#d2691e', '#7a4fc4', '#c23a66', '#2f72bd', '#5c8a12', '#a07800', '#5a6b7d'][i % 8];

  // ───────────── 채보 결과 → 파트 나누기 ─────────────
  // 빠르기 찾기: 음이 시작하는 때가 박자 칸에 가장 잘 모이는 bpm을 고른다
  function findTempo(notes) {
    const sum = (list, bpm) => {
      let x = 0, y = 0, w = 0;
      for (const n of list) { const a = 2 * Math.PI * n.start * bpm / 60, k = n.amp; x += k * Math.cos(a); y += k * Math.sin(a); w += k; }
      return { r: w ? Math.hypot(x, y) / w : 0, a: Math.atan2(y, x), w };
    };
    const end = Math.max(...notes.map(n => n.start)) + 0.01, wins = [];
    for (let t = 0; t < end; t += 6) { const l = notes.filter(n => n.start >= t && n.start < t + 12); if (l.length > 3) wins.push(l); }
    if (!wins.length) wins.push(notes);
    let bpm = 100, best = -1;
    for (let b = 60; b <= 180; b += 0.25) {
      const s = wins.reduce((t, l) => t + sum(l, b).r + 0.6 * sum(l, b * 2).r, 0) / wins.length * Math.exp(-(Math.log2(b / 108) ** 2) / 0.9);
      if (s > best) { best = s; bpm = b; }
    }
    const coarse = bpm; best = -1;
    for (let b = coarse - 0.5; b <= coarse + 0.5; b += 0.02) { const s = sum(notes, b).r; if (s > best) { best = s; bpm = b; } }
    // 사람이 연주해 빠르기가 조금씩 흔들려도 따라가도록 구간마다 박의 위치를 다시 잰다
    const pts = [];
    for (let t = 0; t < end; t += 4) {
      const c = sum(notes.filter(n => Math.abs(n.start - t) < 5), bpm);
      if (c.r < 0.2 && pts.length) continue;
      let p = -c.a / (2 * Math.PI);
      if (pts.length) p += Math.round(pts[pts.length - 1][1] - p);
      pts.push([t, p]);
    }
    const phase = t => {
      if (t <= pts[0][0]) return pts[0][1];
      for (let i = 1; i < pts.length; i++) if (t <= pts[i][0]) { const [a, p] = pts[i - 1], [b, q] = pts[i]; return p + (q - p) * (t - a) / (b - a); }
      return pts[pts.length - 1][1];
    };
    return { bpm, beat: t => t * bpm / 60 + phase(t) };
  }
  // 옥타브를 옮겨 건반 범위에 넣는다: 파트 전체를 먼저 옮기고, 그래도 벗어난 음만 접는다
  function fit(notes, hi = HI) {
    if (!notes.length) return notes;
    const inside = k => notes.filter(n => n[0] + k >= LO && n[0] + k <= hi).length;
    const k = [0, 12, -12, 24, -24, 36, -36].reduce((a, b) => inside(b) > inside(a) ? b : a);
    return notes.map(([m, s, l]) => { m += k; while (m < LO) m += 12; while (m > hi) m -= 12; return [m, s, l]; });
  }
  const mono = list => list.sort((a, b) => a[1] - b[1]).filter((n, i, a) => { const x = a[i + 1]; if (x) n[2] = Math.min(n[2], x[1] - n[1]); return n[2] > 0; });

  // 때린 순간부터 0.07초의 저음(30~110Hz)·중음(150~1000Hz)·고음(5kHz~) 크기
  function bands(pcm, at) {
    const N = 2048, L = 1544, re = new Float64Array(N), im = new Float64Array(N), out = [0, 0, 0];
    for (let i = 0; i < L; i++) re[i] = (pcm[at + i] || 0) * (0.5 + 0.5 * Math.cos(Math.PI * i / L));
    for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) [re[i], re[j]] = [re[j], re[i]]; }
    for (let n = 2; n <= N; n <<= 1) for (let k = 0; k < n / 2; k++) {
      const c = Math.cos(2 * Math.PI * k / n), d = -Math.sin(2 * Math.PI * k / n);
      for (let i = k; i < N; i += n) { const j = i + n / 2, x = re[j] * c - im[j] * d, y = re[j] * d + im[j] * c; re[j] = re[i] - x; im[j] = im[i] - y; re[i] += x; im[i] += y; }
    }
    for (let k = 1; k < N / 2; k++) { const f = k * 22050 / N, z = f >= 30 && f < 110 ? 0 : f >= 150 && f < 1000 ? 1 : f >= 5000 ? 2 : -1; if (z >= 0) out[z] += re[k] ** 2 + im[k] ** 2; }
    return out.map(Math.sqrt);
  }
  function drumTrack(pcm, tempo, zero, grid, speed, alone) {          // 타격음: 고음·저음 에너지가 갑자기 커지는 때를 찾는다
    const hop = 256, n = Math.floor(pcm.length / hop), low = new Float32Array(n), high = new Float32Array(n);
    let lp = 0, lp2 = 0, all = 0, hs = 0;
    for (let i = 0; i < n; i++) {
      let a = 0, b = 0;
      for (let j = 0; j < hop; j++) {
        const k = i * hop + j, x = pcm[k], h = k > 2 ? (x - 3 * pcm[k - 1] + 3 * pcm[k - 2] - pcm[k - 3]) / 8 : 0;
        lp += 0.03 * (x - lp); lp2 += 0.03 * (lp - lp2); a += lp2 * lp2; b += h * h; all += x * x;
      }
      low[i] = Math.sqrt(a / hop); high[i] = Math.sqrt(b / hop); hs += b;
    }
    if (!all || (!alone && Math.sqrt(hs / all) < 0.035)) return [];  // 고음 잡음이 거의 없으면 드럼이 없는 곡
    const top = (d, q) => [...d].sort((x, y) => x - y)[Math.floor(d.length * q)] || 1e-9, hTop = top(high, 0.98), lTop = top(low, 0.98), at = new Map();
    for (let i = 3; i < n - 2; i++) {
      const hit = (d, t) => d[i] > t * 0.22 && d[i] >= d[i + 1] && d[i] > 1.9 * Math.min(d[i - 1], d[i - 2], d[i - 3]);
      const h = hit(high, hTop), l = hit(low, lTop);
      if (!h && !l) continue;
      const pos = Math.round((tempo.beat(i * hop / 22050 * speed) - zero) / grid) * grid;
      if (pos < 0) continue;
      const e = alone && bands(pcm, i * hop), kind = e ? (e[0] > e[1] * 1.1 && e[0] > e[2] ? 48 : e[1] > e[2] * 0.9 ? 50 : 52)      // 저음이 세면 킥, 중음이 세면 스네어, 고음뿐이면 하이햇
        : l && low[i] > lTop * 0.45 ? 48 : high[i] > hTop * 0.55 ? 50 : 52, old = at.get(pos);
      if (!old || kind < old) at.set(pos, kind);
    }
    return [...at].sort((a, b) => a[0] - b[0]).map(([s, m]) => [m, s, grid]);
  }

  // 원곡에서 이 음들이 얼마나 크게 들렸는지: 음의 기본음과 배음 세기를 직접 잰다
  function heardLevel(list, pcm, speed) {
    let sum = 0, cnt = 0;
    for (const n of list) {
      const a = Math.floor(n.t / speed * 22050) + 600, N = Math.min(4096, Math.floor(n.d / speed * 22050)); let e = 0;
      if (N < 1024 || a + N > pcm.length) continue;
      for (let h = 1; h <= 4; h++) {
        const f = 440 * 2 ** ((n.m - 69) / 12) * h; if (f > 9000) break;
        const w = 2 * Math.cos(2 * Math.PI * f / 22050); let x = 0, y = 0;
        for (let i = 0; i < N; i++) { const z = pcm[a + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)) + w * x - y; y = x; x = z; }
        e += (x * x + y * y - w * x * y) * 16 / (N * N) / 2;
      }
      sum += e; cnt++;
    }
    return cnt ? Math.sqrt(sum / cnt) : 0;
  }
  // 소리가 나는 동안의 평균 크기(쉬는 구간은 뺀다)
  function activeRms(x) {
    const w = 2205, e = []; for (let i = 0; i + w <= x.length; i += w) { let t = 0; for (let j = 0; j < w; j++) t += x[i + j] ** 2; e.push(t / w); }
    const top = Math.max(0, ...e), on = e.filter(v => v > top * 0.01); return on.length ? Math.sqrt(on.reduce((a, b) => a + b, 0) / on.length) : 0;
  }
  async function waitSounds(tracks) {                  // 실제 악기 음원을 받을 때까지 잠깐 기다린다
    tracks.forEach(t => sfLoad(t.inst));
    for (let i = 0; i < 30 && tracks.some(t => SF[t.inst] && !(sfBank[t.inst] && sfBank[t.inst].size > 14)); i++) await new Promise(r => setTimeout(r, 200));
  }
  // 이 사이트의 악기로 연주했을 때 크기를 재서, 원곡과 같은 균형이 되는 볼륨을 파트마다 정한다 (멜로디 = 100%)
  async function autoVolumes(tracks, bpm, level) {
    await waitSounds(tracks);
    const gain = [];
    for (const t of tracks) {
      const from = Math.min(...t.notes.map(n => n[1])), sec = 60 / bpm, len = Math.min(30, (Math.max(...t.notes.map(n => n[1] + n[2])) - from) * sec + 0.5);
      const off = new OfflineAudioContext(1, Math.ceil(len * 22050), 22050);
      for (const n of t.notes) { const at = (n[1] - from) * sec; if (at < len - 0.1) sound(t, n[0], at, n[2] * sec, off.destination, off); }
      const mine = activeRms((await off.startRendering()).getChannelData(0));
      gain.push(level[t.name] && mine ? level[t.name] / mine : 0);
    }
    const base = gain[0] || Math.max(...gain);
    tracks.forEach((t, i) => { t.vol = !i ? 1 : !gain[i] || !base ? 0.8 : Math.round(clamp(gain[i] / base, 0.35, 1.6) * 20) / 20; });
  }
  function chordArp(all, low) {
    if (!all.length) return [];
    // 반주: 두 박마다 가장 잘 맞는 코드를 찾아 펼친다
    const end = Math.max(...all.map(n => n.s + n.l)), arp = [];
    const SHAPES = Array.from({ length: 24 }, (_, i) => [i % 12, (i % 12 + (i < 12 ? 4 : 3)) % 12, (i % 12 + 7) % 12]);
    let shape = null;
    for (let t = 0; t < end; t += 2) {
      const ch = new Float32Array(12);
      for (const n of all) { const o = Math.min(n.s + n.l, t + 2) - Math.max(n.s, t); if (o > 0) ch[n.m % 12] += o * n.amp * (low.has(n) ? 1.5 : 1); }
      const score = c => c.reduce((s, x, i) => s + ch[x] * (i ? 1 : 1.2), 0) - 0.5 * ch.reduce((s, v, x) => s + (c.includes(x) ? 0 : v), 0) + (c === shape ? 0.15 : 0);
      if (ch.some(v => v)) shape = SHAPES.reduce((a, b) => score(b) > score(a) + 1e-6 ? b : a);
      else continue;
      const up = shape.map(x => 60 + x).sort((a, b) => a - b);
      for (let i = 0; i < 2 && t + i < end; i++) arp.push([up[(t + i) % 4 === 3 ? 1 : (t + i) % 4], t + i, 1]);
    }
    return arp;
  }

  // 보컬·드럼·베이스·반주로 분리한 소리를 각각 채보한 결과 → { bpm, tracks }
  // st: { vocals, bass, other: [{midi, start, len, amp}], drums: 22050Hz 소리, voiced: 노래가 있는 곡인지 }
  function arrangeStems(st, grid = 0.5, speed = 1) {
    const slow = l => l.map(n => ({ ...n, start: n.start * speed, len: n.len * speed }));
    const clean = l => l.filter(n => !l.some(o => o !== n && [12, 19, 24, 28].includes(n.midi - o.midi) && Math.abs(o.start - n.start) < 0.06 && o.amp > n.amp * 1.2));
    const voc = st.voiced ? clean(slow(st.vocals)).filter(n => n.midi >= 40 && n.midi <= 88) : [], oth = clean(slow(st.voiced ? st.other : st.other.concat(st.vocals))).filter(n => n.midi >= 40 && n.midi <= 100);
    const low = clean(slow(st.bass)).filter(n => n.midi >= 24 && n.midi <= 60), everything = [...voc, ...oth, ...low].sort((a, b) => a.start - b.start);
    if (everything.length < 4) return null;
    const tempo = findTempo(everything), zero = Math.floor(tempo.beat(everything[0].start) + 0.12);
    const snap = l => {
      const seen = new Map();
      for (const n of l) {
        const s = Math.max(0, Math.round((tempo.beat(n.start) - zero) / grid) * grid), len = Math.max(grid, Math.round(n.len * tempo.bpm / 60 / grid) * grid), k = n.midi + '@' + s;
        if (!seen.has(k) || seen.get(k).amp < n.amp) seen.set(k, { m: n.midi, s, l: len, amp: n.amp });
      }
      return [...seen.values()].sort((a, b) => a.s - b.s);
    };
    const V = snap(voc), O = snap(oth), B = snap(low);
    const line = (list, min) => {                        // 한 번에 한 음씩, 크고 높은 음을 따라가되 튀지 않는 길
      const g = new Map(); for (const n of list) if (n.m >= min) { if (!g.has(n.s)) g.set(n.s, []); g.get(n.s).push(n); }
      let prev = [];
      for (const col of g.values()) {
        for (const n of col) {
          n.v = n.amp + 0.012 * (n.m - 60) + 0.04 * Math.min(n.l, 2); n.from = null;
          let b = prev.length ? -Infinity : 0; for (const p of prev) { const v = p.v - 0.02 * Math.abs(p.m - n.m); if (v > b) { b = v; n.from = p; } } n.v += b;
        }
        prev = col;
      }
      const path = []; for (let n = prev.length ? prev.reduce((a, b) => a.v > b.v ? a : b) : null; n; n = n.from) path.unshift(n);
      const keep = []; for (const n of path) { const p = keep[keep.length - 1]; if (p && p.s + p.l > n.s + 0.01 && p.m - n.m >= 3 && n.amp < p.amp * 1.25) continue; keep.push(n); }
      return keep;
    };
    const sung = line(V, 40);
    // 노래가 쉬는 곳(전주·간주)은 반주의 윗소리로 채운다
    const lead = sung.length ? line(O.filter(n => !sung.some(v => v.s < n.s + 2 && v.s + v.l > n.s - 2)), 60) : line(O, 57);
    const used = new Set(lead), mel = [...sung.map(n => ({ ...n, sung: true })), ...lead].sort((a, b) => a.s - b.s);
    // 노래는 악보보다 낮게 부르는 경우가 많다. 간주와 높이가 크게 다르면 노래만 한 옥타브 올린다
    const mean = l => l.reduce((t, n) => t + n.m, 0) / l.length;
    if (sung.length && mean(sung) < 58) mel.forEach(n => { if (n.sung) n.m += 12; });
    const bg = new Map(); for (const n of B) { const o = bg.get(n.s); if (!o || n.amp > o.amp * 1.15 || (n.m < o.m && n.amp > o.amp * 0.85)) bg.set(n.s, n); }
    const bass = [...bg.values()].filter((n, i, a) => { const p = a[i - 1]; return !(p && p.s + p.l > n.s + 0.01 && Math.abs(p.m - n.m) === 12 && n.amp < p.amp); });
    const hg = new Map(); for (const n of O) if (n.m > 47 && !used.has(n)) { if (!hg.has(n.s)) hg.set(n.s, []); hg.get(n.s).push(n); }
    const harm = [...hg.values()].flatMap(g => g.sort((a, b) => b.amp - a.amp).slice(0, 2)), raw = l => l.map(n => [n.m, n.s, n.l]);
    const tracks = [
      { inst: 'piano', name: '멜로디', notes: mono(fit(raw(mel), 88)) },
      { inst: 'strings', name: '화음', notes: fit(raw(harm), 84) },
      { inst: 'guitar', name: '반주', notes: chordArp([...O, ...B], new Set(B)) },
      { inst: 'bass', name: '베이스', notes: mono(fit(raw(bass).map(n => [n[0] + 12, n[1], n[2]]), 72)) },
      { inst: 'drums', name: '드럼', notes: st.drums ? drumTrack(st.drums, tempo, zero, 0.5, speed, true) : [] },
    ].filter((t, i) => t.notes.length > (i ? 3 : 0));
    return { bpm: clamp(Math.round(tempo.bpm), 40, 220), tracks };
  }

  // notes: [{midi, start, len(초), amp}] → { bpm, tracks }
  function arrange(notes, pcm, grid = 0.5, speed = 1) {      // speed: 배속으로 들은 소리면 그 배속. 음의 시각을 원래 빠르기로 되돌린다
    if (speed !== 1) notes = notes.map(n => ({ ...n, start: n.start * speed, len: n.len * speed }));
    notes = notes.filter(n => n.midi >= 28 && n.midi <= 100);
    // 배음 때문에 생긴 가짜 음 제거: 같은 순간 한두 옥타브 아래에 훨씬 큰 음이 있으면 버린다
    notes = notes.filter(n => !notes.some(o => [12, 19, 24, 28].includes(n.midi - o.midi) && Math.abs(o.start - n.start) < 0.06 && o.amp > n.amp * 1.35));
    if (notes.length < 4) return null;
    const tempo = findTempo(notes), first = Math.min(...notes.map(n => n.start)), zero = Math.floor(tempo.beat(first) + 0.12);
    const seen = new Map();
    for (const n of notes) {
      const s = Math.max(0, Math.round((tempo.beat(n.start) - zero) / grid) * grid), l = Math.max(grid, Math.round(n.len * tempo.bpm / 60 / grid) * grid), key = n.midi + '@' + s;
      if (!seen.has(key) || seen.get(key).amp < n.amp) seen.set(key, { m: n.midi, s, l, amp: n.amp, t: n.start, d: n.len });
    }
    const all = [...seen.values()].sort((a, b) => a.s - b.s), groups = new Map();
    for (const n of all) { if (!groups.has(n.s)) groups.set(n.s, []); groups.get(n.s).push(n); }
    // 멜로디: 크고 높은 음을 따라가되 갑자기 튀지 않는 길을 고른다
    const cols = [...groups.values()].map(g => g.filter(n => n.m >= 55)).filter(g => g.length);
    let prev = [];
    cols.forEach((g, i) => {
      g.forEach(n => {
        n.v = n.amp + 0.014 * (n.m - 60) + 0.04 * Math.min(n.l, 2); n.from = null;
        if (i) { let b = -Infinity; for (const p of prev) { const v = p.v - 0.018 * Math.abs(p.m - n.m); if (v > b) { b = v; n.from = p; } } n.v += b; }
      });
      prev = g;
    });
    let path = [];
    for (let n = prev.length ? prev.reduce((a, b) => a.v > b.v ? a : b) : null; n; n = n.from) path.unshift(n);
    const keep = [];
    for (const n of path) { const p = keep[keep.length - 1]; if (p && p.s + p.l > n.s + 0.01 && p.m - n.m >= 4 && n.amp < p.amp * 1.1) continue; keep.push(n); }
    const melody = new Set(keep);
    // 베이스: 낮은 음 중 가장 아래
    const bass = [...groups.values()].map(g => g.filter(n => n.m <= 52 && !melody.has(n)).sort((a, b) => a.m - b.m)[0]).filter(Boolean), bassSet = new Set(bass);
    // 화음: 남은 음에서 한 번에 두 개까지
    const harm = [...groups.values()].flatMap(g => g.filter(n => n.m > 47 && !melody.has(n) && !bassSet.has(n)).sort((a, b) => b.amp - a.amp).slice(0, 2));
    const arp = chordArp(all, bassSet);
    const raw = l => l.map(n => [n.m, n.s, n.l]);
    const tracks = [
      { inst: 'piano', name: '멜로디', notes: mono(fit(raw(keep), 88)) },
      { inst: 'strings', name: '화음', notes: fit(raw(harm), 84) },
      { inst: 'guitar', name: '반주', notes: arp },
      { inst: 'bass', name: '베이스', notes: mono(fit(raw(bass).map(n => [n[0] + 12, n[1], n[2]]), 72)) },
      { inst: 'drums', name: '드럼', notes: pcm ? drumTrack(pcm, tempo, zero, 0.5, speed) : [] },
    ].filter((t, i) => t.notes.length > (i ? 3 : 0));
    const lv = l => pcm ? heardLevel(l, pcm, speed) : 0, h = lv(harm);
    return { bpm: clamp(Math.round(tempo.bpm), 40, 220), tracks, level: { 멜로디: lv(keep), 화음: h, 반주: h * 0.8, 베이스: lv(bass) } };
  }

  // ───────────── MIDI 읽기 ─────────────
  const GM = [[0, 'piano'], [6, 'harpsichord'], [8, 'celesta'], [9, 'glock'], [12, 'marimba'], [13, 'xylophone'], [14, 'tubular'], [16, 'organ'], [21, 'accordion'], [22, 'harmonica'], [24, 'guitar'], [25, 'steelguitar'], [26, 'eguitar'], [30, 'distguitar'], [32, 'bass'], [33, 'ebass'],
    [40, 'violin'], [42, 'cello'], [46, 'harp'], [47, 'timpani'], [48, 'strings'], [52, 'choir'], [56, 'trumpet'], [57, 'trombone'], [58, 'tuba'], [60, 'horn'], [61, 'synthbrass'], [64, 'sopsax'], [65, 'alto_sax'], [66, 'tenorsax'], [67, 'barisax'], [68, 'englishhorn'], [70, 'bassoon'], [71, 'clarinet'], [72, 'piccolo'], [73, 'flute'], [74, 'recorder'], [75, 'panflute'], [77, 'shakuhachi'], [79, 'ocarina'], [80, 'piano'], [104, 'sitar'], [105, 'banjo'], [107, 'koto'], [109, 'bagpipe'], [110, 'fiddle'], [111, 'piano']];
  const DRUM = { 35: 48, 36: 48, 37: 49, 38: 50, 39: 51, 40: 50, 41: 55, 42: 52, 43: 55, 44: 52, 45: 54, 46: 53, 47: 54, 48: 57, 49: 59, 50: 57, 51: 58, 52: 59, 53: 58, 55: 59, 56: 56, 57: 59, 59: 58 };
  const instName = i => (INST[i] || i);
  function readMidi(buf) {
    const d = new DataView(buf); let p = 14;
    if (d.byteLength < 14 || d.getUint32(0) !== 0x4D546864 || d.getUint16(12) & 0x8000) throw new Error('지원하지 않는 MIDI 파일입니다.');
    const div = d.getUint16(12), parts = new Map(); let tempo = 0;
    const vlq = () => { let v = 0, b; do { b = d.getUint8(p++); v = v * 128 + (b & 127); } while (b & 128); return v; };
    for (let no = 0; p + 8 <= d.byteLength; no++) {
      const id = d.getUint32(p), end = Math.min(d.byteLength, p + 8 + d.getUint32(p + 4)); p += 8;
      if (id === 0x4D54726B) {
        const open = {}, prog = {}, cc = {}; let t = 0, st = 0;
        while (p < end) {
          t += vlq();
          if (d.getUint8(p) & 128) st = d.getUint8(p++);
          if (st === 255) { const type = d.getUint8(p++), n = vlq(); if (type === 81 && !tempo) tempo = 60000000 / (d.getUint32(p - 1) & 0xFFFFFF); p += n; }
          else if (st >= 240) { const n = vlq(); p += n; }
          else {
            const cmd = st >> 4, ch = st & 15, a = d.getUint8(p++), b = cmd === 12 || cmd === 13 ? 0 : d.getUint8(p++), k = ch * 128 + a;
            if (cmd === 12) prog[ch] = a;
            if (cmd === 11 && a === 7) cc[ch] = b;
            const close = () => {
              const [s, pr, force] = open[k]; delete open[k];
              const key = `${no}/${ch}/${pr}`;
              if (!parts.has(key)) parts.set(key, { ch, prog: pr, notes: [], force: 0 });
              parts.get(key).force += force;
              parts.get(key).notes.push([a, s / div, Math.max(0.125, (t - s) / div)]);
            };
            if (cmd === 9 && b) { if (k in open) close(); open[k] = [t, prog[ch] || 0, b / 127 * (cc[ch] ?? 100) / 100]; }
            else if ((cmd === 8 || cmd === 9) && k in open) close();
          }
        }
      }
      p = end;
    }
    const list = [...parts.values()], total = list.length;
    if (!total) throw new Error('이 MIDI에는 음이 없습니다.');
    const avg = l => l.notes.reduce((s, n) => s + n[0], 0) / l.notes.length;
    const pick = list.sort((a, b) => b.notes.length - a.notes.length).slice(0, MAX_TRACKS).sort((a, b) => (a.ch === 9) - (b.ch === 9) || avg(b) - avg(a));
    const loud = x => x.force / x.notes.length, top = Math.max(...pick.map(loud)), volOf = x => Math.round(clamp(loud(x) / (top || 1), 0.2, 1) * 20) / 20;   // 가장 센 파트가 100%
    const snapTo = n => [n[0], Math.round(n[1] * 8) / 8, Math.max(0.125, Math.round(n[2] * 8) / 8)];
    return { bpm: clamp(Math.round(tempo || 120), 40, 220), total, tracks: pick.map(x => {
      if (x.ch === 9) return { inst: 'drums', name: '드럼', vol: volOf(x), notes: x.notes.filter(n => DRUM[n[0]]).map(n => snapTo([DRUM[n[0]], n[1], 0.25])) };
      const inst = GM.filter(g => g[0] <= x.prog).pop()[1];
      return { inst, name: `파트 ${pick.indexOf(x) + 1}`, vol: volOf(x), notes: fit(x.notes.map(snapTo).map(n => LOW.has(inst) ? [n[0] + 12, n[1], n[2]] : n)) };
    }).filter(x => x.notes.length) };
  }

  // ───────────── 화면 ─────────────
  const css = document.createElement('style');
  css.textContent = `
  #ed { position:fixed; inset:0; z-index:45; background:var(--bg); display:grid; grid-template-rows:auto minmax(0,1fr) auto; }
  #ed[hidden], #ed [hidden] { display:none !important; }
  body:has(#ed:not([hidden])) { overflow:hidden; }
  body:has(#ed:not([hidden])) #gear, body:has(#ed:not([hidden])) #chatOpen { display:none !important; }
  #ed input, #ed select { font:inherit; padding:7px 9px; border:1px solid var(--line); border-radius:6px; background:#fff; color:var(--ink); }
  #ed button[disabled] { opacity:.45; }
  .edHead { display:flex; flex-wrap:wrap; gap:8px 12px; align-items:center; padding:10px 16px; background:var(--panel); border-bottom:1px solid var(--line); }
  .edHead h2 { margin:0; font-size:1.1rem; }
  .edHead label, .edBar label, .edTrack label { flex-direction:row; align-items:center; gap:6px; }
  .edHead .push { margin-left:auto; }
  #ed .main { background:var(--wave); border-color:var(--wave); color:#fff; font-weight:600; }
  #ed .rec { background:var(--rec); border-color:var(--rec); color:#fff; font-weight:600; }
  .edBody { display:grid; grid-template-columns:320px minmax(0,1fr); min-height:0; }
  .edSide { overflow:auto; padding:14px 16px; border-right:1px solid var(--line); background:var(--panel); }
  .edSide h3 { margin:20px 0 6px; font-size:.98rem; }
  .edSide p { margin:6px 0; color:var(--sub); font-size:.86rem; }
  .edTabs { display:grid; grid-template-columns:1fr 1fr; border:1px solid var(--line); border-radius:8px; overflow:hidden; }
  .edTabs button { border:0; border-radius:0; padding:11px 6px; font-weight:600; }
  .edTabs button[aria-selected=true] { background:var(--ink); color:#fff; }
  .edSide .wide { width:100%; margin-top:8px; }
  .edSide input[type=text] { width:100%; }
  #edVideo { aspect-ratio:16/9; background:#0d141d; border-radius:8px; overflow:hidden; margin-top:8px; }
  #edVideo[hidden] { display:none; }
  #edVideo iframe, #edVideo > div { width:100%; height:100%; border:0; display:block; }
  #edProg { width:100%; height:8px; accent-color:var(--wave); }
  .edSongs { list-style:none; margin:0; padding:0; }
  .edSongs li { display:flex; gap:6px; align-items:center; padding:6px 0; border-bottom:1px solid var(--line); }
  .edSongs span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .edSongs button { padding:4px 9px; }
  .edMain { display:flex; flex-direction:column; min-width:0; min-height:0; padding:10px 12px; gap:8px; }
  .edBar, .edTrack, #edTabs { display:flex; flex-wrap:wrap; gap:6px 8px; align-items:center; }
  .edBar button, .edBar select, #ed .edTrack button, #ed .edTrack select, #ed .edTrack input { padding:6px 11px; }
  .edBar [aria-pressed=true] { background:var(--ink); color:#fff; }
  #edTabs button { border:0; border-bottom:4px solid var(--c); border-radius:6px 6px 0 0; padding:7px 14px; }
  #edTabs button[aria-selected=true] { background:var(--c); color:#fff; font-weight:700; }
  #edTabs button.off { opacity:.5; text-decoration:line-through; }
  #edExp { width:min(420px, calc(100vw - 32px)); border:0; border-radius:12px; background:var(--panel); color:var(--ink); padding:16px; }
  #edExp::backdrop { background:rgb(27 42 58 / .5); }
  #edExp h3 { margin:0 0 8px; } #edExp p { margin:8px 0; color:var(--sub); font-size:.86rem; }
  #edExp [data-ex] { display:block; width:100%; text-align:left; margin-bottom:6px; } #edExp small { display:block; color:var(--sub); }
  #edMix { display:flex; flex-wrap:wrap; gap:4px 14px; background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:6px 10px; }
  #edMix label { flex-direction:row; align-items:center; gap:6px; font-size:.84rem; color:var(--ink); }
  #edMix i { width:9px; height:9px; border-radius:50%; background:var(--c); }
  #edMix input { padding:0; width:96px; accent-color:var(--c); }
  #edMix b { width:3em; }
  #edRoll { flex:1; min-height:160px; overflow:auto; border:1px solid var(--line); border-radius:8px; background:#141c2b; overscroll-behavior:contain; }
  #edCv { position:sticky; left:0; top:0; width:auto; height:auto; margin:0; border:0; border-radius:0; background:none; display:block; }
  #edMsg { min-height:1.5em; margin:0; font-size:.9rem; color:var(--ink); }
  #edMsg.err { color:var(--rec); font-weight:600; }
  .edFoot { border-top:1px solid var(--line); background:var(--panel); padding:8px 12px 0; }
  .edFoot #piano { height:112px; }
  @media (max-width: 820px) {
    #ed { display:block; overflow:auto; }
    .edBody { display:block; }
    .edSide { border-right:0; overflow:visible; }
    #edRoll { flex:none; height:52vh; }
    .edFoot { position:sticky; bottom:0; z-index:3; }
  }`;
  document.head.appendChild(css);

  const ed = document.createElement('div');
  ed.id = 'ed'; ed.hidden = true; ed.setAttribute('role', 'dialog'); ed.setAttribute('aria-label', '나만의 음악 편집');
  ed.innerHTML = `
  <header class="edHead">
    <button type="button" id="edClose">← 돌아가기</button><h2>나만의 음악 편집</h2>
    <label>곡 이름 <input type="text" id="edName" maxlength="24" style="width:180px"></label>
    <label>빠르기 <input type="number" id="edBpm" min="40" max="220" value="100" style="width:76px"></label>
    <button type="button" id="edNew" class="push">새 곡</button>
    <button type="button" id="edSave" class="main">저장</button><button type="button" id="edGame">🎮 저장하고 연주</button><button type="button" id="edJam">🎵 저장하고 합주곡으로</button><button type="button" id="edOut2">⬇ 내보내기</button>
  </header>
  <div class="edBody">
    <aside class="edSide">
      <div class="edTabs" role="tablist"><button type="button" role="tab" id="edAutoTab">자동 추가</button><button type="button" role="tab" id="edManTab">수동 추가</button></div>
      <div id="edAuto">
        <p>AI가 음을 받아 적고 멜로디·화음·반주·베이스·드럼 파트로 나눠 곡 목록에 추가합니다. 직접 만들었거나 사용 허락이 있는 곡만 넣으세요.</p>
        <div class="row" style="margin-top:8px">
          <label>분석할 길이 <select id="edLen"><option value="60">1분</option><option value="90" selected>1분 30초 (1절쯤)</option><option value="180">3분</option><option value="${MAX_SEC}">5분</option></select></label>
          <label>음표 촘촘함 <select id="edGrid"><option value="0.5" selected>치기 쉽게</option><option value="0.25">원곡에 가깝게</option></select></label>
        </div>
        <label style="flex-direction:row;align-items:center;gap:6px;margin-top:8px"><input type="checkbox" id="edSep"> 악기를 먼저 분리하고 분석하기 (더 정확)</label>
        <p id="edSepHow">노래를 보컬·드럼·베이스·반주로 나눈 뒤 따로 받아 적습니다. 처음 한 번 모델(약 170MB)을 내려받고, 다음부터는 바로 시작합니다.</p>
        <h3>유튜브 링크</h3>
        <input type="text" id="edUrl" inputmode="url" placeholder="https://youtu.be/…" aria-label="유튜브 링크">
        <div id="edVideo" hidden></div>
        <div class="row" style="margin-top:8px"><label>듣는 속도 <select id="edSpeed"><option value="2" selected>2배속 (빠름)</option><option value="1.5">1.5배속</option><option value="1">1배속 (가장 정확)</option></select></label>
          <label><input type="checkbox" id="edQuiet"> 스피커 끄고 듣기</label></div>
        <button type="button" id="edGo" class="main wide">✨ AI로 자동 추가</button>
        <div class="row" id="edLive" hidden><button type="button" id="edCut" class="rec wide">여기까지만 분석하기</button><button type="button" id="edRe" class="wide">광고가 나왔어요, 지금부터 다시 담기</button></div>
        <progress id="edProg" max="1" value="0" hidden></progress>
        <p id="edHow">버튼을 누르면 화면 공유 창이 한 번 뜹니다. <b>이 탭</b>을 고르고 <b>탭 오디오 공유</b>를 켜세요. 영상이 재생되는 동안 소리를 듣고 분석합니다. 기다리는 동안 다른 탭을 봐도 되지만 이 탭은 닫지 마세요. PC의 Chrome·Edge에서 됩니다.</p>
        <h3>오디오 파일</h3>
        <p>파일은 기다리지 않고 바로 분석합니다. 휴대폰에서도 됩니다.</p>
        <label class="filebtn">MP3·WAV·M4A 고르기<input type="file" id="edAudio" accept="audio/*"></label>
      </div>
      <div id="edMan" hidden>
        <h3>MIDI 파일</h3>
        <p>악기별 파트를 그대로 가져옵니다.</p>
        <label class="filebtn">MIDI 고르기<input type="file" id="edMidi" accept=".mid,.midi,audio/midi"></label>
        <h3>건반으로 직접 치기</h3>
        <p>네 박을 센 뒤 녹음합니다. 지금 고른 파트의 재생 위치부터 들어가고, 다른 파트는 같이 들립니다.</p>
        <button type="button" id="edRec" class="rec wide">● 치면서 녹음</button>
        <h3>노트 찍기</h3>
        <p>오른쪽 칸을 누르면 노트가 생깁니다. 옆으로 끌면 길어지고, 노트를 잡아 옮기거나 오른쪽 끝을 잡아 길이를 바꿉니다. 더블클릭이나 Delete로 지웁니다.</p>
      </div>
      <h3>내 곡</h3><ul class="edSongs" id="edSongs"></ul>
      <label class="filebtn" style="margin-top:8px">곡 파일 불러오기<input type="file" id="edLoad" accept=".json,application/json"></label>
    </aside>
    <div class="edMain">
      <div class="edBar">
        <button type="button" id="edPlay" class="main">▶ 듣기</button><button type="button" id="edHome">⏮ 처음</button>
        <button type="button" data-tool="draw">✏️ 그리기</button><button type="button" data-tool="erase">🧽 지우기</button><button type="button" data-tool="pan">✋ 화면 이동</button>
        <label>칸 <select id="edSnap"><option value="1">1박</option><option value="0.5" selected>반 박</option><option value="0.25">¼박</option></select></label>
        <button type="button" id="edOut" aria-label="축소">－</button><button type="button" id="edIn" aria-label="확대">＋</button>
        <button type="button" id="edUndo">↶ 되돌리기</button>
      </div>
      <div id="edTabs" role="tablist"></div>
      <div id="edMix" aria-label="파트별 볼륨"></div>
      <div class="edTrack"><label>이름 <input type="text" id="edTName" maxlength="12" style="width:110px"></label><label>악기 <select id="edInst"></select></label>
        <button type="button" id="edMute"></button><button type="button" id="edDown">옥타브 －</button><button type="button" id="edUp">옥타브 ＋</button><button type="button" id="edTDel">파트 삭제</button></div>
      <div id="edRoll"><canvas id="edCv"></canvas><div id="edSpace"></div></div>
      <p id="edMsg" role="status"></p>
    </div>
  </div>
  <footer class="edFoot"></footer>
  <dialog id="edExp"><h3>내보내기</h3>
    <button type="button" data-ex="mp3"><b>MP3</b><small>어디서나 들을 수 있는 소리 파일</small></button>
    <button type="button" data-ex="wav"><b>WAV</b><small>음질 손실이 없는 소리 파일. 용량이 큽니다</small></button>
    <button type="button" data-ex="mid"><b>MIDI</b><small>다른 음악 프로그램에서 열 수 있는 음표 파일</small></button>
    <button type="button" data-ex="json"><b>곡 파일</b><small>친구에게 주거나 다른 컴퓨터로 옮길 때. "곡 파일 불러오기"로 엽니다</small></button>
    <p>소리를 끈 파트는 MP3·WAV에 들어가지 않습니다.</p><button type="button" id="edExpX">닫기</button></dialog>`;
  document.body.appendChild(ed);
  const q = id => ed.querySelector('#' + id), cv = q('edCv'), g = cv.getContext('2d'), roll = q('edRoll');
  const say = (t, err) => { q('edMsg').textContent = t; q('edMsg').className = err ? 'err' : ''; };
  q('edInst').innerHTML = Object.entries(INST).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  ed.addEventListener('click', e => { const b = e.target.closest('button'); if (b) b.blur(); });
  ed.addEventListener('keydown', e => { if (e.target.closest('input,select')) e.stopPropagation(); });   // 글자를 넣는 동안 건반이 울리지 않게
  ed.addEventListener('change', e => { if (e.target.tagName === 'SELECT') e.target.blur(); });

  // ───────────── 편집 중인 곡 ─────────────
  const blank = () => ({ id: '', name: '', bpm: 100, tracks: [{ inst: 'piano', name: '멜로디', notes: [], mute: false, vol: 1 }] });
  let S = blank(), cur = 0, sel = null, cursor = 0, zoom = 44, tool = 'draw', lastLen = 1, undo = [], dirty = false;
  const ROW = 15, KEYS = 52, RULER = 22, track = () => S.tracks[cur], isDrum = () => track().inst === 'drums';
  const rows = () => isDrum() ? [48, 59] : [LO, HI], endOf = () => Math.max(0, ...S.tracks.flatMap(t => t.notes.map(n => n[1] + n[2])));
  const copy = o => JSON.parse(JSON.stringify(o));
  function mark() { undo.push(JSON.stringify(S.tracks)); if (undo.length > 60) undo.shift(); dirty = true; }
  function load(song, keepDirty) {
    stop(); S = { id: song.id || '', name: song.name || '', bpm: song.bpm, tracks: song.tracks.slice(0, MAX_TRACKS).map(t => ({ inst: t.inst, name: t.name, notes: copy(t.notes), mute: false, vol: t.vol ?? 1 })) };
    cur = 0; sel = null; cursor = 0; undo = []; dirty = !!keepDirty;
    q('edName').value = S.name; q('edBpm').value = S.bpm; ui(); center();
  }
  const okToReplace = () => !dirty || !endOf() || confirm('저장하지 않은 곡이 있습니다. 지우고 계속할까요?');

  function ui() {
    const bar = q('edTabs'); bar.textContent = '';
    S.tracks.forEach((t, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.role = 'tab'; b.textContent = `${t.name} · ${instName(t.inst)}`; b.style.setProperty('--c', colorOf(i));
      b.className = t.mute ? 'off' : ''; b.setAttribute('aria-selected', i === cur);
      b.onclick = () => { cur = i; sel = null; ui(); center(); };
      bar.appendChild(b);
    });
    if (S.tracks.length < MAX_TRACKS) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = '＋ 파트'; b.style.setProperty('--c', 'transparent');
      b.onclick = () => { stop(); mark(); S.tracks.push({ inst: 'piano', name: `파트 ${S.tracks.length + 1}`, notes: [], mute: false, vol: 1 }); cur = S.tracks.length - 1; sel = null; ui(); center(); };
      bar.appendChild(b);
    }
    mixer();
    q('edTName').value = track().name; q('edInst').value = track().inst; q('edMute').textContent = track().mute ? '🔇 소리 켜기' : '🔊 소리 끄기';
    q('edTDel').disabled = S.tracks.length < 2; q('edUp').disabled = q('edDown').disabled = isDrum();
    ed.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === tool));
    cv.style.touchAction = tool === 'pan' ? 'auto' : 'none'; cv.style.cursor = tool === 'pan' ? 'grab' : tool === 'erase' ? 'not-allowed' : 'crosshair';
    if (!ed.hidden) useSound();
    draw();
  }
  function mixer() {                                    // 파트별 볼륨. 듣는 중에도 바로 바뀐다
    const box = q('edMix'); box.textContent = '볼륨';
    S.tracks.forEach((t, i) => {
      const l = document.createElement('label'), dot = document.createElement('i'), x = document.createElement('input'), b = document.createElement('b');
      l.style.setProperty('--c', colorOf(i)); Object.assign(x, { type: 'range', min: 0, max: 2, step: 0.05, value: t.vol }); x.setAttribute('aria-label', `${t.name} 볼륨`);
      const show = () => { b.textContent = Math.round(t.vol * 100) + '%'; }; show();
      let moved = false;
      x.oninput = () => { if (!moved) { mark(); moved = true; } t.vol = +x.value; show(); if (play && play.gains[i]) play.gains[i].gain.value = t.vol; };
      x.onchange = () => { moved = false; x.blur(); };
      l.append(dot, t.name, x, b); box.append(l);
    });
  }
  function useSound() {                                 // 아래 건반도 지금 파트의 악기 소리로
    const s = $('soundSel'); if (s.disabled || s.value === track().inst) return;
    s.value = track().inst; s.dispatchEvent(new Event('change'));
  }
  function center() {                                   // 음이 있는 높이가 보이게
    const [lo, hi] = rows(), n = track().notes, mid = n.length ? n.reduce((s, x) => s + x[0], 0) / n.length : 67;
    draw(); roll.scrollTop = (hi - mid) * ROW - roll.clientHeight / 2 + RULER; if (hi - lo < 20) roll.scrollTop = 0; draw();
  }

  // ───────────── 피아노 롤 그리기 (보이는 부분만) ─────────────
  let raf = 0;
  const draw = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); };
  function paint() {
    if (ed.hidden) return;
    const [lo, hi] = rows(), W = roll.clientWidth, H = roll.clientHeight, dpr = window.devicePixelRatio || 1;
    const beats = Math.max(Math.ceil(endOf() / 4) * 4 + 16, Math.ceil(cursor) + 16, W / zoom), fullH = (hi - lo + 1) * ROW + RULER;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = W + 'px'; cv.style.height = H + 'px'; }
    Object.assign(q('edSpace').style, { width: KEYS + beats * zoom + 'px', height: Math.max(1, fullH - H) + 'px' });
    const sx = roll.scrollLeft, sy = roll.scrollTop, X = b => KEYS + b * zoom - sx, Y = m => RULER + (hi - m) * ROW - sy;
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = '#141c2b'; g.fillRect(0, 0, W, H); g.textBaseline = 'middle';
    for (let m = lo; m <= hi; m++) { const y = Y(m); if (y < -ROW || y > H) continue; g.fillStyle = !isDrum() && isBlackKey(m) ? '#182335' : '#1f2c40'; g.fillRect(KEYS, y, W, ROW - 1); }
    const snap = +q('edSnap').value;
    for (let b = Math.floor(sx / zoom / snap) * snap; X(b) < W; b += snap) { if (X(b) < KEYS) continue; g.fillStyle = b % 4 === 0 ? '#6d8199' : b % 1 === 0 ? '#3a4c63' : '#283850'; g.fillRect(X(b), RULER, 1, H); }
    const order = S.tracks.map((_, i) => i).filter(i => i !== cur && (S.tracks[i].inst === 'drums') === isDrum()).concat(cur);
    for (const i of order) {
      g.globalAlpha = i === cur ? 1 : 0.28;
      for (const n of S.tracks[i].notes) {
        const x = X(n[1]), w = n[2] * zoom, y = Y(n[0]);
        if (x + w < KEYS || x > W || y < 0 || y > H) continue;
        g.fillStyle = i === cur ? '#5fd6c6' : colorOf(i); g.fillRect(x + 1, y + 1, Math.max(3, w - 2), ROW - 3);
        if (i !== cur) continue;
        if (n === sel) { g.strokeStyle = '#ffe16b'; g.lineWidth = 2; g.strokeRect(x + 1, y + 1, Math.max(3, w - 2), ROW - 3); }
        if (w > 26 && !isDrum()) { g.fillStyle = '#10202e'; g.font = 'bold 10px sans-serif'; g.textAlign = 'left'; g.fillText(SOL12[n[0] % 12], x + 5, y + ROW / 2); }
      }
    }
    g.globalAlpha = 1;
    for (let m = lo; m <= hi; m++) {                    // 왼쪽 건반
      const y = Y(m); if (y < -ROW || y > H) continue;
      const bk = !isDrum() && isBlackKey(m);
      g.fillStyle = bk ? '#1b2a3a' : '#fbfbf8'; g.fillRect(0, y, KEYS - 2, ROW - 1); g.fillStyle = bk ? '#c7d3de' : '#1b2a3a'; g.font = '10px sans-serif'; g.textAlign = 'left';
      g.fillText(isDrum() ? kits.drums.sounds[KEY_MAP[m % 12]][0] : m % 12 === 0 ? `도 ${m / 12 - 1}` : SOL12[m % 12], 4, y + ROW / 2, KEYS - 8);
    }
    g.fillStyle = '#0d141d'; g.fillRect(0, 0, W, RULER); g.fillStyle = '#c7d3de'; g.font = '11px sans-serif'; g.textAlign = 'left';
    for (let b = Math.max(0, Math.floor(sx / zoom / 4) * 4); X(b) < W; b += 4) if (X(b) >= KEYS - 1) g.fillText(b / 4 + 1, X(b) + 4, RULER / 2);
    const px = X(play ? Math.max(0, beatNow()) : cursor);
    if (px >= KEYS) { g.fillStyle = rec ? '#ff6b7a' : '#ffe16b'; g.fillRect(px - 1, 0, 2, H); g.beginPath(); g.moveTo(px - 6, 0); g.lineTo(px + 6, 0); g.lineTo(px, 9); g.fill(); }
  }
  roll.addEventListener('scroll', draw); new ResizeObserver(draw).observe(roll);

  // ───────────── 노트 찍기·옮기기 ─────────────
  let act = null;
  function spot(e) {
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, [lo, hi] = rows();
    return { x, y, beat: (x - KEYS + roll.scrollLeft) / zoom, midi: clamp(hi - Math.floor((y - RULER + roll.scrollTop) / ROW), lo, hi) };
  }
  const noteAt = p => track().notes.slice().reverse().find(n => n[0] === p.midi && p.beat >= n[1] && p.beat < Math.max(n[1] + n[2], n[1] + 6 / zoom));
  function listen(midi) { const c = getCtx(); sound(track(), midi, c.currentTime, 0.35, masterGain); }
  function remove(n) { const i = track().notes.indexOf(n); if (i >= 0) { mark(); track().notes.splice(i, 1); if (sel === n) sel = null; draw(); } }
  cv.addEventListener('pointerdown', e => {
    if (e.button === 2) return;
    const p = spot(e), snap = +q('edSnap').value;
    if (p.y < RULER && p.x >= KEYS) { cursor = Math.max(0, Math.round(p.beat / snap) * snap); if (play && !rec) start(cursor); draw(); return; }
    if (p.x < KEYS) { listen(p.midi); return; }
    if (tool === 'pan') { if (e.pointerType === 'mouse') { act = { kind: 'pan', x: e.clientX, y: e.clientY, l: roll.scrollLeft, t: roll.scrollTop }; cv.setPointerCapture(e.pointerId); } return; }
    e.preventDefault(); cv.setPointerCapture(e.pointerId);
    const n = noteAt(p);
    if (tool === 'erase') { act = { kind: 'erase' }; if (n) remove(n); return; }
    if (n) { mark(); sel = n; const edge = (n[1] + n[2] - p.beat) * zoom; act = { kind: edge < Math.min(9, n[2] * zoom / 3) ? 'size' : 'move', n, off: p.beat - n[1], was: n[0] }; if (act.kind === 'move') listen(n[0]); }
    else {
      mark(); const add = [p.midi, Math.max(0, Math.floor(p.beat / snap) * snap), isDrum() ? snap : Math.max(snap, lastLen)];
      track().notes.push(add); sel = add; act = { kind: 'size', n: add, fresh: true, x: p.x }; listen(p.midi);
    }
    draw();
  });
  cv.addEventListener('pointermove', e => {
    if (!act) return;
    const p = spot(e), snap = +q('edSnap').value;
    if (act.kind === 'pan') { roll.scrollLeft = act.l - (e.clientX - act.x); roll.scrollTop = act.t - (e.clientY - act.y); return; }
    if (act.kind === 'erase') { const n = noteAt(p); if (n) remove(n); return; }
    if (act.fresh && Math.abs(p.x - act.x) < 6) return;
    act.fresh = false;
    if (act.kind === 'size') { act.n[2] = Math.max(snap, Math.ceil((p.beat - act.n[1]) / snap - 0.2) * snap); lastLen = act.n[2]; }
    else { act.n[1] = Math.max(0, Math.round((p.beat - act.off) / snap) * snap); if (p.midi !== act.n[0]) { act.n[0] = p.midi; listen(p.midi); } }
    draw();
  });
  ['pointerup', 'pointercancel'].forEach(t => cv.addEventListener(t, () => { act = null; }));
  cv.addEventListener('dblclick', e => { if (tool === 'draw' && spot(e).y > RULER) { const n = noteAt(spot(e)); if (n) remove(n); } });
  cv.addEventListener('contextmenu', e => { e.preventDefault(); const n = noteAt(spot(e)); if (n) remove(n); });
  function doUndo() { if (rec || !undo.length) return; stop(); S.tracks = JSON.parse(undo.pop()); cur = Math.min(cur, S.tracks.length - 1); sel = null; ui(); }
  window.addEventListener('keydown', e => {
    if (ed.hidden || e.target.closest?.('input,select,textarea')) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); remove(sel); }
    else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); doUndo(); }
    else if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); play ? stop() : start(cursor); }
  });

  // ───────────── 듣기 ─────────────
  let play = null, rec = null;
  function sound(t, midi, when, len, dest, ctx = getCtx()) {
    const snap = { root: 60, len: MAX_LEN, rel: 0.15, loop: false };
    if (t.inst === 'drums') return makeVoice(ctx, dest, snap, midi, when, kitBufs('drums')[KEY_MAP[midi % 12]]);
    const hit = sfNear(t.inst, midi);
    if (hit) { snap.root = hit[0]; snap.buffer = hit[1]; }
    else { snap.buffer = presets[t.inst] || presets.piano; snap.root = presetRoot[t.inst] || 60; snap.loop = sustainedPresets.has(t.inst); }
    const v = makeVoice(ctx, dest, snap, midi, when); endVoice(v, when + Math.max(0.05, len), 0.15); return v;
  }
  const beatNow = () => play.from + (getCtx().currentTime - play.t0) * S.bpm / 60;
  function start(from) {
    stop();
    const ctx = getCtx(), bus = ctx.createGain(); bus.gain.value = 0.6; bus.connect(masterGain);
    S.tracks.forEach(t => sfLoad(t.inst));
    play = { from, t0: ctx.currentTime + 0.12, done: from, click: Math.ceil(from), bus, gains: S.tracks.map(t => { const k = ctx.createGain(); k.gain.value = t.vol; k.connect(bus); return k; }) };
    play.timer = setInterval(feed, 40); feed();
    q('edPlay').textContent = '■ 멈춤'; loopDraw();
  }
  function feed() {
    const until = beatNow() + 0.25 * S.bpm / 60, at = b => play.t0 + (b - play.from) * 60 / S.bpm;
    S.tracks.forEach((t, i) => { if (!t.mute) for (const n of t.notes) if (n[1] >= play.done && n[1] < until) sound(t, n[0], at(n[1]), n[2] * 60 / S.bpm, play.gains[i] || play.bus); });
    if (rec) for (; play.click < until; play.click++) {
      const ctx = getCtx(), o = ctx.createOscillator(), k = ctx.createGain(), w = at(play.click);
      o.frequency.value = play.click % 4 ? 900 : 1500; k.gain.setValueAtTime(0.3, w); k.gain.exponentialRampToValueAtTime(0.001, w + 0.05);
      o.connect(k).connect(clickOut(ctx)); o.start(w); o.stop(w + 0.06);
    }
    play.done = Math.max(play.done, until);
    if (!rec && beatNow() > endOf() + 0.5) { stop(); cursor = 0; draw(); }
  }
  function loopDraw() {
    if (!play) return;
    const x = KEYS + beatNow() * zoom - roll.scrollLeft;
    if (!act && (x > roll.clientWidth - 40 || x < KEYS)) roll.scrollLeft = Math.max(0, beatNow() * zoom - 60);
    paint(); requestAnimationFrame(loopDraw);
  }
  function stop() {
    if (rec) endRec();
    if (!play) return;
    clearInterval(play.timer); const b = play.bus; cursor = Math.max(0, Math.round(beatNow() * 4) / 4); play = null;
    b.gain.setTargetAtTime(0, audioCtx.currentTime, 0.02); setTimeout(() => b.disconnect(), 300);
    q('edPlay').textContent = '▶ 듣기'; draw();
  }
  q('edPlay').onclick = () => play ? stop() : endOf() ? start(cursor >= endOf() ? 0 : cursor) : say('아직 노트가 없습니다.', true);
  q('edHome').onclick = () => { stop(); cursor = 0; roll.scrollLeft = 0; draw(); };

  // ───────────── 건반으로 치면서 녹음 ─────────────
  const press = window.noteOn, release = window.noteOff, toJam = window.jamNote, playRoom = window.playSong;
  const late = () => ((audioCtx.outputLatency || 0) + (audioCtx.baseLatency || 0)) * S.bpm / 60;
  function putNote(m) {
    const s = rec.open[m]; delete rec.open[m];
    const snap = +q('edSnap').value, len = beatNow() - late() - s, at = Math.round(s / snap) * snap;
    if (s < rec.from - snap / 2) return;                // 네 박을 세는 동안 친 음은 뺀다
    track().notes.push([isDrum() ? 48 + m % 12 : m, Math.max(rec.from, at), isDrum() ? snap : Math.max(snap, Math.round(len / snap) * snap)]); rec.n++;
  }
  window.noteOn = function (m, ...r) { if (rec && !(m in rec.open)) rec.open[m] = beatNow() - late(); return press.call(this, m, ...r); };
  window.noteOff = function (m, ...r) { if (rec && m in rec.open) { putNote(m); } return release.call(this, m, ...r); };
  window.jamNote = function (...r) { if (ed.hidden) return toJam.apply(this, r); };            // 편집하며 치는 소리는 방에 보내지 않는다
  window.playSong = function (...r) { if (!ed.hidden) close(); return playRoom.apply(this, r); };  // 합주가 시작되면 편집 화면을 접는다
  function endRec() { Object.keys(rec.open).forEach(m => putNote(+m)); const n = rec.n; rec = null; q('edRec').textContent = '● 치면서 녹음'; say(n ? `노트 ${n}개를 녹음했습니다.` : '녹음된 노트가 없습니다.'); }
  q('edRec').onclick = () => {
    if (rec) return stop();
    const from = Math.round(cursor); stop(); mark(); start(from - 4);
    play.done = from - 4; rec = { from, open: {}, n: 0 }; q('edRec').textContent = '■ 녹음 끝내기'; say('네 박 뒤부터 녹음합니다. 아래 건반이나 키보드로 치세요.');
  };

  // ───────────── 도구·파트 버튼 ─────────────
  ed.querySelectorAll('[data-tool]').forEach(b => { b.onclick = () => { tool = b.dataset.tool; ui(); }; });
  q('edSnap').addEventListener('change', () => { lastLen = +q('edSnap').value; draw(); });
  const setZoom = k => { const b = roll.scrollLeft / zoom; zoom = clamp(zoom * k, 12, 160); paint(); roll.scrollLeft = b * zoom; draw(); };
  q('edIn').onclick = () => setZoom(1.4); q('edOut').onclick = () => setZoom(1 / 1.4); q('edUndo').onclick = doUndo;
  q('edTName').onchange = () => { mark(); track().name = tidy(q('edTName').value) || '파트'; ui(); };
  q('edInst').onchange = () => {
    const to = q('edInst').value, drum = isDrum(); if (rec) stop(); mark();
    if ((to === 'drums') !== drum) track().notes.forEach(n => { n[0] = to === 'drums' ? 48 + n[0] % 12 : n[0]; });
    track().inst = to; ui(); center();
  };
  q('edMute').onclick = () => { track().mute = !track().mute; ui(); };
  const octave = k => { const l = track().notes; if (l.some(n => n[0] + k < LO || n[0] + k > HI)) return say('건반 범위를 벗어나는 음이 있어 옮길 수 없습니다.', true); mark(); l.forEach(n => { n[0] += k; }); ui(); center(); };
  q('edUp').onclick = () => octave(12); q('edDown').onclick = () => octave(-12);
  q('edTDel').onclick = () => { stop(); mark(); S.tracks.splice(cur, 1); cur = Math.max(0, cur - 1); sel = null; ui(); center(); };
  q('edBpm').onchange = () => { const b = beatNowSafe(); S.bpm = clamp(Math.round(+q('edBpm').value) || 100, 40, 220); q('edBpm').value = S.bpm; dirty = true; if (play && !rec) start(b); };
  const beatNowSafe = () => play ? Math.max(0, beatNow()) : cursor;
  q('edName').oninput = () => { S.name = tidy(q('edName').value); dirty = true; };
  function tab(auto) { q('edAuto').hidden = !auto; q('edMan').hidden = auto; q('edAutoTab').setAttribute('aria-selected', auto); q('edManTab').setAttribute('aria-selected', !auto); }
  q('edAutoTab').onclick = () => tab(true); q('edManTab').onclick = () => tab(false); tab(true);

  let busy = false;
  // ───────────── 저장 (이 브라우저) ─────────────
  let mine = [];
  try { mine = JSON.parse(localStorage.getItem('mySongs')) || []; } catch (e) { /* 저장소 없음 */ }
  const idOf = r => Array.isArray(r) ? r[0] : r.id, nameOf = r => Array.isArray(r) ? r[1] : r.name;
  function register(r) {                                // 예전 형식(배열)으로 저장한 곡도 그대로 읽는다
    if (Array.isArray(r)) { addSong(...r); SONGS[r[0]].mine = true; } else addCustomSong(r);
    const o = [...$('soloSong').options].find(x => x.value === idOf(r));
    if (o) o.textContent = '★ ' + nameOf(r); else $('soloSong').add(new Option('★ ' + nameOf(r), idOf(r)));
  }
  function persist() { try { localStorage.setItem('mySongs', JSON.stringify(mine)); return true; } catch (e) { return false; } finally { setTimeout(fillMine); } }
  const solo = id => { $('soloSong').value = id; $('soloSong').dispatchEvent(new Event('change')); };
  function save() {
    stop();
    const parts = S.tracks.filter(t => t.notes.length).map(t => ({ inst: t.inst, name: t.name, vol: t.vol, notes: t.notes.map(n => n.slice()).sort((a, b) => a[1] - b[1] || a[0] - b[0]) }));
    if (!parts.length) { say('노트를 먼저 넣어 주세요.', true); return false; }
    const lead = Math.floor(Math.min(...parts.flatMap(p => p.notes.map(n => n[1]))) / 4) * 4;   // 앞의 빈 마디는 뺀다
    if (lead) { parts.forEach(p => p.notes.forEach(n => { n[1] -= lead; })); }
    S.id = S.id || 'my' + Date.now() % 1e9; S.name = S.name || `내 음악 ${mine.length + 1}`; q('edName').value = S.name;
    const row = { id: S.id, name: S.name, bpm: S.bpm, parts }, i = mine.findIndex(r => idOf(r) === S.id);
    if (i >= 0) mine[i] = row; else mine.push(row);
    const ok = persist(); register(row); solo(S.id); songs(); dirty = false;
    say(ok ? `"${S.name}"을 저장했습니다. 혼자 연주와 합주곡 목록에 ★로 표시됩니다.` : '저장 공간이 부족해 새로고침하면 사라집니다. 안 쓰는 곡을 지워 주세요.', !ok);
    return true;
  }
  function songs() {
    const ul = q('edSongs'); ul.textContent = mine.length ? '' : '아직 없습니다.';
    for (const r of mine) {
      const li = document.createElement('li'), s = document.createElement('span'), e = document.createElement('button'), d = document.createElement('button');
      s.textContent = nameOf(r); s.title = nameOf(r); e.type = d.type = 'button'; e.textContent = '편집'; d.textContent = '삭제';
      e.onclick = () => {
        if (!okToReplace()) return;
        const song = SONGS[idOf(r)];
        load({ id: idOf(r), name: nameOf(r), bpm: song.bpm, tracks: song.parts.map(p => {
          let t = 0; return { inst: p.inst, name: p.name || ROLE[p.role] || '파트', vol: p.vol, notes: p.seq || p.notes.map(([m, l]) => { const n = [m, t, l]; t += l; return n; }).filter(n => n[0]) };
        }) });
        say(`"${nameOf(r)}"을 불러왔습니다.`);
      };
      d.onclick = () => {
        if (!confirm(`"${nameOf(r)}"을 삭제할까요?`)) return;
        mine = mine.filter(x => x !== r); delete SONGS[idOf(r)]; persist();
        const o = [...$('soloSong').options].find(x => x.value === idOf(r)); if (o) o.remove();
        $('soloSong').dispatchEvent(new Event('change')); if (S.id === idOf(r)) S.id = ''; songs(); say('삭제했습니다.');
      };
      li.append(s, e, d); ul.appendChild(li);
    }
  }
  mine.forEach(register); songs(); fillMine();
  q('edSave').onclick = save;
  q('edGame').onclick = () => { if (!save()) return; const id = S.id; close(); solo(id); $('soloStart').click(); };
  q('edJam').onclick = () => {
    if (!save()) return;
    if (!jamMe) return say('저장했습니다. 방에 들어가면 합주곡 목록의 "내가 만든 곡"에서 고를 수 있습니다.');
    const id = S.id; close(); chooseSong(id);
  };
  // ───────────── 내보내기 / 곡 파일 불러오기 ─────────────
  const loadScript = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => { s.remove(); no(new Error(`${src.split('?')[0]}를 불러오지 못했습니다. index.html과 같은 폴더에 올렸는지 확인하세요.`)); }; document.head.appendChild(s); });
  async function renderSong() {                        // 듣기와 같은 소리를 파일용으로 한 번에 만든다
    const list = S.tracks.filter(t => !t.mute && t.vol > 0 && t.notes.length); if (!list.length) throw new Error('소리가 켜진 파트가 없습니다.');
    await waitSounds(list);
    const sec = 60 / S.bpm, first = Math.min(...list.flatMap(t => t.notes.map(n => n[1]))), end = Math.max(...list.flatMap(t => t.notes.map(n => n[1] + n[2])));
    const off = new OfflineAudioContext(2, Math.ceil(((end - first) * sec + 2.2) * 44100), 44100), bus = off.createGain();
    bus.gain.value = 0.5; bus.connect(makeReverb(off, limiter(off), parseFloat($('reverb').value)).input);
    for (const t of list) { const k = off.createGain(); k.gain.value = t.vol; k.connect(bus); for (const n of t.notes) sound(t, n[0], 0.05 + (n[1] - first) * sec, n[2] * sec, k, off); }
    const buf = await off.startRendering(); let peak = 0;
    for (let c = 0; c < 2; c++) for (const v of buf.getChannelData(c)) peak = Math.max(peak, Math.abs(v));
    const g = peak ? 0.95 / peak : 1; for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] *= g; }   // 작게 녹음되지 않게
    return buf;
  }
  async function toMp3(buf) {
    if (!window.Mp3Encoder) await loadScript('mp3.js?v=20261224e');
    const enc = new Mp3Encoder(2, buf.sampleRate, 192), out = [], ch = [0, 1].map(c => Int16Array.from(buf.getChannelData(c), v => Math.max(-1, Math.min(1, v)) * 32767));
    for (let i = 0, k = 0; i < ch[0].length; i += 1152, k++) {
      const b = enc.encodeBuffer(ch[0].subarray(i, i + 1152), ch[1].subarray(i, i + 1152)); if (b.length) out.push(new Uint8Array(b));
      if (k % 200 === 0) { q('edProg').value = i / ch[0].length; await new Promise(r => setTimeout(r)); }
    }
    const b = enc.flush(); if (b.length) out.push(new Uint8Array(b));
    return new Blob(out, { type: 'audio/mpeg' });
  }
  function toMidi() {                                  // 파트마다 트랙 하나. 악기와 볼륨도 넣는다
    const num = (v, n) => Array.from({ length: n }, (_, i) => (v >>> (8 * (n - 1 - i))) & 255), chunk = b => [0x4D, 0x54, 0x72, 0x6B, ...num(b.length, 4), ...b];
    const us = Math.round(60000000 / S.bpm), list = S.tracks.filter(t => t.notes.length), files = [chunk([0, 255, 81, 3, ...num(us, 3), 0, 255, 47, 0])];
    const back = { 48: 36, 49: 37, 50: 38, 51: 39, 52: 42, 53: 46, 54: 47, 55: 43, 56: 56, 57: 50, 58: 51, 59: 49 };
    let next = 0;
    for (const t of list) {
      const drum = t.inst === 'drums', ch = drum ? 9 : next++, ev = [], name = [...new TextEncoder().encode(t.name)], gm = GM.find(x => x[1] === t.inst);
      if (!drum && next === 9) next++;
      for (const n of t.notes) { const m = drum ? back[48 + n[0] % 12] : n[0] - (LOW.has(t.inst) ? 12 : 0), a = Math.round(n[1] * 480), z = Math.max(a + 1, Math.round((n[1] + n[2]) * 480)); ev.push([a, 1, [0x90 | ch, m, 100]], [z, 0, [0x80 | ch, m, 0]]); }
      ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);     // 같은 때면 끄기가 먼저
      const b = [0, 255, 3, ...vlq(name.length), ...name, ...(drum ? [] : [0, 0xC0 | ch, gm ? gm[0] : 0]), 0, 0xB0 | ch, 7, Math.min(127, Math.round(t.vol * 100))]; let last = 0;
      for (const [at, , d] of ev) { b.push(...vlq(at - last), ...d); last = at; }
      b.push(0, 255, 47, 0); files.push(chunk(b));
    }
    return new Blob([new Uint8Array([0x4D, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, ...num(files.length, 2), 1, 0xE0]), ...files.map(f => new Uint8Array(f))], { type: 'audio/midi' });
  }
  const toFile = () => new Blob([JSON.stringify({ app: 'friend-piano', n: S.name || '이름 없는 곡', b: S.bpm, p: S.tracks.filter(t => t.notes.length).map(t => ({ i: t.inst, n: t.name, v: t.vol, s: t.notes })) })], { type: 'application/json' });
  q('edOut2').onclick = () => { if (busy) return say('지금 하는 작업이 끝난 뒤에 내보낼 수 있습니다.', true); if (!endOf()) return say('노트를 먼저 넣어 주세요.', true); stop(); q('edExp').showModal(); };
  q('edExpX').onclick = () => q('edExp').close();
  q('edExp').addEventListener('keydown', e => e.stopPropagation());
  ed.querySelectorAll('[data-ex]').forEach(b => { b.onclick = async () => {
    const kind = b.dataset.ex, file = (S.name || '내 음악').replace(/[\\/:*?"<>|]/g, '').trim() + '.' + kind;
    q('edExp').close(); setBusy(true);
    try {
      say(`${kind.toUpperCase()} 파일을 만드는 중…`);
      download(kind === 'json' ? toFile() : kind === 'mid' ? toMidi() : kind === 'wav' ? encodeWav(await renderSong()) : await toMp3(await renderSong()), file);
      say(`"${file}"을 내보냈습니다. 브라우저의 다운로드 폴더를 확인하세요.`);
    } catch (e) { say('내보내지 못했습니다: ' + (e.message || e), true); }
    setBusy(false);
  }; });
  q('edLoad').onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f || busy || !okToReplace()) return;
    try { const r = readSong(await f.text()); load({ name: r.name, bpm: r.bpm, tracks: r.parts }, true); if (save()) say(`"${S.name}"을 내 곡에 추가했습니다.`); }
    catch (x) { say('이 사이트에서 내보낸 곡 파일이 아니거나 파일이 손상됐습니다.', true); }
  };
  q('edNew').onclick = () => { if (okToReplace()) { load(blank()); say('새 곡을 시작합니다.'); } };

  // ───────────── AI 분석 ─────────────
  function setBusy(on) { busy = on; ['edGo', 'edAudio', 'edMidi', 'edNew'].forEach(id => { q(id).disabled = on; }); q('edProg').hidden = !on; q('edProg').value = 0; if (!on) q('edLive').hidden = true; }
  let aiLoad = null;
  const loadAI = () => aiLoad = aiLoad || new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = 'ai-model.js?v=20261224d'; s.onload = ok;
    s.onerror = () => { aiLoad = null; s.remove(); no(new Error('ai-model.js를 불러오지 못했습니다. index.html과 같은 폴더에 올렸는지 확인하세요.')); };
    document.head.appendChild(s);
  });
  async function toPcm(data, maxSec) {                  // 22050Hz 모노로
    let a;
    try { a = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(data); } catch (e) { throw new Error('소리를 읽지 못했습니다. 다른 파일로 해 보세요.'); }
    const n = Math.min(a.length, Math.floor(maxSec * a.sampleRate)), out = new Float32Array(n);
    for (let c = 0; c < a.numberOfChannels; c++) { const d = a.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / a.numberOfChannels; }
    let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
    if (peak < 0.003) throw new Error('소리가 거의 들리지 않습니다. "탭 오디오 공유"를 켰는지, 영상이 음소거가 아닌지 확인하세요.');
    for (let i = 0; i < n; i++) out[i] *= 0.9 / peak;
    return out;
  }
  // ── 악기 분리: 보컬·드럼·베이스·반주로 나눈 뒤 따로 받아 적는다 ──
  const SEP = window.SEP_CFG || { ort: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/dist/ort.webgpu.min.js', models: ['https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx', 'https://unpkg.com/demucs@1.0.0/htdemucs.onnx'] };
  const hasGpu = async () => { try { return !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch (e) { return false; } };
  (async () => {
    const ok = !!SEP.ep || await hasGpu(); q('edSep').disabled = !ok; q('edSep').checked = ok && !matchMedia('(pointer: coarse)').matches;
    if (!ok) q('edSepHow').textContent = '이 브라우저에서는 그래픽 카드(WebGPU)를 쓸 수 없어 악기 분리가 꺼져 있습니다. PC의 최신 Chrome이나 Edge에서 열어 보세요.';
  })();
  function separate(left, right) {
    return new Promise((ok, no) => {
      let idle = 0; const watch = () => { clearTimeout(idle); idle = setTimeout(() => end(no, new Error('이 컴퓨터에서는 너무 오래 걸립니다')), 90000); };   // 90초 동안 진행이 없으면 일반 분석으로
      const w = new Worker('ai-separate.js?v=20261224d'), end = (f, x) => { clearTimeout(idle); w.terminate(); f(x); };   // 끝나면 메모리를 돌려준다
      w.onerror = () => end(no, new Error('ai-separate.js를 실행하지 못했습니다'));
      watch();
      w.onmessage = ({ data: m }) => {
        watch();
        if (m.t === 'load') { q('edProg').value = m.p; say(`분리 모델을 내려받는 중… ${Math.round(m.p * 100)}% (처음 한 번만)`); }
        else if (m.t === 'ready') { q('edProg').value = 0; say('악기를 분리할 준비를 하는 중…'); }
        else if (m.t === 'sep') { q('edProg').value = m.p; say(`보컬·드럼·베이스·반주로 나누는 중… ${Math.round(m.p * 100)}%`); }
        else if (m.t === 'done') end(ok, m.stems); else if (m.t === 'error') end(no, new Error(m.msg.slice(0, 120)));
      };
      w.postMessage({ left, right, cfg: SEP }, [left.buffer, right.buffer]);
    });
  }
  async function bySeparation(data, speed) {
    say('소리를 읽는 중…');
    const a = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(data.slice(0)), n = Math.min(a.length, Math.floor(+q('edLen').value / speed * 44100));
    const st = await separate(a.getChannelData(0).slice(0, n), a.getChannelData(Math.min(1, a.numberOfChannels - 1)).slice(0, n));
    const rms = x => { let t = 0; for (const v of x) t += v * v; return Math.sqrt(t / x.length); }, all = Math.hypot(...Object.values(st).map(rms));
    if (all < 0.001) throw new Error('소리가 너무 작습니다');
    const voiced = rms(st.vocals) > all * 0.25;                       // 노래가 없는 연주곡이면 보컬 쪽 소리도 반주에 합친다
    if (!voiced) for (let i = 0; i < st.other.length; i++) st.other[i] += st.vocals[i];
    const jobs = voiced ? ['vocals', 'bass', 'other'] : ['bass', 'other'], names = { vocals: '노래', bass: '베이스', other: '반주' }, got = { vocals: [], bass: [], other: [] };
    for (const [i, k] of jobs.entries()) {
      const x = st[k]; let peak = 0; for (const v of x) peak = Math.max(peak, Math.abs(v));
      if (peak < 0.004) continue;
      const y = x.map(v => v * 0.9 / peak);
      say(`${names[k]}를 받아 적는 중… (${i + 1}/${jobs.length})`);
      got[k] = await PitchAI.transcribe(y, p => { q('edProg').value = (i + p) / jobs.length; });
    }
    // 반주 쪽 소리는 여러 파트가 나눠 내므로 크기도 나눈다
    const lv = Object.fromEntries(Object.entries(st).map(([k, x]) => [k, activeRms(x)])), o = lv.other;
    const level = voiced ? { 멜로디: lv.vocals, 화음: o * 0.8, 반주: o * 0.6 } : { 멜로디: o * 0.8, 화음: o * 0.5, 반주: o * 0.4 };
    const res = arrangeStems({ ...got, drums: rms(st.drums) > all * 0.04 ? st.drums : null, voiced }, +q('edGrid').value, speed);
    if (res) res.level = { ...level, 베이스: lv.bass, 드럼: lv.drums };
    return res;
  }
  async function analyze(data, name, speed = 1) {
    say('AI를 준비하는 중… (처음 한 번만 조금 걸립니다)');
    await loadAI();
    let r = null, note = '';
    if (q('edSep').checked) {
      try { r = await bySeparation(data, speed); } catch (e) { note = ` (악기 분리는 하지 못해 섞인 소리로 분석했습니다: ${e.message})`; }
    }
    if (!r) {
      const pcm = await toPcm(data, +q('edLen').value / speed);
      say('AI가 음을 받아 적는 중…');
      const notes = await PitchAI.transcribe(pcm, p => { q('edProg').value = p; });
      r = arrange(notes, pcm, +q('edGrid').value, speed);
    }
    if (!r || !r.tracks.length) throw new Error('음을 찾지 못했습니다. 악기 소리가 또렷한 곡으로 해 보세요.');
    say('원곡에 맞춰 파트별 볼륨을 정하는 중…');
    try { await autoVolumes(r.tracks, r.bpm, r.level || {}); } catch (e) { r.tracks.forEach((t, i) => { t.vol = i ? 0.8 : 1; }); }
    load({ name: tidy(name).slice(0, 24), bpm: r.bpm, tracks: r.tracks }, true);
    if (save()) say(`"${S.name}"을 추가했습니다. ${r.tracks.map(t => t.name).join(', ')} 파트로 나누고 볼륨도 원곡에 맞췄어요. ▶ 듣기로 확인하고 틀린 노트를 고친 뒤 저장하세요.${note}`);
  }
  async function job(fn) {
    if (busy || !okToReplace()) return;
    stop(); setBusy(true);
    try { await fn(); } catch (e) { say(e.message || String(e), true); }
    setBusy(false);
  }
  q('edAudio').onchange = e => { const f = e.target.files[0]; if (f) job(async () => analyze(await f.arrayBuffer(), f.name.replace(/\.[^.]+$/, ''))).then(() => { e.target.value = ''; }); };
  q('edMidi').onchange = e => { const f = e.target.files[0]; if (f) job(async () => {
    let r; const data = await f.arrayBuffer();
    try { r = readMidi(data); } catch (x) { throw x instanceof RangeError ? new Error('MIDI 파일이 손상됐습니다.') : x; }
    load({ name: tidy(f.name.replace(/\.[^.]+$/, '')).slice(0, 24), bpm: r.bpm, tracks: r.tracks }, true);
    say(`파트 ${r.tracks.length}개를 가져왔습니다.${r.total > MAX_TRACKS ? ` 음이 많은 ${MAX_TRACKS}개만 골랐습니다.` : ''} 확인하고 저장하세요.`);
  }).then(() => { e.target.value = ''; }); };

  // ── 유튜브: 영상을 이 화면에서 재생하고, 그 소리를 탭 공유로 받아 분석한다 ──
  function parseUrl(text) {
    let u; try { u = new URL(/^https?:/.test(text) ? text : 'https://' + text); } catch (e) { return null; }
    const host = u.hostname.replace(/^(www|m|music)\./, ''), path = u.pathname.split('/').filter(Boolean);
    const id = host === 'youtu.be' ? path[0] : ['youtube.com', 'youtube-nocookie.com'].includes(host) ? u.searchParams.get('v') || (['shorts', 'embed', 'live'].includes(path[0]) ? path[1] : '') : '';
    if (!/^[\w-]{11}$/.test(id || '')) return null;
    const t = (u.searchParams.get('t') || u.searchParams.get('start') || '').match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
    return { id, from: t ? (+t[1] || 0) * 3600 + (+t[2] || 0) * 60 + (+t[3] || 0) : 0 };
  }
  let api = null, yt = null;                            // yt = { id, player, ready, blocked }
  const loadApi = () => api = api || new Promise((ok, no) => {
    if (window.YT && YT.Player) return ok();
    window.onYouTubeIframeAPIReady = ok;
    const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = () => { api = null; s.remove(); no(new Error('유튜브에 연결하지 못했습니다.')); };
    document.head.appendChild(s);
  });
  function dropVideo() { if (yt && yt.player && yt.player.destroy) yt.player.destroy(); yt = null; q('edVideo').textContent = ''; q('edVideo').hidden = true; }
  async function showVideo(v) {
    if (yt && yt.id === v.id) return yt;
    dropVideo(); const me = yt = { id: v.id, blocked: false, onState: null };
    q('edVideo').hidden = false; const spotEl = document.createElement('div'); q('edVideo').appendChild(spotEl);
    try { await loadApi(); } catch (e) { if (yt === me) dropVideo(); throw e; }
    if (yt !== me) return me;
    me.ready = new Promise(ok => {
      me.player = new YT.Player(spotEl, { videoId: v.id, playerVars: { playsinline: 1, rel: 0, origin: location.origin }, events: {
        onReady: ok, onPlaybackRateChange: e => { if (me.onRate) me.onRate(e.data); }, onStateChange: e => { if (me.onState) me.onState(e.data); },
        onError: e => { me.blocked = true; me.code = e.data; ok(); if (me.onState) me.onState('error'); if (yt === me && !busy) say(whyBlocked(me), true); },
      } });
    });
    return me;
  }
  const whyBlocked = y => [101, 150, 153].includes(y.code)
    ? '이 영상은 다른 사이트에서 재생할 수 없게 막혀 있습니다. "AI로 자동 추가"를 누르면 유튜브 탭이 열리고, 그 탭의 소리로 분석할 수 있습니다.' : '영상을 찾을 수 없습니다. 링크를 확인하세요.';
  let typing = 0;
  q('edUrl').oninput = () => { clearTimeout(typing); typing = setTimeout(() => { if (busy) return; const v = parseUrl(q('edUrl').value.trim()); if (v) showVideo(v).catch(e => say(e.message, true)); else dropVideo(); }, 400); };

  q('edGo').onclick = () => {
    const v = parseUrl(q('edUrl').value.trim());
    if (!v) { say('유튜브 링크를 확인하세요. 예: https://youtu.be/영상코드', true); q('edUrl').focus(); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return say('이 기기는 탭 소리를 들을 수 없습니다. PC의 Chrome이나 Edge에서 하거나 오디오 파일을 넣어 주세요.', true);
    if (yt && yt.id === v.id && yt.blocked && yt.code !== 2 && yt.code !== 100 && !yt.opened) {   // 막힌 영상: 먼저 유튜브 탭을 열고, 두 번째 누름에서 소리를 받는다
      yt.opened = true; window.open(`https://www.youtube.com/watch?v=${v.id}&t=${v.from}s`, '_blank', 'noopener');
      return say('유튜브 탭을 열었습니다. 이 화면으로 돌아와 "AI로 자동 추가"를 한 번 더 누르세요.');
    }
    job(() => fromVideo(v));
  };
  async function fromVideo(v) {
    const y = await showVideo(v), outside = y.blocked && [101, 150, 153].includes(y.code);
    if (y.blocked && !outside) throw new Error(whyBlocked(y));
    say(outside ? '공유 창에서 유튜브 탭을 고르고 "탭 오디오 공유"를 켠 뒤, 그 탭에서 영상을 재생하세요.' : '공유 창에서 이 탭을 고르고 "탭 오디오 공유"를 켜세요.');
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: !outside && q('edQuiet').checked }, ...(outside ? {} : { preferCurrentTab: true }), selfBrowserSurface: 'include', systemAudio: 'include' });
    } catch (e) { throw new Error(e.name === 'NotAllowedError' ? '화면 공유를 취소했습니다. 소리를 들으려면 공유가 필요합니다.' : '화면 공유를 시작하지 못했습니다.'); }
    try {
      const tracks = stream.getAudioTracks();
      if (!tracks.length) throw new Error('소리가 공유되지 않았습니다. 공유 창에서 "탭 오디오 공유"를 켜고 다시 해 주세요.');
      const data = await listenTo(tracks, y, v, outside);
      stream.getTracks().forEach(t => t.stop());
      q('edLive').hidden = true;
      let title = ''; try { title = y.player.getVideoData().title; } catch (e) { /* 제목을 못 읽으면 기본 이름 */ }
      await analyze(data, title || '유튜브 곡', y.rate);
    } finally { stream.getTracks().forEach(t => t.stop()); }
  }
  function listenTo(tracks, y, v, outside) {
    return new Promise((ok, no) => {
      const total = +q('edLen').value; let max = total, r = null, chunks = [], t0 = 0, over = false;
      const begin = () => {
        y.rate = outside ? 1 : y.player.getPlaybackRate() || 1; max = total / y.rate;      // 배속을 지원하지 않는 영상은 1배속으로 듣는다
        // 새로 담기 시작. 앞서 담던 것은 버린다
        if (r) { r.onstop = null; r.stop(); }
        const mine2 = [], m = new MediaRecorder(new MediaStream(tracks)); chunks = mine2; r = m; t0 = performance.now();
        m.ondataavailable = e => { if (e.data.size) mine2.push(e.data); };
        m.onstop = async () => { try { ok(await new Blob(mine2, { type: m.mimeType }).arrayBuffer()); } catch (e) { no(e); } };
        m.start();
      };
      const finish = err => {
        if (over) return; over = true; clearInterval(tick); clearTimeout(wait); y.onState = y.onRate = null;
        if (!outside) try { y.player.pauseVideo(); } catch (e) { /* 이미 닫힘 */ }
        if (err || !r) { if (r) { r.onstop = null; if (r.state !== 'inactive') r.stop(); } no(err || new Error('영상이 재생되지 않았습니다.')); }
        else if (r.state !== 'inactive') r.stop();
      };
      const tick = setInterval(() => {
        if (!r) return;
        const s = (performance.now() - t0) / 1000; q('edProg').value = s / max;
        say(`영상 소리를 ${y.rate}배속으로 듣는 중… 길어도 ${Math.max(0, Math.ceil(max - s))}초 남았습니다.`); if (s >= max) finish();
      }, 250);
      const wait = setTimeout(() => { if (!r) finish(new Error('영상이 재생되지 않았습니다. 영상을 한 번 눌러 재생되는지 확인하고 다시 해 주세요.')); }, 20000);
      tracks[0].addEventListener('ended', () => r ? finish() : finish(new Error('화면 공유가 끝났습니다.')));
      q('edLive').hidden = false; q('edCut').onclick = () => finish(); q('edRe').onclick = () => { if (r) begin(); };
      if (outside) { begin(); return; }
      y.onRate = () => { if (r) begin(); };             // 담는 도중에 속도가 바뀌면 빠르기가 섞이므로 처음부터 다시 담는다
      y.onState = s => { if (s === 'error') finish(new Error(whyBlocked(y))); else if (s === 1 && !r) begin(); else if (s === 0 && r) finish(); };
      y.ready.then(() => { if (over) return; if (y.blocked) return finish(new Error(whyBlocked(y))); y.player.unMute(); y.player.setVolume(100); y.player.setPlaybackRate(+q('edSpeed').value); y.player.seekTo(v.from, true); y.player.playVideo(); });
    });
  }

  // ───────────── 열기 / 닫기 ─────────────
  const openBtn = document.createElement('button');
  openBtn.type = 'button'; openBtn.id = 'edOpen'; openBtn.textContent = '🎼 나만의 음악 편집';
  $('pianoWrap').before(openBtn);
  let marks = [], before = null;
  function open() {
    if (!ed.hidden) return;
    if (run && run.room) return judge('합주가 끝난 뒤에 열 수 있어요', '#ffe16b');
    if (takeRecording) return setStatus('연주 녹음을 끝낸 뒤에 열 수 있습니다.', true);
    stopGuide(); getCtx();
    before = [$('modeSel').value, $('soundSel').value];
    if ($('modeSel').value !== 'inst') { $('modeSel').value = 'inst'; $('modeSel').dispatchEvent(new Event('change')); before[1] = $('soundSel').value; }
    marks = ['scrollBtns', 'pianoWrap'].map(id => { const m = document.createComment('editor'), el = $(id); el.before(m); ed.querySelector('.edFoot').append(el); return [m, el]; });
    ed.hidden = false; ui(); center();
  }
  function close() {
    if (ed.hidden) return;
    stop(); stopAllVoices(); if (yt && yt.player && yt.player.pauseVideo && !busy) yt.player.pauseVideo();
    marks.forEach(([m, el]) => m.replaceWith(el)); ed.hidden = true;
    $('soundSel').value = before[1]; $('soundSel').dispatchEvent(new Event('change'));
    if (before[0] !== 'inst') { $('modeSel').value = before[0]; $('modeSel').dispatchEvent(new Event('change')); }
  }
  openBtn.onclick = () => { openBtn.blur(); open(); }; q('edClose').onclick = close;
  load(blank());
  window.MusicEditor = { arrange, arrangeStems, autoVolumes, activeRms, readMidi, parseUrl, open, close };
})();
