#!/usr/bin/env node
/* SO HUM stream server.
 *
 * Serves the site locally (http://localhost:8790/dashboard) and streams the Sound Studio loop to everyone
 * who joins, all hearing the same audio at the same moment:
 *
 *   GET  /stream                SO HUM bases (stream link). Raw 16-bit 44.1 kHz stereo PCM after the HTTP
 *                               headers; the main speaker plays the right channel.
 *   TCP  :5052                  Bases on older firmware (IP and port instead of a link). Same raw PCM.
 *   GET  /stream.wav            Browsers: endless WAV, both channels.
 *   GET  /api/stream/status     on/off, listeners, the device link, loop position.
 *   POST /api/stream/start      { doc } start streaming this setup; without a doc, (re)start the last one
 *                               (kept in stream-server/.last-doc.json) or the default sound. Answers
 *                               with the status, whose "link" is what a device plays.
 *   POST /api/stream/doc        { doc }  swap in an edited setup (short crossfade, no gap)
 *   POST /api/stream/stop       fade out, send the base firmware's stop signal, close everyone.
 *
 * Vercel functions cannot hold an endless stream open, so on the published site this runs on an
 * always-on Node host, and the page's <meta name="sohum-stream-server"> points at it.
 *
 *   node stream-server/server.js [--port 8790] [--tcp 5052] [--bind 0.0.0.0] [--device-rate 44100|22050]
 *
 * Devices are fed by TCP back-pressure (each reads at its own speaker's pace), and devices whose
 * firmware sends "X-Audio-Accept: ... channels=2,1 ..." get mono: half the data at 44.1 kHz, a quarter
 * at 22.05 kHz. The ESP32's fixed 5.7 KB TCP window cannot carry 176 KB/s stereo over a slow round trip.
 */
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const E = require('../dashboard/engine.js');

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
const PORT = +arg('port', process.env.PORT || 8790);
const TCP_PORT = +arg('tcp', 5052);
const BIND = arg('bind', '0.0.0.0');
// sample rate for devices that take mono: 44100, or 22050 (a quarter of the stereo data; for a host
// far away on the internet). A link's own "?rate=" wins.
const DEVICE_RATE = +arg('device-rate', 44100) === 22050 ? 22050 : 44100;
const ROOT = path.resolve(__dirname, '..');

const RATE = E.RATE;
const LEAD_S = 0.5;             // each new browser first gets this much audio at once, to fill its buffers
const MAX_BACKLOG_S = 1;        // a browser this far behind is skipped: after a network gap it resumes at most 1 s late
// Devices are not paced by this PC's clock: each one reads at its own speaker's rate, and the server
// keeps its socket full (TCP back-pressure), like a file being played. A clock-paced stream drifts
// against the device's I2S clock: it either drains the device's buffer (dropouts on every Wi-Fi hiccup)
// or piles up and has to skip audio.
const DEVICE_QUEUE_BYTES = 32 * 1024;  // audio kept queued here per device, beyond what the OS socket holds
const DEVICE_CHUNK = 2048;              // frames per write to a device
const DEVICE_MAX_AHEAD_S = 4;           // never more than this ahead of real time (bounds a huge OS buffer)
const CROSSFADE = 2048;         // frames, when an edited setup replaces the playing one
const BASE_LATENCY_S = 0.45;    // audio a base holds in its socket and I2S buffers before the speaker
const STOP_SIGNAL = Buffer.from('__ESP32_WEB_STREAM_STOP_V1__');  // firmware AllVars.h WEB_STREAM_STOP_SIGNAL
const MAX_VOICES = 256;
const DOC_FILE = path.join(__dirname, '.last-doc.json');   // last sound, so a restart can stream it again
const log = (msg) => console.log(`${new Date().toTimeString().slice(0, 8)} ${msg}`);

// ------------------------------------------------------------------ stream state
const S = {
  on: false, doc: null, stats: null, mono: null, pos: 0,
  fade: null,                      // { mono, pos, n } while crossfading to a new setup
  history: [],                     // recent Float32 chunks, up to LEAD_S, for new listeners
  historyFrames: 0,
  listeners: new Set(),            // { kind, addr, since, bytes, channels, write, backlog, end, base }
  clockStart: 0, produced: 0, timer: null,
};

function cleanDoc(raw) {
  const d = E.migrate(raw);
  if (!d || typeof d !== 'object') throw new Error('Send the sound setup as { doc }.');
  const voices = (d.strikes || []).reduce((n, s) => n + ((s && s.partials) || []).length, 0) + (d.tones || []).length;
  if (voices > MAX_VOICES) throw new Error(`Too many frequencies (${voices}); the limit is ${MAX_VOICES}.`);
  return d;
}

function saveDoc(doc) {
  try { fs.writeFileSync(DOC_FILE, JSON.stringify(doc)); } catch (e) { log(`[stream] could not save the sound: ${e.message}`); }
}
function loadDoc() {
  try { return cleanDoc(JSON.parse(fs.readFileSync(DOC_FILE, 'utf8'))); } catch (e) { return null; }
}

// Every cursor into the loop: the shared clock (S, for browsers) and each device's own.
const cursors = () => [S, ...[...S.listeners].filter((l) => l.pull)];

function applyDoc(doc) {
  const r = E.render(doc), old = S.mono;
  S.doc = doc; S.stats = r.stats; S.mono = r.mono;
  for (const c of cursors()) {
    if (old && S.on) c.fade = { mono: old, pos: c.pos % old.length, n: 0 };
    c.pos = c.pos % S.mono.length;
  }
}

// n frames of the loop from cursor c (S or a device), crossfading from the previous setup after an edit
function produce(n, c = S) {
  const out = new Float32Array(n), m = S.mono, len = m.length;
  let pos = c.pos;
  for (let i = 0; i < n; i++) {
    let v = m[pos];
    if (c.fade) {
      const f = c.fade, x = f.n / CROSSFADE;
      v = f.mono[f.pos] * (1 - x) + v * x;
      f.pos = (f.pos + 1) % f.mono.length;
      if (++f.n >= CROSSFADE) c.fade = null;
    }
    out[i] = v;
    pos = (pos + 1) % len;
  }
  c.pos = pos;
  return out;
}

// Keep a device's socket full: write until its queue is long, then write again as soon as the socket
// drains (driven by the socket, like a blocking send loop; timers alone can be throttled by Windows for
// a background process and starve the device). The device's reading sets the pace.
function pump(l) {
  const now = Date.now();
  if (l.lastPump) l.maxGapMs = Math.max(l.maxGapMs || 0, now - l.lastPump);
  l.lastPump = now;
  const limit = ((now - l.since) / 1000 + DEVICE_MAX_AHEAD_S) * RATE * l.bpf;
  let full = false;
  while (S.on && S.listeners.has(l) && l.bytes < limit) {
    if (l.backlog() >= DEVICE_QUEUE_BYTES) { full = true; break; }
    const bytes = toBytes(produce(DEVICE_CHUNK, l), l.channels, l.format, l);
    l.write(bytes);
    l.bytes += bytes.length;
  }
  if (full && !l.waitingDrain) {
    l.waitingDrain = true;
    l.onDrain(() => { l.waitingDrain = false; pump(l); });
  }
  // every 10 s: the device's real playback rate and how far ahead of it the server is
  if (now - l.rateAt >= 10000) {
    const hz = ((l.bytes - l.backlog()) - l.rateBytes) / l.bpf / ((now - l.rateAt) / 1000);
    if (l.rateBytes) log(`[stream]   ${l.addr}: reads ${hz.toFixed(0)} frames/s, ${aheadS(l).toFixed(2)} s queued ahead, longest wait between writes ${l.maxGapMs} ms`);
    l.rateAt = now; l.rateBytes = l.bytes - l.backlog(); l.maxGapMs = 0;
  }
}
// seconds of audio sent to a device beyond what it has played (assuming it plays at RATE)
const aheadS = (l) => Math.max(0, l.bytes / l.bpf / RATE - (Date.now() - l.since) / 1000);

// Stream formats. Devices that send "X-Audio-Accept: ... channels=2,1 ..." get mono (half the data);
// the ESP32's fixed 5.7 KB TCP window cannot carry 176 KB/s stereo once the round trip passes ~32 ms.
// "?rate=22050" on the link halves it again (for hosts far away on the internet).
const FORMATS = {
  stereo: { bpf: 4, header: 'pcm_s16le; rate=44100; channels=2; main=right' },
  mono: { bpf: 2, header: 'pcm_s16le; rate=44100; channels=1' },
  mono22: { bpf: 1, header: 'pcm_s16le; rate=22050; channels=1' },   // bpf: bytes per 44.1 kHz frame
};

const s16 = (x) => Math.round(Math.max(-1, Math.min(32767 / 32768, x)) * 32767);

// 44.1 -> 22.05 kHz: 31-tap windowed-sinc low-pass at 10 kHz before dropping every other sample, so
// partials above 11 kHz are removed instead of folding back as false lower tones.
const DEC_TAPS = (() => {
  const N = 31, M = N - 1, fc = 10000 / RATE, h = new Float64Array(N);
  let sum = 0;
  for (let n = 0; n < N; n++) {
    const x = n - M / 2, sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / M) + 0.08 * Math.cos((4 * Math.PI * n) / M);   // Blackman
    sum += (h[n] = sinc * w);
  }
  return h.map((v) => v / sum);
})();
function decimate(samples, st) {   // st.hist: the previous DEC_TAPS-1 input samples of this listener
  const T = DEC_TAPS.length, hist = st.hist || (st.hist = new Float32Array(T - 1));
  const x = new Float32Array(hist.length + samples.length);
  x.set(hist); x.set(samples, hist.length);
  const out = new Float32Array(samples.length >> 1);
  for (let m = 0; m < out.length; m++) {
    const end = hist.length + 2 * m + 1;   // newest input sample used for this output (exclusive)
    let acc = 0;
    for (let k = 0; k < T; k++) acc += DEC_TAPS[k] * x[end - 1 - k];
    out[m] = acc;
  }
  st.hist = x.slice(x.length - (T - 1));
  return out;
}

function toBytes(samples, channels, format = 'stereo', st = null) {
  const n = samples.length;
  if (format === 'mono') {
    const buf = Buffer.allocUnsafe(n * 2);
    for (let i = 0; i < n; i++) buf.writeInt16LE(s16(samples[i]), i * 2);
    return buf;
  }
  if (format === 'mono22') {
    const d = decimate(samples, st || {});
    const buf = Buffer.allocUnsafe(d.length * 2);
    for (let i = 0; i < d.length; i++) buf.writeInt16LE(s16(d[i]), i * 2);
    return buf;
  }
  const buf = Buffer.allocUnsafe(n * 4);
  for (let i = 0; i < n; i++) {
    const v = s16(samples[i]);
    buf.writeInt16LE(channels === 'right' ? 0 : v, i * 4);
    buf.writeInt16LE(v, i * 4 + 2);
  }
  return buf;
}

function send(l, samples, cache) {
  if (l.backlog() > MAX_BACKLOG_S * RATE * 4) return;      // too far behind: skip, it will catch up
  const bytes = cache[l.channels] || (cache[l.channels] = toBytes(samples, l.channels));
  l.write(bytes);
  l.bytes += bytes.length;
}

function tick() {
  const due = Math.floor(((Date.now() - S.clockStart) / 1000) * RATE) - S.produced;
  if (due <= 0) return;
  const n = Math.min(due, RATE);                           // after a stall, never burst more than 1 s
  if (due > RATE) S.produced += due - RATE;
  const chunk = produce(n);
  S.produced += n;
  S.history.push(chunk); S.historyFrames += n;
  while (S.historyFrames - S.history[0].length >= LEAD_S * RATE) S.historyFrames -= S.history.shift().length;
  const cache = {};
  for (const l of S.listeners) if (l.pull) pump(l); else send(l, chunk, cache);
}

function start(doc) {
  applyDoc(doc);
  if (S.on) return;
  S.on = true; S.pos = 0; S.fade = null; S.history = []; S.historyFrames = 0;
  S.clockStart = Date.now(); S.produced = 0;
  S.timer = setInterval(tick, 10);
  log(`[stream] on: "${doc.name || 'untitled'}", ${S.stats.length} s loop, peak ${S.stats.peakDbfs} dBFS`);
}

function addListener(l) {
  l.since = Date.now(); l.bytes = 0;
  S.listeners.add(l);
  if (l.pull) {   // a device: its own cursor, starting where the shared clock is now
    l.pos = S.pos; l.fade = null; l.rateAt = Date.now(); l.rateBytes = 0;
    pump(l);
  } else {
    for (const c of S.history) send(l, c, {});
  }
  log(`[stream] + ${l.kind} ${l.addr}${l.format ? ', ' + l.format : ''} (${S.listeners.size} connected)`);
}
function dropListener(l, why) {
  if (!S.listeners.delete(l)) return;
  log(`[stream] - ${l.kind} ${l.addr} after ${((Date.now() - l.since) / 1000).toFixed(0)} s${why ? ' (' + why + ')' : ''}`);
}

// Fade out over 100 ms, then repeat the stop signal until each base hangs up (bases have Bluetooth
// off while streaming, so the stop has to travel inside the audio), at most 10 s.
async function stop() {
  if (!S.on) return { stopped: 0 };
  const fadeN = Math.round(RATE * 0.1);
  const fadeOut = (c) => { const t = produce(fadeN, c); for (let i = 0; i < fadeN; i++) t[i] *= 1 - i / fadeN; return t; };
  const tail = fadeOut(S);
  clearInterval(S.timer); S.timer = null; S.on = false;
  const all = [...S.listeners], cache = {};
  for (const l of all) {
    if (!l.pull) { send(l, tail, cache); continue; }
    const bytes = toBytes(fadeOut(l), l.channels, l.format, l);   // each device fades from where it is
    l.write(bytes); l.bytes += bytes.length;
  }
  const block = Buffer.concat(Array(Math.floor(4096 / STOP_SIGNAL.length)).fill(STOP_SIGNAL));
  const deadline = Date.now() + 10000;
  await Promise.all(all.map(async (l) => {
    if (!l.base) { l.end(); dropListener(l, 'stream off'); return; }
    while (S.listeners.has(l) && Date.now() < deadline) {
      if (l.backlog() < 64 * 1024) l.write(block);
      await new Promise((r) => setTimeout(r, 20));
    }
    if (S.listeners.has(l)) { l.end(); dropListener(l, 'did not stop within 10 s'); }
  }));
  log('[stream] off');
  return { stopped: all.length };
}

// ------------------------------------------------------------------ addresses
function lanIp() {
  const all = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal);
  const pref = all.find((a) => /^192\.168\./.test(a.address)) || all.find((a) => /^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) || all[0];
  return pref ? pref.address : '127.0.0.1';
}
function status(req) {
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  const ip = host && host !== 'localhost' && host !== '127.0.0.1' ? host : lanIp();
  // what is heard now: from the first device if one is playing (it has its own cursor), else the shared clock
  const dev = [...S.listeners].find((l) => l.pull);
  const raw = !S.on ? null : dev ? dev.pos / RATE - aheadS(dev) - BASE_LATENCY_S : S.pos / RATE - LEAD_S - BASE_LATENCY_S;
  const heard = S.on ? (raw % S.stats.length + S.stats.length) % S.stats.length : null;
  return {
    on: S.on, length: S.stats ? S.stats.length : null, loopPosS: heard, name: S.doc ? S.doc.name : null,
    stats: S.stats ? { peakDbfs: S.stats.peakDbfs, gainDb: S.stats.gainDb, voltsAtVol100: S.stats.voltsAtVol100 } : null,
    listeners: [...S.listeners].map((l) => ({ kind: l.kind, addr: l.addr, seconds: (Date.now() - l.since) / 1000, format: l.format || 'stereo' })),
    link: `http://${ip}:${PORT}/stream`,
    urls: { board: `http://${ip}:${PORT}/stream`, listen: `http://${ip}:${PORT}/stream.wav`, tcpHost: ip, tcpPort: TCP_PORT },
  };
}

// ------------------------------------------------------------------ HTTP
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.ico': 'image/x-icon', '.wav': 'audio/wav' };
const REWRITES = { '/dashboard': '/dashboard/index.html', '/studio': '/studio.html', '/founding': '/founding.html' };  // as vercel.json

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', (c) => { size += c.length; if (size > 2e6) { reject(new Error('Setup too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString() || '{}')); } catch (e) { reject(new Error('Body is not JSON')); } });
    req.on('error', reject);
  });
}
function serveFile(req, res, urlPath) {
  let p = REWRITES[urlPath] || urlPath;
  if (p.endsWith('/')) p += 'index.html';
  const file = path.resolve(ROOT, '.' + decodeURIComponent(p));
  if (!file.startsWith(ROOT + path.sep) || file.includes(`${path.sep}.git`)) return json(res, 404, { error: 'Not found' });
  fs.stat(file, (err, st) => {
    if (err) return json(res, 404, { error: 'Not found' });
    if (st.isDirectory()) return serveFile(req, res, p + '/');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

function streamTo(req, res, kind, url) {
  if (!S.on) return json(res, 503, { error: 'The stream is off. Turn it on in Sound Studio.' });
  const wav = kind === 'browser';
  // a device that can take mono gets mono (22.05 kHz if the link asks for it); older firmware: stereo
  const accept = String(req.headers['x-audio-accept'] || '');
  const format = wav || !/channels=[\d,]*1/.test(accept) ? 'stereo'
    : (url.searchParams.get('rate') || String(DEVICE_RATE)) === '22050' && /22050/.test(accept) ? 'mono22' : 'mono';
  res.writeHead(200, {
    'Content-Type': wav ? 'audio/wav' : 'application/octet-stream',
    'Cache-Control': 'no-store', 'Connection': 'close',
    'X-Audio-Format': FORMATS[format].header,
  });
  if (wav) res.write(Buffer.from(E.wavHeader(0xfffffff0 - 36)));
  req.socket.setNoDelay(true);
  const l = {
    kind: wav ? 'browser' : 'device (link)', addr: req.socket.remoteAddress.replace(/^::ffff:/, ''),
    channels: wav ? 'same' : 'right', base: !wav, pull: !wav, format, bpf: FORMATS[format].bpf,
    write: (b) => res.write(b), backlog: () => res.writableLength, end: () => res.end(),
    onDrain: (fn) => res.once('drain', fn),
  };
  addListener(l);
  res.on('close', () => dropListener(l, 'closed'));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }); return res.end(); }
  try {
    if (req.method === 'GET' && url.pathname === '/api/stream/status') return json(res, 200, status(req));
    if (req.method === 'GET' && url.pathname === '/stream') return streamTo(req, res, 'base', url);
    if (req.method === 'GET' && url.pathname === '/stream.wav') return streamTo(req, res, 'browser', url);
    if (req.method === 'POST' && url.pathname === '/api/stream/start') {
      const { doc } = await readBody(req);
      if (doc) { const d = cleanDoc(doc); start(d); saveDoc(d); }
      else if (!S.on) start(S.doc || loadDoc() || E.defaultDoc());   // command form: start whatever is ready
      return json(res, 200, status(req));
    }
    if (req.method === 'POST' && url.pathname === '/api/stream/doc') {
      const { doc } = await readBody(req);
      const d = cleanDoc(doc);
      if (S.on) applyDoc(d); else S.doc = d;
      saveDoc(d);
      return json(res, 200, status(req));
    }
    if (req.method === 'POST' && url.pathname === '/api/stream/stop') { const r = await stop(); return json(res, 200, { ...status(req), ...r }); }
    if (req.method === 'GET' || req.method === 'HEAD') return serveFile(req, res, url.pathname);
    json(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

// Older base firmware: connects to IP:port and reads raw PCM.
const tcp = net.createServer((sock) => {
  const addr = `${sock.remoteAddress.replace(/^::ffff:/, '')}`;
  if (!S.on) { log(`[stream] ${addr} connected but the stream is off`); sock.end(); return; }
  sock.setNoDelay(true);
  const l = { kind: 'device (IP:port)', addr, channels: 'right', base: true, pull: true, format: 'stereo', bpf: 4,
    write: (b) => sock.write(b), backlog: () => sock.writableLength, end: () => sock.end(),
    onDrain: (fn) => sock.once('drain', fn) };
  addListener(l);
  sock.on('data', () => {});
  sock.on('close', () => dropListener(l, 'closed'));
  sock.on('error', () => dropListener(l, 'error'));
});

S.doc = loadDoc();
server.listen(PORT, BIND, () => {
  const ip = lanIp();
  console.log(`SO HUM stream server`);
  console.log(`  Sound Studio   http://localhost:${PORT}/dashboard`);
  console.log(`  Base link      http://${ip}:${PORT}/stream   (older firmware: ${ip} port ${TCP_PORT})`);
});
tcp.listen(TCP_PORT, BIND);
process.on('SIGINT', async () => { await stop(); process.exit(0); });
