/* SO HUM Sound Studio page: graph, strike and tone cards, preview, WAV export and stream switch.
   Sound maths lives in engine.js (also the render worker and the stream server). */
(() => {
  'use strict';
  const E = window.SohumEngine;
  const $ = (id) => document.getElementById(id);
  const STORE = 'sohum-sound-studio-doc-v2';
  const VMAX = E.MAX_LEVEL;                 // 200 %
  const LANE_H = 64, PLOT_H = 480, TOP = 14, BOTTOM = 24;
  const SNAP = 0.05;
  const MAX_WAV_SECONDS = 1800;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v, d = 2) => { const s = (+v).toFixed(d); return s.includes('.') ? s.replace(/\.?0+$/, '') : s; };
  const fmtDecay = (s) => (s < 0.1 ? Math.round(s * 1000) + ' ms' : num(s, 2) + ' s');
  const hex = (c, fallback) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : fallback);
  let uidN = 0;
  const uid = (p) => p + Date.now().toString(36).slice(-5) + (++uidN).toString(36);

  // ------------------------------------------------------------------ state
  let doc = null, stats = null, mono = null;
  let selStrike = null, editTone = null;
  const hidden = new Set();
  let showOutput = true, zoom = 1, plotW = 1000, drag = null;

  function prepare(d) {
    d = E.migrate(JSON.parse(JSON.stringify(d)));
    d.version = 2;
    d.name = d.name || 'Untitled sound';
    d.length = clamp(+d.length || 12, 1, 600);
    d.strikes = Array.isArray(d.strikes) ? d.strikes : [];
    d.tones = Array.isArray(d.tones) ? d.tones : [];
    d.strikes.forEach((s) => {
      s.id = s.id || uid('s');
      s.t = clamp(+s.t || 0, 0, d.length);
      s.partials = Array.isArray(s.partials) ? s.partials : [];
      s.partials.forEach((p, i) => { p.id = p.id || uid('p'); p.color = hex(p.color, E.PARTIAL_COLORS[i % 8]); p.on = p.on !== false; });
    });
    d.tones.forEach((t, i) => {
      t.id = t.id || uid('t'); t.color = hex(t.color, E.TONE_COLORS[i % 4]); t.on = t.on !== false;
      t.start = +t.start || 0; t.length = +t.length || d.length;
      t.nodes = Array.isArray(t.nodes) && t.nodes.length ? t.nodes : [[0, 0]];
    });
    return d;
  }
  function load() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { saved = null; }
    try { doc = prepare(saved && (saved.version === 2 || saved.partials) ? saved : E.defaultDoc()); }
    catch (e) { doc = prepare(E.defaultDoc()); }
  }
  function save() { try { localStorage.setItem(STORE, JSON.stringify(doc)); } catch (e) { /* private window */ } }
  const plainDoc = () => JSON.parse(JSON.stringify(doc));
  const L = () => doc.length;
  const strikeById = (id) => doc.strikes.find((s) => s.id === id);
  const toneById = (id) => doc.tones.find((t) => t.id === id);
  function sortStrikes() { doc.strikes.sort((a, b) => a.t - b.t); }

  // ------------------------------------------------------------------ geometry
  const xOf = (t) => (t / L()) * plotW;
  const tOf = (x) => clamp((x / plotW) * L(), 0, L());
  const yOf = (v) => TOP + (PLOT_H - TOP - BOTTOM) * (1 - Math.min(v, VMAX) / VMAX);
  const vOf = (y) => clamp((1 - (y - TOP) / (PLOT_H - TOP - BOTTOM)) * VMAX, 0, VMAX);
  const snapT = (t) => +clamp(Math.round(t / SNAP) * SNAP, 0, L() - SNAP).toFixed(2);
  function svgPt(svg, ev) { const r = svg.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; }

  function layout() {
    const w = $('scroll').clientWidth || 800;
    plotW = Math.max(300, Math.round(w * zoom));
    for (const [svg, h] of [[$('lane'), LANE_H], [$('plot'), PLOT_H]]) {
      svg.setAttribute('viewBox', `0 0 ${plotW} ${h}`);
      svg.setAttribute('width', plotW); svg.setAttribute('height', h);
    }
    const ya = $('yaxis'), H = LANE_H + PLOT_H;
    ya.setAttribute('viewBox', `0 0 46 ${H}`); ya.setAttribute('height', H);
    let g = '';
    for (let v = 0; v <= VMAX; v += 50) g += `<text x="40" y="${LANE_H + yOf(v) + 3.5}" text-anchor="end">${v}%</text>`;
    g += `<text x="40" y="${LANE_H / 2 + 4}" text-anchor="end">bell</text>`;
    ya.innerHTML = g;
  }
  function tickStep() {
    const pxPerS = plotW / L();
    return [0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120].find((s) => s * pxPerS >= 72) || 120;
  }
  function timeGrid(h, labels) {
    const st = tickStep();
    let g = '';
    for (let i = 0; i * st <= L() + 1e-9; i++) {
      const s = i * st, x = xOf(s);
      g += `<line x1="${x}" x2="${x}" y1="0" y2="${h}" stroke="var(--grid)"/>`;
      if (labels && s < L() - 1e-9) g += `<text x="${x + 4}" y="${h - 7}">${num(s, 2)}s</text>`;
    }
    return g;
  }
  const playLine = (id, h) => `<line id="${id}" x1="-10" x2="-10" y1="0" y2="${h}" stroke="var(--brass)" stroke-width="1.5" opacity=".9"/>`;

  // ------------------------------------------------------------------ graph: strikes lane
  function ringSeconds(s) {
    const on = s.partials.filter((p) => p.on !== false && p.level > 0);
    return on.length ? Math.max(...on.map((p) => p.decay * Math.log(Math.max(p.level, 5.01) / 5))) : 0;
  }
  function drawLane() {
    let g = `<defs><linearGradient id="tail" x1="0" x2="1"><stop offset="0" stop-color="#b8925a" stop-opacity=".55"/><stop offset="1" stop-color="#b8925a" stop-opacity="0"/></linearGradient></defs>`;
    g += timeGrid(LANE_H, false) + `<rect class="bg" x="0" y="0" width="${plotW}" height="${LANE_H}" fill="transparent"/>`;
    doc.strikes.forEach((s, i) => {
      const x = xOf(s.t), sel = s.id === selStrike, ring = Math.min(xOf(ringSeconds(s)), plotW - x);
      g += `<rect x="${x}" y="${LANE_H - 22}" width="${Math.max(0, ring)}" height="7" rx="3.5" fill="url(#tail)"/>`;
      g += `<g class="hit" data-strike="${s.id}"><title>Strike ${i + 1} at ${num(s.t)} s · rings about ${num(ringSeconds(s), 1)} s</title>
        <rect x="${x - 14}" y="0" width="28" height="${LANE_H}" fill="transparent"/>
        <line x1="${x}" x2="${x}" y1="30" y2="${LANE_H - 6}" stroke="#b8925a" stroke-width="${sel ? 2.5 : 1.5}"/>
        <circle cx="${x}" cy="20" r="${sel ? 12 : 10}" fill="#b8925a" stroke="${sel ? '#ece4d8' : '#1c1813'}" stroke-width="2"/>
        <text x="${x}" y="24" text-anchor="middle" style="fill:#14110e;font:600 11px var(--sans)">${i + 1}</text></g>`;
    });
    $('lane').innerHTML = g + playLine('phLane', LANE_H);
  }

  // ------------------------------------------------------------------ graph: levels
  function pathFromFn(fn, extraTimes = []) {
    const n = Math.max(200, Math.round(plotW / 2));
    const ts = [];
    for (let k = 0; k <= n; k++) ts.push((k / n) * L());
    for (const t of extraTimes) if (t >= 0 && t <= L()) ts.push(t);
    ts.sort((a, b) => a - b);
    let d = '';
    ts.forEach((t, k) => { d += (k ? 'L' : 'M') + xOf(t).toFixed(1) + ',' + yOf(fn(t)).toFixed(1); });
    return d;
  }
  function outPath() {
    if (!stats || Math.abs(stats.length - L()) > 1e-6) return '';
    const e = stats.outPct, step = stats.outStepS;
    let d = `M0,${yOf(0)}`;
    e.forEach((v, i) => { d += `L${xOf(i * step).toFixed(1)},${yOf(v).toFixed(1)}`; });
    return d + `L${plotW},${yOf(e[e.length - 1] || 0).toFixed(1)}L${plotW},${yOf(0)}Z`;
  }
  function drawPlot() {
    let g = timeGrid(PLOT_H, true);
    for (let v = 25; v <= VMAX; v += 25) {
      g += `<line x1="0" x2="${plotW}" y1="${yOf(v)}" y2="${yOf(v)}" stroke="var(--grid)" ${v % 50 ? 'stroke-dasharray="2 5"' : ''}/>`;
    }
    g += `<line x1="0" x2="${plotW}" y1="${yOf(0)}" y2="${yOf(0)}" stroke="var(--hairline-dark)"/>`;
    g += `<rect class="bg" x="0" y="0" width="${plotW}" height="${PLOT_H}" fill="transparent"/>`;
    if (showOutput) g += `<path id="outp" d="${outPath()}" fill="var(--outfill)" stroke="var(--outline)" stroke-width="1.2"/>`;
    // amplifier limit: the output never goes above this line
    g += `<line x1="0" x2="${plotW}" y1="${yOf(100)}" y2="${yOf(100)}" stroke="var(--limit)" stroke-width="2" stroke-dasharray="0.1 6" stroke-linecap="round"/>`;
    g += `<text x="${Math.max(6, (drag ? 6 : $('scroll').scrollLeft + 6))}" y="${yOf(100) - 6}" style="fill:var(--limit)">amp limit</text>`;

    for (const s of doc.strikes) {
      const sel = s.id === selStrike;
      for (const p of s.partials) {
        if (hidden.has(p.id)) continue;
        const fn = E.partialLevelFn(p, s.t, L());
        g += `<path d="${pathFromFn(fn, [s.t - 1e-4, s.t, s.t + 0.004])}" fill="none" stroke="${p.color}" stroke-width="${sel ? 2 : 1.4}" opacity="${p.on !== false ? 1 : 0.3}" stroke-linejoin="round"/>`;
      }
    }
    const tones = doc.tones.filter((t) => !hidden.has(t.id)).sort((a, b) => (a.id === editTone) - (b.id === editTone));
    for (const t of tones) {
      const ed = t.id === editTone, op = t.on !== false ? 1 : 0.3;
      const fn = E.toneLevelFn(t, L());
      const edges = E.isFullLoop(t, L()) ? [] : [t.start, t.start + 0.02, t.start + t.length - 0.02, t.start + t.length];
      g += `<path d="${pathFromFn(fn, edges)}" fill="none" stroke="${t.color}" stroke-width="${ed ? 2.6 : 1.8}" opacity="${op}" stroke-linejoin="round"/>`;
      t.nodes.forEach((n, i) => {
        const x = xOf(((n[0] % L()) + L()) % L()), y = yOf(n[1]);
        g += `<g class="hit" data-tone="${t.id}" data-i="${i}" opacity="${op}"><title>Tone ${doc.tones.indexOf(t) + 1} · ${t.hz} Hz · ${num(n[0])} s · ${Math.round(n[1])}%</title>
          <circle cx="${x}" cy="${y}" r="${ed ? 16 : 9}" fill="transparent"/>
          <circle cx="${x}" cy="${y}" r="${ed ? 7 : 3.5}" fill="${t.color}" stroke="#1c1813" stroke-width="2"/></g>`;
      });
    }
    $('plot').innerHTML = g + playLine('phPlot', PLOT_H);
  }

  // ------------------------------------------------------------------ guide
  function drawGuide() {
    const row = (id, sw, name, detail, on = true) => `<li class="${on ? '' : 'off'}">${sw}<span class="nm">${esc(name)}<span class="dt">${esc(detail)}</span></span>${id ? `<button class="eye" type="button" data-eye="${id}" aria-pressed="${!hidden.has(id)}">${hidden.has(id) ? 'hidden' : 'shown'}</button>` : '<span></span>'}</li>`;
    let h = '';
    h += `<li class="grp">Output</li>`;
    h += `<li>${'<span class="sw area"></span>'}<span class="nm">Output to amplifier<span class="dt">${stats ? `peak ${stats.peakDbfs} dBFS · ${stats.voltsAtVol100} V at vol 100` : 'preparing…'}</span></span><button class="eye" type="button" data-eye="__out" aria-pressed="${showOutput}">${showOutput ? 'shown' : 'hidden'}</button></li>`;
    h += `<li><span class="sw line" style="background:repeating-linear-gradient(90deg,var(--limit) 0 2px,transparent 2px 6px)"></span><span class="nm">Amp limit<span class="dt">${E.PEAK_LIMIT_DBFS} dBFS · output stays at or below 100 %</span></span><span></span></li>`;
    doc.strikes.forEach((s, i) => {
      h += `<li class="grp">Strike ${i + 1} · at ${num(s.t)} s</li>`;
      if (!s.partials.length) h += `<li><span></span><span class="nm"><span class="dt">No partials yet</span></span><span></span></li>`;
      for (const p of s.partials) h += row(p.id, `<span class="sw" style="background:${p.color}"></span>`, `${num(p.hz)} Hz`, `${Math.round(p.level)}% · decays ${fmtDecay(p.decay)}${p.on === false ? ' · off' : ''}`, p.on !== false);
    });
    if (doc.tones.length) h += `<li class="grp">Continuous tones</li>`;
    doc.tones.forEach((t, i) => {
      const span = E.isFullLoop(t, L()) ? 'whole loop' : `${num(t.start)}–${num(t.start + t.length)} s`;
      h += row(t.id, `<span class="sw line" style="background:${t.color}"></span>`, `Tone ${i + 1} · ${num(t.hz)} Hz`, `${t.nodes.length} dots · ${span}${t.id === editTone ? ' · editing' : ''}${t.on === false ? ' · off' : ''}`, t.on !== false);
    });
    if (hidden.size || !showOutput) h = `<li class="grp" style="display:flex;justify-content:space-between;align-items:center">Showing some items <button class="eye" type="button" data-eye="__all" aria-pressed="true">show all</button></li>` + h;
    $('guideList').innerHTML = h;
  }
  $('guideList').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-eye]'); if (!b) return;
    const id = b.dataset.eye;
    if (id === '__all') { hidden.clear(); showOutput = true; }
    else if (id === '__out') showOutput = !showOutput;
    else if (hidden.has(id)) hidden.delete(id); else hidden.add(id);
    drawPlot(); drawGuide();
  });

  // ------------------------------------------------------------------ cards: strikes
  function partialRow(p) {
    return `<div class="prow ${p.on === false ? 'off' : ''}" data-partial="${p.id}">
      <div class="l1"><input type="color" data-f="color" value="${p.color}" aria-label="Line color for ${num(p.hz)} Hz">
        <input class="hz" type="number" data-f="hz" min="20" max="20000" step="0.01" value="${p.hz}" aria-label="Frequency in Hz"><span class="dim">Hz</span>
        <label class="chk"><input type="checkbox" data-f="on" ${p.on !== false ? 'checked' : ''}> on</label>
        <button class="x" type="button" data-act="del-partial" aria-label="Remove ${num(p.hz)} Hz">✕</button></div>
      <div class="l2">Level <input type="range" data-f="level" min="0" max="${VMAX}" step="1" value="${p.level}" aria-label="Level at the strike"><span class="val">${Math.round(p.level)}%</span></div>
      <div class="l2">Decay <input class="decay" type="number" data-f="decay" min="0.005" max="60" step="0.005" value="${p.decay}" aria-label="Decay time in seconds"> s <span class="dim">to 37 %</span></div>
    </div>`;
  }
  function strikeMeta(s) { return `${s.partials.length} partial${s.partials.length === 1 ? '' : 's'} · rings about ${num(ringSeconds(s), 1)} s`; }
  function renderStrikes() {
    $('strikes').innerHTML = doc.strikes.map((s, i) => `
      <article class="card ${s.id === selStrike ? 'sel' : ''}" data-strike="${s.id}">
        <div class="card-top"><span class="ttl"><span class="badge">${i + 1}</span>Strike</span>
          <button class="btn tiny" type="button" data-act="copy-strike">Copy</button>
          <button class="btn tiny danger" type="button" data-act="del-strike">Delete</button></div>
        <div class="card-row"><label class="field">At <input type="number" data-f="t" min="0" max="${L()}" step="${SNAP}" value="${s.t}" aria-label="Strike time in seconds"> s</label>
          <span class="dim" data-meta>${strikeMeta(s)}</span></div>
        <div class="plist">${s.partials.map(partialRow).join('')}</div>
        <button class="btn" type="button" data-act="add-partial">+ Add frequency</button>
      </article>`).join('') +
      `<button class="card add" type="button" data-act="add-strike"><span class="plus">+</span>Add a strike<span class="dim">or double-click the strike lane</span></button>`;
  }
  function newPartial(s) {
    const used = s.partials.length;
    const base = s.partials.length ? Math.max(...s.partials.map((p) => p.hz)) : 485.37;
    return { id: uid('p'), hz: +Math.min(20000, base * 1.6).toFixed(2), level: 25, decay: 0.3, on: true,
      color: E.PARTIAL_COLORS[used % E.PARTIAL_COLORS.length], phase: +(Math.random() * 6.283).toFixed(3) };
  }
  function cloneStrike(s, t) {
    return { id: uid('s'), t, partials: s.partials.map((p) => ({ ...p, id: uid('p') })) };
  }
  function addStrikeAt(t) {
    const src = strikeById(selStrike) || doc.strikes[0];
    const s = src ? cloneStrike(src, t) : { id: uid('s'), t, partials: E.defaultDoc().strikes[0].partials.map((p) => ({ ...p, id: uid('p') })) };
    doc.strikes.push(s); sortStrikes(); selStrike = s.id;
    changed({ cards: true }); focusCard('strikes', s.id);
    say(`Added strike ${doc.strikes.indexOf(s) + 1} at ${num(t)} s with ${s.partials.length} partials copied from the selected strike.`);
  }
  function selectStrike(id, scroll) {
    selStrike = id;
    document.querySelectorAll('#strikes .card[data-strike]').forEach((c) => c.classList.toggle('sel', c.dataset.strike === id));
    drawLane(); drawPlot();
    if (scroll) focusCard('strikes', id);
  }
  function focusCard(list, id) {
    const el = document.querySelector(`#${list} .card[data-${list === 'strikes' ? 'strike' : 'tone'}="${id}"]`);
    if (el) el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest', inline: 'nearest' });
  }

  const strikesEl = $('strikes');
  strikesEl.addEventListener('input', (ev) => {
    const f = ev.target.dataset.f; if (!f) return;
    const card = ev.target.closest('[data-strike]'), s = strikeById(card.dataset.strike);
    const pr = ev.target.closest('[data-partial]'), p = pr && s.partials.find((q) => q.id === pr.dataset.partial);
    if (p && f === 'level') { p.level = +ev.target.value; pr.querySelector('.val').textContent = p.level + '%'; changed({ quick: true }); }
    if (p && f === 'color') { p.color = hex(ev.target.value, p.color); drawPlot(); drawGuide(); save(); }
  });
  strikesEl.addEventListener('change', (ev) => {
    const f = ev.target.dataset.f; if (!f) return;
    const card = ev.target.closest('[data-strike]'), s = strikeById(card.dataset.strike);
    const pr = ev.target.closest('[data-partial]'), p = pr && s.partials.find((q) => q.id === pr.dataset.partial);
    const v = +ev.target.value;
    if (f === 't') {
      s.t = snapT(clamp(isFinite(v) ? v : s.t, 0, L())); sortStrikes(); changed({ cards: true }); return;
    }
    if (!p) return;
    if (f === 'hz') { p.hz = +clamp(isFinite(v) && v > 0 ? v : p.hz, 20, 20000).toFixed(2); ev.target.value = p.hz; }
    if (f === 'decay') { p.decay = +clamp(isFinite(v) && v > 0 ? v : p.decay, 0.005, 60).toFixed(3); ev.target.value = p.decay; }
    if (f === 'on') { p.on = ev.target.checked; pr.classList.toggle('off', !p.on); }
    card.querySelector('[data-meta]').textContent = strikeMeta(s);
    changed({});
  });
  strikesEl.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    const card = ev.target.closest('[data-strike]');
    const s = card && strikeById(card.dataset.strike);
    if (act === 'add-strike') {
      const last = doc.strikes.length ? doc.strikes[doc.strikes.length - 1].t : -2;
      addStrikeAt(snapT((last + 2) % L())); return;
    }
    if (!s) return;
    if (!act) { if (selStrike !== s.id) selectStrike(s.id, false); return; }
    if (act === 'copy-strike') {
      const c = cloneStrike(s, snapT((s.t + 2) % L()));
      doc.strikes.push(c); sortStrikes(); selStrike = c.id; changed({ cards: true }); focusCard('strikes', c.id);
      say(`Copied strike ${doc.strikes.indexOf(s) + 1} to ${num(c.t)} s. Drag it on the strike lane or type its time.`);
    } else if (act === 'del-strike') {
      const n = doc.strikes.indexOf(s) + 1;
      doc.strikes = doc.strikes.filter((q) => q !== s);
      if (selStrike === s.id) selStrike = doc.strikes[0]?.id || null;
      changed({ cards: true }); say(`Removed strike ${n}.`);
    } else if (act === 'add-partial') {
      const p = newPartial(s); s.partials.push(p); selStrike = s.id; changed({ cards: true });
      document.querySelector(`[data-partial="${p.id}"] input.hz`)?.focus();
    } else if (act === 'del-partial') {
      const id = ev.target.closest('[data-partial]').dataset.partial;
      s.partials = s.partials.filter((q) => q.id !== id); hidden.delete(id); changed({ cards: true });
    }
  });

  // ------------------------------------------------------------------ cards: tones
  function toneSpanText(t) {
    return E.isFullLoop(t, L()) ? 'whole loop, repeats seamlessly' : `plays ${num(t.start)}–${num(t.start + t.length)} s of ${num(L())} s`;
  }
  function renderTones() {
    $('tones').innerHTML = doc.tones.map((t, i) => {
      const ed = t.id === editTone;
      return `<article class="card ${ed ? 'sel' : ''}" data-tone="${t.id}">
        <div class="card-top"><span class="ttl"><input type="color" data-f="color" value="${t.color}" aria-label="Line color for tone ${i + 1}">Tone ${i + 1}</span>
          <button class="btn tiny edit-toggle" type="button" data-act="edit-tone" aria-pressed="${ed}">${ed ? 'Editing dots' : 'Edit dots'}</button>
          <button class="btn tiny" type="button" data-act="copy-tone">Copy</button>
          <button class="btn tiny danger" type="button" data-act="del-tone">Delete</button></div>
        <div class="card-row"><input class="hz" type="number" data-f="hz" min="20" max="20000" step="0.01" value="${t.hz}" aria-label="Frequency in Hz"><span class="dim">Hz</span>
          <label class="chk"><input type="checkbox" data-f="on" ${t.on !== false ? 'checked' : ''}> on</label></div>
        <div class="card-row"><label class="field">Starts <input type="number" data-f="start" min="0" max="${L()}" step="${SNAP}" value="${num(t.start)}"> s</label>
          <label class="field">Lasts <input type="number" data-f="length" min="0.1" max="${L()}" step="${SNAP}" value="${num(Math.min(t.length, L()))}"> s</label></div>
        <div class="card-row"><label class="field">Dots <input type="number" data-f="dots" min="1" max="64" step="1" value="${t.nodes.length}"></label>
          <span class="dim" data-meta>${toneSpanText(t)}</span></div>
      </article>`;
    }).join('') + `<button class="card add" type="button" data-act="add-tone"><span class="plus">+</span>Add a tone</button>`;
  }
  function setEditTone(id) {
    editTone = id;
    renderTones(); drawPlot(); drawGuide();
  }
  const tonesEl = $('tones');
  tonesEl.addEventListener('input', (ev) => {
    if (ev.target.dataset.f !== 'color') return;
    const t = toneById(ev.target.closest('[data-tone]').dataset.tone);
    t.color = hex(ev.target.value, t.color); drawPlot(); drawGuide(); save();
  });
  tonesEl.addEventListener('change', (ev) => {
    const f = ev.target.dataset.f; if (!f || f === 'color') return;
    const card = ev.target.closest('[data-tone]'), t = toneById(card.dataset.tone), v = +ev.target.value;
    if (f === 'hz') { t.hz = +clamp(isFinite(v) && v > 0 ? v : t.hz, 20, 20000).toFixed(2); ev.target.value = t.hz; }
    if (f === 'on') t.on = ev.target.checked;
    if (f === 'start' || f === 'length') {
      if (f === 'length') t.length = +clamp(isFinite(v) ? v : t.length, 0.1, L()).toFixed(2);
      if (f === 'start') t.start = +clamp(isFinite(v) ? v : t.start, 0, L() - 0.1).toFixed(2);
      if (t.start + t.length > L()) { if (f === 'start') t.length = +(L() - t.start).toFixed(2); else t.start = +(L() - t.length).toFixed(2); }
      if (E.isFullLoop(t, L())) t.start = 0;
      changed({ cards: true }); return;
    }
    if (f === 'dots') { resampleDots(t, clamp(Math.round(v) || 1, 1, 64)); changed({ cards: true }); return; }
    card.querySelector('[data-meta]').textContent = toneSpanText(t);
    changed({});
  });
  tonesEl.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    const card = ev.target.closest('[data-tone]'), t = card && toneById(card.dataset.tone);
    if (act === 'add-tone') {
      const hz = doc.strikes[0]?.partials[0]?.hz || 485.37, n = doc.tones.length;
      const tn = { id: uid('t'), hz, on: true, color: E.TONE_COLORS[n % E.TONE_COLORS.length], phase: 0, start: 0, length: L(),
        nodes: [[+(L() * 0.25).toFixed(2), 40], [+(L() * 0.75).toFixed(2), 40]] };
      doc.tones.push(tn); editTone = tn.id; changed({ cards: true }); focusCard('tones', tn.id);
      say(`Added tone ${n + 1}. It is the editing tone now: drag its dots on the graph.`); return;
    }
    if (!t) return;
    if (!act) { if (editTone !== t.id && !ev.target.closest('input,label')) setEditTone(t.id); return; }
    if (act === 'edit-tone') setEditTone(t.id);
    else if (act === 'copy-tone') {
      const c = { ...JSON.parse(JSON.stringify(t)), id: uid('t'), color: E.TONE_COLORS[doc.tones.length % E.TONE_COLORS.length] };
      doc.tones.splice(doc.tones.indexOf(t) + 1, 0, c); editTone = c.id; changed({ cards: true }); focusCard('tones', c.id);
      say('Copied the tone. The copy is the editing tone now.');
    } else if (act === 'del-tone') {
      doc.tones = doc.tones.filter((q) => q !== t); hidden.delete(t.id);
      if (editTone === t.id) editTone = doc.tones[0]?.id || null;
      changed({ cards: true });
    }
  });
  // New dot count: dots spread evenly over the tone's span, keeping the current curve's shape.
  function resampleDots(t, n) {
    const fn = E.curveFn(t.nodes, L(), E.isFullLoop(t, L()));
    const span = E.isFullLoop(t, L()) ? [0, L()] : [t.start, t.start + t.length];
    t.nodes = Array.from({ length: n }, (_, i) => {
      const x = span[0] + ((i + 0.5) / n) * (span[1] - span[0]);
      return [+x.toFixed(2), Math.round(clamp(fn(x), 0, VMAX))];
    });
  }

  // ------------------------------------------------------------------ graph interactions
  const lane = $('lane'), plot = $('plot');
  function startDrag(svg, ev, info) {
    ev.preventDefault();
    svg.setPointerCapture(ev.pointerId);
    drag = { ...info, svg, x0: ev.clientX, y0: ev.clientY, moved: false };
  }
  function moveDrag(ev) {
    if (!drag) return;
    if (!drag.moved && Math.hypot(ev.clientX - drag.x0, ev.clientY - drag.y0) < 4) return;
    drag.moved = true; drag.svg.classList.add('dragging');
    const pt = svgPt(drag.svg, ev);
    if (drag.kind === 'strike') { drag.s.t = snapT(tOf(pt.x)); drawLane(); drawPlot(); }
    if (drag.kind === 'dot') { drag.t.nodes[drag.i] = [snapT(tOf(pt.x)), Math.round(vOf(pt.y))]; drawPlot(); }
    changed({ quick: true, noDraw: true });
  }
  function endDrag() {
    if (!drag) return;
    const d = drag; drag = null;
    d.svg.classList.remove('dragging');
    if (d.moved) { if (d.kind === 'strike') sortStrikes(); changed({ cards: true }); }
  }
  for (const svg of [lane, plot]) {
    svg.addEventListener('pointermove', moveDrag);
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
  }
  lane.addEventListener('pointerdown', (ev) => {
    const hit = ev.target.closest('[data-strike]'); if (!hit) return;
    const s = strikeById(hit.dataset.strike);
    if (selStrike !== s.id) selectStrike(s.id, true);
    startDrag(lane, ev, { kind: 'strike', s });
  });
  lane.addEventListener('dblclick', (ev) => {
    const hit = ev.target.closest('[data-strike]');
    if (hit) {
      const s = strikeById(hit.dataset.strike), n = doc.strikes.indexOf(s) + 1;
      doc.strikes = doc.strikes.filter((q) => q !== s);
      if (selStrike === s.id) selStrike = doc.strikes[0]?.id || null;
      changed({ cards: true }); say(`Removed strike ${n}.`);
      return;
    }
    addStrikeAt(snapT(tOf(svgPt(lane, ev).x)));
  });
  plot.addEventListener('pointerdown', (ev) => {
    const hit = ev.target.closest('[data-tone]'); if (!hit) return;
    const t = toneById(hit.dataset.tone);
    if (t.id !== editTone) { setEditTone(t.id); focusCard('tones', t.id); say(`Editing tone ${doc.tones.indexOf(t) + 1} (${num(t.hz)} Hz).`); return; }
    startDrag(plot, ev, { kind: 'dot', t, i: +hit.dataset.i });
  });
  plot.addEventListener('dblclick', (ev) => {
    const t = toneById(editTone);
    if (!t) { say('Add a tone first, then double-click to place its dots.'); return; }
    const hit = ev.target.closest('[data-tone]');
    if (hit && hit.dataset.tone === t.id) {
      if (t.nodes.length > 1) t.nodes.splice(+hit.dataset.i, 1); else say('A tone keeps at least one dot.');
    } else {
      const pt = svgPt(plot, ev);
      t.nodes.push([snapT(tOf(pt.x)), Math.round(vOf(pt.y))]);
    }
    changed({ cards: true });
  });

  // zoom: keep the time at the middle of the view in place
  function setZoom(z) {
    const sc = $('scroll'), mid = (sc.scrollLeft + sc.clientWidth / 2) / plotW;
    zoom = clamp(z, 1, 16); $('zoom').value = zoom;
    layout(); drawLane(); drawPlot();
    sc.scrollLeft = mid * plotW - sc.clientWidth / 2;
  }
  $('zoom').addEventListener('input', (e) => setZoom(+e.target.value));
  $('zoomIn').onclick = () => setZoom(zoom * 1.5);
  $('zoomOut').onclick = () => setZoom(zoom / 1.5);
  $('zoomFit').onclick = () => setZoom(1);
  $('scroll').addEventListener('wheel', (e) => { if (!e.ctrlKey) return; e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }, { passive: false });
  $('scroll').addEventListener('scroll', () => { const t = $('plot').querySelector('text[style*="limit"]'); if (t) t.setAttribute('x', $('scroll').scrollLeft + 6); });
  new ResizeObserver(() => { layout(); drawLane(); drawPlot(); }).observe($('scroll'));

  // ------------------------------------------------------------------ changes -> render
  let renderTimer = 0, busy = false, again = false, worker = null;
  try {
    worker = new Worker(document.querySelector('script[src$="engine.js"]').src);
    worker.onmessage = onRendered;
    worker.onerror = (e) => { if (e.preventDefault) e.preventDefault(); worker = null; busy = false; scheduleRender(0); };
  } catch (e) { worker = null; }

  function changed(o) {
    save();
    if (!o.noDraw) {
      if (o.cards) { renderStrikes(); renderTones(); }
      drawLane(); drawPlot();
    }
    if (!o.quick || o.cards) drawGuide();
    scheduleRender(o.quick ? 200 : 60);
    pushStream();
  }
  function scheduleRender(ms) { clearTimeout(renderTimer); renderTimer = setTimeout(runRender, ms); }
  function runRender() {
    if (busy) { again = true; return; }
    busy = true;
    const d = plainDoc();
    if (worker) { worker.postMessage({ id: 0, doc: d }); return; }
    setTimeout(() => {
      try { const r = E.render(d); onRendered({ data: { mono: r.mono, stats: r.stats } }); }
      catch (err) { onRendered({ data: { error: String(err.message || err) } }); }
    }, 0);
  }
  function onRendered(e) {
    busy = false;
    const d = e.data;
    if (d.error) say('Could not build the sound: ' + d.error, true);
    else {
      mono = d.mono; stats = d.stats;
      showPeak(); wavInfo();
      if (!drag) { const o = $('outp'); if (o) o.setAttribute('d', outPath()); }
      drawGuide();
      if (previewing) restartPreview(position());
    }
    if (again) { again = false; runRender(); }
  }
  function showPeak() {
    const p = $('peak');
    p.textContent = `Peak ${stats.peakDbfs} dBFS · ${stats.voltsAtVol100} V` + (stats.limited ? ` · turned down ${Math.abs(stats.gainDb)} dB` : '');
    p.className = 'pill ' + (stats.limited ? 'warn' : 'ok');
    p.title = stats.limited
      ? `Your levels add up to ${stats.peakBeforeDbfs} dBFS, above the amplifier limit (${E.PEAK_LIMIT_DBFS} dBFS), so the whole loop is turned down ${Math.abs(stats.gainDb)} dB.`
      : 'Within the amplifier limit.';
  }

  // ------------------------------------------------------------------ preview in the browser
  let actx = null, src = null, t0 = 0, previewing = false, raf = 0;
  const position = () => (actx ? (((actx.currentTime - t0) % L()) + L()) % L() : 0);
  function restartPreview(pos) {
    const b = actx.createBuffer(1, mono.length, E.RATE);
    b.copyToChannel(mono, 0);
    const s = actx.createBufferSource();
    s.buffer = b; s.loop = true; s.connect(actx.destination);
    if (src) { try { src.stop(); } catch (e) { /* already stopped */ } }
    s.start(0, pos % (mono.length / E.RATE)); t0 = actx.currentTime - pos; src = s;
  }
  $('preview').onclick = async () => {
    if (previewing) {
      previewing = false; try { src.stop(); } catch (e) { /* ignore */ } src = null;
      $('preview').innerHTML = '<span class="ico">▶</span> Preview';
      return;
    }
    if (!mono) { say('The sound is still being prepared. Try again in a moment.'); return; }
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      await actx.resume();
      restartPreview(0);
    } catch (e) { say('This browser could not start audio: ' + e.message, true); return; }
    previewing = true;
    $('preview').innerHTML = '<span class="ico">❚❚</span> Stop preview';
    tick();
  };
  let streamPos = null;   // { pos, at } from the stream server
  function tick() {
    cancelAnimationFrame(raf);
    let pos = null;
    if (previewing) pos = position();
    else if (streamOn && streamPos) pos = (streamPos.pos + (performance.now() - streamPos.at) / 1000) % L();
    const x = pos == null ? -10 : xOf(pos);
    for (const id of ['phLane', 'phPlot']) { const l = $(id); if (l) { l.setAttribute('x1', x); l.setAttribute('x2', x); } }
    if (pos != null) raf = requestAnimationFrame(tick);
  }

  // ------------------------------------------------------------------ save as WAV
  const safeName = () => (doc.name || 'SohumSound').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'SohumSound';
  function wavLoops() {
    const maxLoops = Math.max(1, Math.floor(MAX_WAV_SECONDS / L()));
    return clamp(Math.round(+$('wavLoops').value) || 1, 1, Math.min(30, maxLoops));
  }
  function wavInfo() {
    const n = wavLoops(), s = n * L();
    $('wavInfo').textContent = `= ${num(s, 1)} s · ${(s * E.RATE * 4 / 1e6).toFixed(1)} MB`;
  }
  $('wavLoops').addEventListener('input', wavInfo);
  $('saveWav').onclick = () => {
    if (!mono) { say('The sound is still being prepared. Try again in a moment.'); return; }
    const n = wavLoops(); $('wavLoops').value = n;
    const bytes = E.wavFile(mono, n);
    const name = `${safeName()}${n > 1 ? `_${n}x` : ''}.wav`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 20000);
    say(`Saved ${name}: ${num(n * L(), 1)} s, 16-bit 44.1 kHz stereo, ${(bytes.length / 1e6).toFixed(1)} MB. It loops seamlessly.`);
  };

  // ------------------------------------------------------------------ stream
  const STREAM_BASE = (document.querySelector('meta[name="sohum-stream-server"]')?.content || '').trim().replace(/\/$/, '');
  let streamOn = false, streamReachable = null, pushTimer = 0, pollTimer = 0;
  async function api(path, body) {
    const r = await fetch(STREAM_BASE + path, body === undefined ? { cache: 'no-store' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `The stream server answered ${r.status}`);
    return j;
  }
  function copyBtn(text) { return `<button class="btn tiny" type="button" data-copy="${esc(text)}">Copy</button>`; }
  function applyStream(s) {
    const sw = $('stream');
    streamOn = !!(s && s.on);
    sw.setAttribute('aria-checked', String(streamOn));
    sw.querySelector('.lbl').textContent = streamOn ? 'Stream on' : 'Stream off';
    const panel = $('streamPanel');
    if (!s) {
      $('streamNote').textContent = 'Stream server not reachable.';
      panel.hidden = true; return;
    }
    if (!streamOn) {
      $('streamNote').textContent = 'Streams this sound to every listener and SO HUM base that joins.';
      panel.hidden = true; return;
    }
    const n = s.listeners.length;
    $('streamNote').textContent = n ? `${n} connected` : 'Waiting for listeners';
    streamPos = { pos: s.loopPosS || 0, at: performance.now() };
    if (s.length && Math.abs(s.length - L()) > 1e-6) streamPos = null;
    const u = s.urls || {};
    panel.innerHTML = `
      <div><div class="k">Stream link for SO HUM bases</div><div class="v">${esc(u.board || '')} ${copyBtn(u.board || '')}</div></div>
      <div><div class="k">Bases on older firmware (IP and port)</div><div class="v">${esc(u.tcpHost || '')} : ${esc(u.tcpPort || '')}</div></div>
      <div><div class="k">Listen in a browser</div><div class="v"><a href="${esc(u.listen || '#')}" target="_blank" rel="noopener">${esc(u.listen || '')}</a></div></div>
      <div><div class="k">Connected now</div><div class="v">${n ? s.listeners.map((l) => `${esc(l.kind)} ${esc(l.addr)} · ${Math.round(l.seconds)} s`).join('<br>') : 'nobody yet'}</div></div>`;
    panel.hidden = false;
    tick();
  }
  $('streamPanel').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-copy]'); if (!b) return;
    try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); }
    catch (e) { say('Copy did not work here. Select the link and copy it by hand.'); }
  });
  async function pollStream() {
    clearTimeout(pollTimer);
    try { applyStream(await api('/api/stream/status')); streamReachable = true; }
    catch (e) { streamReachable = false; applyStream(null); }
    pollTimer = setTimeout(pollStream, streamReachable ? 2000 : 10000);
  }
  $('stream').onclick = async () => {
    const sw = $('stream'); sw.disabled = true;
    try {
      if (streamOn) {
        say('Stopping the stream: fading out and telling connected bases to stop…');
        await api('/api/stream/stop', {});
        say('Stream stopped. Connected bases were told to stop playing it.');
      } else {
        await api('/api/stream/start', { doc: plainDoc() });
        say('Streaming. Give a base the stream link (set it in the local device page), or open the browser link to listen.');
      }
    } catch (e) {
      say(streamReachable === false
        ? `The stream server is not reachable${STREAM_BASE ? ' at ' + STREAM_BASE : ''}. Start it with: node stream-server/server.js`
        : 'Stream: ' + e.message, true);
    }
    sw.disabled = false; pollStream();
  };
  function pushStream() {
    if (!streamOn) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => api('/api/stream/doc', { doc: plainDoc() }).catch((e) => say('Stream update failed: ' + e.message, true)), 300);
  }

  // ------------------------------------------------------------------ top-level settings
  function say(text, err) { const m = $('msg'); m.textContent = text; m.classList.toggle('err', !!err); }
  $('docName').addEventListener('input', (e) => { doc.name = e.target.value.slice(0, 40); save(); });
  $('loopLen').addEventListener('change', (e) => {
    const old = L(), v = clamp(+e.target.value || old, 1, 600);
    e.target.value = v; doc.length = v;
    for (const s of doc.strikes) s.t = Math.min(s.t, +(v - SNAP).toFixed(2));
    for (const t of doc.tones) {
      if (t.length >= old - 1e-6) { t.start = 0; t.length = v; }
      else { t.length = Math.min(t.length, v); t.start = Math.min(t.start, +(v - t.length).toFixed(2)); }
    }
    sortStrikes(); changed({ cards: true }); wavInfo();
  });
  let resetArmed = 0;
  $('reset').onclick = () => {
    // two clicks instead of a confirm() pop-up, which some browsers and app panes block
    const b = $('reset');
    if (!resetArmed) {
      b.textContent = 'Click again to replace your sound';
      resetArmed = setTimeout(() => { resetArmed = 0; b.textContent = 'Reset to the default sound'; }, 4000);
      return;
    }
    clearTimeout(resetArmed); resetArmed = 0; b.textContent = 'Reset to the default sound';
    doc = prepare(E.defaultDoc()); selStrike = doc.strikes[0]?.id || null; editTone = doc.tones[0]?.id || null;
    hidden.clear(); showOutput = true; init(); changed({ cards: true }); say('Back to the default sound.');
  };

  function init() {
    $('docName').value = doc.name;
    $('loopLen').value = L();
    layout(); renderStrikes(); renderTones(); drawLane(); drawPlot(); drawGuide(); wavInfo();
  }

  load();
  selStrike = doc.strikes[0]?.id || null;
  editTone = doc.tones[0]?.id || null;
  init();
  scheduleRender(0);
  pollStream();
})();
