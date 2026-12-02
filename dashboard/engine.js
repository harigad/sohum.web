/* SO HUM Sound Studio engine: turns a sound setup into one seamless loop of 16-bit audio.
 *
 * Shared by the browser page (as a Web Worker), and by the stream server (Node require).
 *
 * A setup ("doc", version 2):
 *   length   loop length in seconds
 *   strikes  [{ t, partials: [{ hz, level, decay, on, color, phase }] }]
 *            each strike rings its own partials: level % of full at the strike, then e^(-dt/decay)
 *   tones    [{ hz, level?, on, color, phase, start, length, nodes: [[t s, level %], ...] }]
 *            continuous tones; the dots form a smooth curve. A tone as long as the loop is cyclic,
 *            a shorter one plays from start to start + length with short fades at both ends.
 *
 * Levels are % of FULL (amplitude 0.20, -14 dBFS); dots may reach 200 %. The finished loop is
 * turned down as a whole whenever its peak would pass the D2 amplifier limit (-13.5 dBFS).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SohumEngine = api;
  // inside a Web Worker: answer render requests
  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    root.onmessage = (e) => {
      const { id, doc } = e.data;
      try {
        const r = api.render(doc);
        root.postMessage({ id, mono: r.mono, stats: r.stats }, [r.mono.buffer]);
      } catch (err) {
        root.postMessage({ id, error: String(err && err.message || err) });
      }
    };
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const RATE = 44100;
  const CONTROL_RATE = 2000;           // envelopes are computed at 2 kHz, then interpolated
  const FULL = 0.20;                   // amplitude at 100 %
  const PEAK_LIMIT_DBFS = -13.5;       // PCM5102A 2.97 Vpk x TPA3110 20 dB; PLIMIT min 6.75 V = -12.9 dBFS
  const LIMIT = Math.pow(10, PEAK_LIMIT_DBFS / 20);
  const VOLTS_FULL_SCALE = 29.7;
  const MAX_LEVEL = 200;
  const ATTACK_S = 0.004;
  const TONE_EDGE_FADE_S = 0.02;

  const PARTIAL_COLORS = ['#e0713a', '#2fb586', '#8f7ff0', '#e07aa8', '#d9b04a', '#4fb3d9', '#c46a5a', '#7fbf4d'];
  const TONE_COLORS = ['#4d94e8', '#c9a26b', '#6cc7b8', '#b48ee6'];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const mod = (a, n) => ((a % n) + n) % n;
  const lockHz = (hz, L) => Math.max(1, Math.round(hz * L)) / L;   // whole cycles per loop: no seam

  // ------------------------------------------------------------------ default setup
  // The soft "dong" bell measured from the bowl recording, struck once, plus the swelling tone.
  function defaultDoc() {
    return {
      version: 2,
      name: 'Soft bell + swell',
      length: 12,
      strikes: [{
        t: 0.1,
        partials: [
          { hz: 485.37, level: 100, decay: 1.52, on: true, color: PARTIAL_COLORS[0], phase: 0 },
          { hz: 1251.35, level: 67, decay: 0.385, on: true, color: PARTIAL_COLORS[1], phase: 4.942 },
          { hz: 2312, level: 30, decay: 0.128, on: true, color: PARTIAL_COLORS[2], phase: 0.344 },
          { hz: 3663, level: 18, decay: 0.029, on: true, color: PARTIAL_COLORS[3], phase: 1.419 },
        ],
      }],
      tones: [{
        hz: 486, on: true, color: TONE_COLORS[0], phase: 0, start: 0, length: 12,
        nodes: [[0.8, 0], [2.4, 150], [3.6, 55], [5.3, 149], [7.4, 39], [9.15, 150]],
      }],
    };
  }

  // Older Sohum Studio setups (bells + partials of kind bell/tone) become version 2.
  function migrate(doc) {
    if (!doc || doc.version === 2) return doc;
    const L = +doc.loop || 30;
    const bells = (doc.partials || []).filter((p) => p.kind !== 'tone');
    const tones = (doc.partials || []).filter((p) => p.kind === 'tone');
    return {
      version: 2, name: doc.name || 'Imported', length: L,
      strikes: (doc.bells || []).map((t) => ({
        t, partials: bells.map((p, i) => ({ hz: p.hz, level: p.bell, decay: p.tau, on: p.on !== false,
          color: PARTIAL_COLORS[i % PARTIAL_COLORS.length], phase: p.phase || 0 })),
      })),
      tones: tones.map((p, i) => ({ hz: p.hz, on: p.on !== false, color: TONE_COLORS[i % TONE_COLORS.length],
        phase: p.phase || 0, start: 0, length: L, nodes: p.nodes })),
    };
  }

  // ------------------------------------------------------------------ curves
  // Smooth (raised-cosine) curve through [t, level] dots. Cyclic over the loop when `cyclic`.
  function curveFn(nodes, L, cyclic) {
    const pts = (nodes && nodes.length ? nodes : [[0, 0]])
      .map((n) => [cyclic ? mod(+n[0], L) : +n[0], +n[1]])
      .sort((a, b) => a[0] - b[0]);
    if (pts.length === 1) return () => pts[0][1];
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    if (cyclic) {
      xs.unshift(pts[pts.length - 1][0] - L); ys.unshift(pts[pts.length - 1][1]);
      xs.push(pts[0][0] + L); ys.push(pts[0][1]);
    }
    const last = xs.length - 1;
    return (t) => {
      if (!cyclic) {
        if (t <= xs[0]) return ys[0];
        if (t >= xs[last]) return ys[last];
      }
      let lo = 0, hi = last;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= t) lo = m; else hi = m; }
      const u = (t - xs[lo]) / Math.max(xs[hi] - xs[lo], 1e-6);
      return ys[lo] + (ys[hi] - ys[lo]) * (0.5 - 0.5 * Math.cos(Math.PI * u));
    };
  }

  const isFullLoop = (tone, L) => (+tone.length || L) >= L - 1e-6;

  // Level of a tone in % at time t (0 outside its span; short fades at a partial span's ends).
  function toneLevelFn(tone, L) {
    if (isFullLoop(tone, L)) {
      const c = curveFn(tone.nodes, L, true);
      return (t) => clamp(c(mod(t, L)), 0, MAX_LEVEL);
    }
    const start = clamp(+tone.start || 0, 0, L), end = clamp(start + (+tone.length || 0), start, L);
    const c = curveFn(tone.nodes, L, false);
    return (t) => {
      t = mod(t, L);
      if (t < start || t > end) return 0;
      const edge = Math.min(1, (t - start) / TONE_EDGE_FADE_S, (end - t) / TONE_EDGE_FADE_S);
      return clamp(c(t), 0, MAX_LEVEL) * (0.5 - 0.5 * Math.cos(Math.PI * clamp(edge, 0, 1)));
    };
  }

  // Level of one strike partial in % at time t (rings from the strike, wraps around the loop).
  function partialLevelFn(partial, strikeT, L) {
    const level = clamp(+partial.level || 0, 0, MAX_LEVEL), tau = Math.max(+partial.decay || 0.005, 0.005);
    return (t) => {
      const dt = mod(t - strikeT, L);
      const ramp = dt < ATTACK_S ? 0.5 - 0.5 * Math.cos(Math.PI * dt / ATTACK_S) : 1;
      return level * Math.exp(-dt / tau) * ramp;
    };
  }

  // Every sounding voice: { hz, phase, levelFn }.
  function voices(doc) {
    const L = +doc.length || 12, out = [];
    for (const s of doc.strikes || []) {
      for (const p of s.partials || []) {
        if (p.on === false || !(+p.level > 0)) continue;
        out.push({ hz: +p.hz, phase: +p.phase || 0, levelFn: partialLevelFn(p, +s.t || 0, L) });
      }
    }
    for (const tone of doc.tones || []) {
      if (tone.on === false) continue;
      out.push({ hz: +tone.hz, phase: +tone.phase || 0, levelFn: toneLevelFn(tone, L) });
    }
    return out;
  }

  // ------------------------------------------------------------------ render
  function render(doc, rate = RATE) {
    const L = clamp(+doc.length || 12, 1, 600);
    const N = Math.round(rate * L), M = Math.round(CONTROL_RATE * L);
    const y = new Float32Array(N);
    const amp = new Float32Array(M + 2);
    const k = CONTROL_RATE / rate;

    for (const v of voices(doc)) {
      if (!(v.hz > 0) || v.hz >= rate / 2) continue;
      for (let i = 0; i <= M; i++) amp[i] = v.levelFn(i / CONTROL_RATE) / 100 * FULL;
      amp[M] = amp[0]; amp[M + 1] = amp[0];
      // sine by a rotating phasor (exact to float precision over a loop, far faster than sin())
      const w = 2 * Math.PI * lockHz(v.hz, L) / rate, cw = Math.cos(w), sw = Math.sin(w);
      let c = Math.cos(v.phase), s = Math.sin(v.phase);
      for (let n = 0; n < N; n++) {
        const x = n * k, i = x | 0;
        y[n] += (amp[i] + (amp[i + 1] - amp[i]) * (x - i)) * s;
        const c2 = c * cw - s * sw; s = s * cw + c * sw; c = c2;
        if ((n & 4095) === 4095) { const r = 1 / Math.sqrt(c * c + s * s); c *= r; s *= r; }
      }
    }

    let peak = 0;
    for (let n = 0; n < N; n++) { const a = Math.abs(y[n]); if (a > peak) peak = a; }
    const gain = peak > 0 ? Math.min(1, LIMIT / peak) : 1;
    const step = Math.round(rate * 0.02), out = new Array(Math.ceil(N / step));
    for (let b = 0, s = 0; s < N; b++, s += step) {
      let m = 0;
      const e = Math.min(N, s + step);
      for (let n = s; n < e; n++) { y[n] *= gain; const a = Math.abs(y[n]); if (a > m) m = a; }
      out[b] = Math.round(m / LIMIT * 1000) / 10;
    }
    return {
      mono: y,
      stats: {
        length: L, rate,
        outPct: out, outStepS: step / rate,            // output peak per 20 ms, % of the amp limit
        peakDbfs: +(20 * Math.log10(peak * gain + 1e-12)).toFixed(1),
        peakBeforeDbfs: +(20 * Math.log10(peak + 1e-12)).toFixed(1),
        gainDb: +(20 * Math.log10(gain)).toFixed(1),
        limited: gain < 0.999,
        voltsAtVol100: +(VOLTS_FULL_SCALE * peak * gain).toFixed(2),
      },
    };
  }

  // ------------------------------------------------------------------ PCM / WAV
  // channels: 'same' (both carry the sound, for files) or 'right' (main speaker only, the board's stream).
  function toPcm16(mono, channels = 'same', loops = 1) {
    const N = mono.length, out = new Int16Array(N * 2 * loops);
    for (let l = 0, o = 0; l < loops; l++) {
      for (let n = 0; n < N; n++, o += 2) {
        const v = Math.round(clamp(mono[n], -1, 32767 / 32768) * 32767);
        out[o] = channels === 'right' ? 0 : v;
        out[o + 1] = v;
      }
    }
    return out;
  }

  function wavHeader(dataBytes, rate = RATE, channels = 2) {
    const h = new DataView(new ArrayBuffer(44));
    const str = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); h.setUint32(4, Math.min(0xffffffff, 36 + dataBytes), true); str(8, 'WAVE');
    str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, channels, true);
    h.setUint32(24, rate, true); h.setUint32(28, rate * channels * 2, true); h.setUint16(32, channels * 2, true);
    h.setUint16(34, 16, true); str(36, 'data'); h.setUint32(40, Math.min(0xffffffff, dataBytes), true);
    return new Uint8Array(h.buffer);
  }

  function wavFile(mono, loops = 1, rate = RATE) {
    const pcm = toPcm16(mono, 'same', loops);
    const head = wavHeader(pcm.byteLength, rate, 2);
    const out = new Uint8Array(44 + pcm.byteLength);
    out.set(head, 0);
    out.set(new Uint8Array(pcm.buffer), 44);
    return out;
  }

  return {
    RATE, FULL, PEAK_LIMIT_DBFS, LIMIT, MAX_LEVEL, PARTIAL_COLORS, TONE_COLORS,
    defaultDoc, migrate, curveFn, toneLevelFn, partialLevelFn, isFullLoop, lockHz,
    render, toPcm16, wavHeader, wavFile,
  };
});
