// Neural Play One web server: pairing API, PSN login, and a WebSocket relay to rpnr-core.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const CORE = process.env.RPNR_CORE || '/opt/rpnr/bin/rpnr-core';
const DATA = process.env.DATA_DIR || '/data';
const CONFIG = path.join(DATA, 'config.json');
const TEST_VIDEO = process.env.TEST_VIDEO || '';
const PUBLIC = path.join(here, 'public');

// PSN OAuth of the official Remote Play app (as chiaki-ng uses it).
const PSN = {
  clientId: 'ba495a24-818c-472b-b12d-ff231c1b5745',
  clientSecret: 'mvaiZkRsAsI1IBkY',
  redirect: 'https://remoteplay.dl.playstation.net/remoteplay/redirect',
  scope: 'psn:clientapp referenceDataService:countryConfig.read pushNotification:webSocket.desktop.connect sessionManager:remotePlaySession.system.update',
  token: 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/token',
};
const loginUrl = () =>
  'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/authorize?service_entity=urn:service-entity:psn&response_type=code' +
  `&client_id=${PSN.clientId}&redirect_uri=${encodeURIComponent(PSN.redirect)}&scope=${encodeURIComponent(PSN.scope)}` +
  '&request_locale=en_US&ui=pr&service_logo=ps&layout_type=popup&smcid=remoteplay&prompt=always&PlatformPrivacyWs1=minimal&';

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; }
}
function saveConfig(c) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(CONFIG + '.tmp', JSON.stringify(c, null, 2));
  fs.renameSync(CONFIG + '.tmp', CONFIG);
}
let config = loadConfig();
// Settings shared by every viewer. The stream ones default to the chart's values; ps5* apply when a session starts.
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
// skin: how far DLSS may reshape skin and faces (0 keeps them as the game drew them, 1 as free as the rest).
// ps5Codec is what the console is asked for, outCodec what the One encodes for the browser.
const SETTING_DEFAULTS = {
  nr: true, intensity: 1, style: 1, skin: 0,
  streamMbps: num(process.env.STREAM_MBPS, 10), adaptive: true,
  ps5Mbps: Math.round(num(process.env.PS5_BITRATE, 15000) / 1000), ps5Res: 1080, ps5Fps: num(process.env.PS5_FPS, 60),
  ps5Codec: 'h264', outCodec: 'h264',
};
config.settings = { ...SETTING_DEFAULTS, ...(config.settings || {}) };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function applySettingsPatch(m) {
  const s = config.settings;
  if (typeof m.nr === 'boolean') s.nr = m.nr;
  if (Number.isFinite(m.intensity)) s.intensity = clamp(m.intensity, 0.5, 3);
  if ([0, 1, 2].includes(m.style)) s.style = m.style;
  if (Number.isFinite(m.skin)) s.skin = clamp(m.skin, 0, 1);
  if (['h264', 'hevc'].includes(m.ps5Codec)) s.ps5Codec = m.ps5Codec;
  if (['h264', 'av1'].includes(m.outCodec)) s.outCodec = m.outCodec;
  if (Number.isFinite(m.streamMbps)) s.streamMbps = clamp(Math.round(m.streamMbps), 3, 30);
  if (typeof m.adaptive === 'boolean') s.adaptive = m.adaptive;
  if (Number.isFinite(m.ps5Mbps)) s.ps5Mbps = clamp(Math.round(m.ps5Mbps), 4, 30);
  if ([540, 720, 1080].includes(m.ps5Res)) s.ps5Res = m.ps5Res;
  if ([30, 60].includes(m.ps5Fps)) s.ps5Fps = m.ps5Fps;
  saveConfig(config);
  return s;
}

const runCore = (args, timeout = 40000) =>
  new Promise((resolve) => {
    execFile(CORE, args, { timeout }, (err, stdout, stderr) => {
      const line = stdout.trim().split('\n').pop() || '';
      let json = {};
      try { json = JSON.parse(line); } catch { json = { error: (stderr || String(err || 'no output')).trim().slice(-300) }; }
      resolve(json);
    });
  });

const validIp = (s) => typeof s === 'string' && /^(\d{1,3}\.){3}\d{1,3}$/.test(s);

async function readBody(req) {
  let s = '';
  for await (const chunk of req) { s += chunk; if (s.length > 1e5) break; }
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}
function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
// Where the browser reaches us from: the Olares relay (internet) or the home network.
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|::1$|fc|fd|fe80)/i.test(ip || '');
function network(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  const clientIp = (req.headers['x-real-ip'] || fwd[0] || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
  const localHost = host.endsWith('.olares.com') ? host.replace(/\.olares\.com$/, '.olares.local') : '';
  return { clientIp, clientPrivate: isPrivate(clientIp), host, localUrl: localHost ? `https://${localHost}/` : '',
    hostsLine: host && process.env.HOST_IP ? `${process.env.HOST_IP} ${host}` : '', hostIp: process.env.HOST_IP || '' };
}

function publicState() {
  return {
    host: config.host || '',
    nickname: config.nickname || '',
    hasAccount: !!config.accountId,
    paired: !!(config.registKey && config.rpKey),
    settings: config.settings,
    testVideo: !!TEST_VIDEO,
    streaming: !!session,
    sessionPs5: session?.ps5 || null,  // what the running session asked the console for
    video: session?.video || null,     // the codec the running session really encodes
    rtc: !!(process.env.RTC_PUBLIC_IP && process.env.RTC_PUBLIC_PORT && process.env.RTC_PORT),
  };
}

async function api(req, res, url) {
  const body = req.method === 'POST' ? await readBody(req) : {};
  switch (url.pathname) {
    case '/api/state':
      return send(res, 200, { ...publicState(), net: network(req) });
    case '/api/ping':
      return send(res, 200, { t: Date.now() });
    case '/api/psn/login-url':
      return send(res, 200, { url: loginUrl() });
    case '/api/psn/code': {
      // The user pastes the redirect URL (or just the code) they land on after signing in.
      let code = String(body.code || '').trim();
      const m = code.match(/[?&]code=([^&\s]+)/);
      if (m) code = decodeURIComponent(m[1]);
      if (!code) return send(res, 400, { error: 'missing code' });
      const basic = 'Basic ' + Buffer.from(`${PSN.clientId}:${PSN.clientSecret}`).toString('base64');
      const tok = await fetch(PSN.token, {
        method: 'POST',
        headers: { authorization: basic, 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=authorization_code&code=${encodeURIComponent(code)}&scope=${encodeURIComponent(PSN.scope)}&redirect_uri=${encodeURIComponent(PSN.redirect)}&`,
      }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
      if (!tok.access_token) return send(res, 400, { error: tok.error_description || tok.error || 'PSN refused the code' });
      const info = await fetch(`${PSN.token}/${tok.access_token}`, { headers: { authorization: basic } })
        .then((r) => r.json()).catch((e) => ({ error: String(e) }));
      if (!info.user_id) return send(res, 400, { error: 'no PSN user id' });
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64LE(BigInt(info.user_id));
      config.accountId = buf.toString('base64');
      saveConfig(config);
      return send(res, 200, { ok: true });
    }
    case '/api/account': {
      // Manual entry: the base64 account id that chiaki-ng or other tools show.
      const id = String(body.accountId || '').trim();
      if (Buffer.from(id, 'base64').length !== 8) return send(res, 400, { error: 'expected a base64 id of 8 bytes' });
      config.accountId = id;
      saveConfig(config);
      return send(res, 200, { ok: true });
    }
    case '/api/probe': {
      const host = body.host || config.host;
      if (!validIp(host)) return send(res, 400, { error: 'enter the PS5 IP address' });
      const r = await runCore(['probe', host], 8000);
      if (r.state && r.state !== 'unreachable') { config.host = host; saveConfig(config); }
      return send(res, 200, r);
    }
    case '/api/register': {
      const host = body.host || config.host;
      const pin = String(body.pin || '').replace(/\D/g, '');
      if (!validIp(host)) return send(res, 400, { error: 'enter the PS5 IP address' });
      if (!config.accountId) return send(res, 400, { error: 'sign in to PSN first' });
      if (pin.length !== 8) return send(res, 400, { error: 'the PIN has 8 digits' });
      const r = await runCore(['regist', host, config.accountId, pin], 40000);
      if (r.regist_key) {
        Object.assign(config, { host, registKey: r.regist_key, rpKey: r.rp_key, nickname: r.nickname, mac: r.mac });
        saveConfig(config);
      }
      return send(res, r.regist_key ? 200 : 400, r.regist_key ? { ok: true, nickname: r.nickname } : r);
    }
    case '/api/wake': {
      if (!config.registKey) return send(res, 400, { error: 'pair the PS5 first' });
      const r = await new Promise((ok) => execFile(CORE, ['wake', config.host, config.registKey], (e) => ok(!e)));
      return send(res, 200, { ok: r });
    }
    case '/api/rest': {  // rest mode goes through a Remote Play session: open one if needed, then ask the PS5 to sleep
      if (!config.registKey) return send(res, 400, { error: 'pair the PS5 first' });
      if (session && session.source !== 'file') { stopping = true; toCore(6, Buffer.alloc(0)); }
      else if (!session) startSession('ps5', { rest: true });
      return send(res, 200, { ok: true });
    }
    case '/api/settings': {  // the panel before a session, when there is no socket yet
      const s = applySettingsPatch(body);  // the body was read above; reading the request again gave {} and nothing was saved
      toCore(2, Buffer.from(JSON.stringify(s)));
      broadcast(frame(4, Buffer.from(JSON.stringify({ settings: s }))));
      return send(res, 200, { ok: true, settings: s });
    }
    case '/api/forget': {
      config = { settings: config.settings };
      saveConfig(config);
      return send(res, 200, { ok: true });
    }
  }
  send(res, 404, { error: 'not found' });
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    try { return await api(req, res, url); } catch (e) { return send(res, 500, { error: String(e) }); }
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
});

// ---------- streaming session: one rpnr-core shared by all viewers ----------
let session = null; // { proc, audioHeader, lastKey: [frames since keyframe] }
const viewers = new Set();

function frame(type, payload) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}
// Latency guard: a viewer whose socket backs up skips video until the next keyframe instead of
// queueing seconds of stream (which shows up as input lag).
// ~0.5 s at 15 Mb/s: one keyframe (150-300 KB) must not trip it, or skips and IDRs feed each other.
const VIDEO_BACKLOG = 1024 * 1024;
let lastIdr = 0;
function requestIdr() {
  const now = Date.now();
  if (now - lastIdr > 1000) { lastIdr = now; toCore(3, Buffer.alloc(0)); }
}
// WebRTC: a viewer whose peer connection plays gets video and audio over RTP from the core, so the
// WebSocket only carries status for it; it falls back to the WebSocket stream if the connection drops.
let nextViewerId = 0;
function routeRtc(msg) {
  let r;
  try { r = JSON.parse(msg.subarray(5).toString()).rtc; } catch { return; }
  if (r.state) console.log('[rtc]', r.id, r.state);
  for (const ws of viewers) if (ws.id === r.id && ws.readyState === 1) ws.send(msg);
}
function broadcast(buf) {
  const isVideo = buf[0] === 1, key = isVideo && buf[5] === 1;
  for (const ws of viewers) {
    if (ws.readyState !== 1) continue;
    if (ws.rtc && (buf[0] === 1 || buf[0] === 3)) continue;
    if (!isVideo) { if (ws.bufferedAmount < 2e6) ws.send(buf); continue; }
    if (ws.needKey && !key) { ws.dropped++; continue; }
    if (ws.bufferedAmount > VIDEO_BACKLOG) { ws.needKey = true; ws.dropped++; requestIdr(); continue; }
    ws.needKey = false;
    ws.sent++;
    ws.send(buf);
  }
}
function toCore(type, payload) {
  const p = session?.proc;
  if (p && p.exitCode === null && p.stdin.writable && !p.stdin.destroyed) p.stdin.write(frame(type, payload));
}

// The core crashing, or the PS5 still holding the previous session for a few seconds ("Remote Play
// on Console is already in use"), restarts the session on its own while someone is watching.
const RETRY_MAX = 15;
let retries = 0, retryTimer = null, stopping = false;
// <data>/rtc-log holding "info", "debug" or "verbose" sets the WebRTC log level of the next session, for
// troubleshooting without a new release.
function rtcLogLevel() {
  try { const v = fs.readFileSync(path.join(DATA, 'rtc-log'), 'utf8').trim(); return v ? { RTC_LOG: v } : {}; } catch { return {}; }
}
function startSession(source, opts = {}) {
  if (session) return;
  clearTimeout(retryTimer);
  stopping = !!opts.rest;
  let args;
  if (source === 'file' && TEST_VIDEO) args = ['file', TEST_VIDEO];
  else if (config.registKey) args = ['stream', config.host, config.registKey, config.rpKey, config.accountId];
  else return broadcast(frame(4, Buffer.from(JSON.stringify({ error: 'pair the PS5 first' }))));
  const s = config.settings;
  const proc = spawn(CORE, args, {
    env: {
      ...process.env, NR_ENABLED: s.nr && !opts.rest ? '1' : '0', NR_INTENSITY: String(s.intensity), NR_STYLE: String(s.style),
      NR_SKIN: String(s.skin),
      STREAM_MBPS: String(s.streamMbps), RATE_ADAPTIVE: s.adaptive ? '1' : '0',
      PS5_BITRATE: String(s.ps5Mbps * 1000), PS5_RES: String(s.ps5Res), PS5_FPS: String(s.ps5Fps),
      PS5_CODEC: s.ps5Codec, OUT_CODEC: s.outCodec,
      ...rtcLogLevel(),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  session = { proc, audioHeader: null, source, video: null,
    ps5: { mbps: s.ps5Mbps, res: s.ps5Res, fps: s.ps5Fps, codec: s.ps5Codec, out: s.outCodec } };
  let pending = Buffer.alloc(0);
  proc.stdout.on('data', (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 5) {
      const len = pending.readUInt32LE(1);
      if (pending.length < 5 + len) break;
      const msg = pending.subarray(0, 5 + len);
      pending = pending.subarray(5 + len);
      if (msg[0] === 2) session && (session.audioHeader = Buffer.from(msg));
      if (msg[0] === 4 && msg[5] === 0x7b && msg.subarray(5, 12).toString() === '{"rtc":') {
        routeRtc(msg);  // WebRTC signaling belongs to one viewer
        continue;
      }
      if (msg[0] === 4) {
        const text = msg.subarray(5).toString();
        console.log('[core]', text);
        if (session && text.includes('"session":"quit"')) session.quitReason = text;
        if (session && text.startsWith('{"video":')) { try { session.video = JSON.parse(text).video; } catch {} }
        if (text.includes('"session":"connected"')) {
          retries = 0;
          if (opts.rest) {
            setTimeout(() => toCore(6, Buffer.alloc(0)), 1000);
            setTimeout(() => toCore(5, Buffer.alloc(0)), 8000);
          }
        }
      }
      broadcast(Buffer.from(msg));
    }
  });
  proc.stdin.on('error', () => {}); // the core may exit while input is in flight
  proc.stderr.on('data', (d) => process.stderr.write(d));
  proc.on('exit', (code) => {
    console.log('[core] exited', code);
    for (const ws of viewers) ws.rtc = false;  // the peers lived in that core
    const quit = session?.proc === proc ? session.quitReason || '' : '';
    if (session?.proc === proc) session = null;
    const retry = !stopping && viewers.size && retries < RETRY_MAX && source !== 'file'
      && (code !== 0 || /already in use|Stream Connection/i.test(quit));
    if (retry) {
      retries++;
      broadcast(frame(4, Buffer.from(JSON.stringify({ session: 'retrying', attempt: retries, max: RETRY_MAX }))));
      retryTimer = setTimeout(() => startSession(source), 3000);
      return;
    }
    retries = 0;
    broadcast(frame(4, Buffer.from(JSON.stringify({ session: 'ended', code }))));
  });
  broadcast(frame(4, Buffer.from(JSON.stringify({ session: 'starting', source: args[0], ps5: session.ps5 }))));
}
function stopSession() {
  stopping = true;
  clearTimeout(retryTimer);
  retries = 0;
  if (!session) return;
  toCore(5, Buffer.alloc(0));
  const p = session.proc;
  setTimeout(() => p.exitCode === null && p.kill('SIGTERM'), 3000);
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 16 });
let idleTimer = null;
wss.on('connection', (ws) => {
  ws.id = ++nextViewerId;
  ws.rtc = false;
  ws.needKey = true;
  ws.sent = 0; ws.dropped = 0;
  ws.netTimer = setInterval(() => {  // per-viewer delivery stats, shown in the browser's stats line
    if (ws.readyState !== 1) return;
    ws.send(frame(4, Buffer.from(JSON.stringify({ viewer: { sent: ws.sent, dropped: ws.dropped, buffered: ws.bufferedAmount } }))));
    ws.sent = 0; ws.dropped = 0;
  }, 1000);
  viewers.add(ws);
  clearTimeout(idleTimer);
  ws.send(frame(4, Buffer.from(JSON.stringify({ hello: publicState() }))));
  if (session?.audioHeader) ws.send(session.audioHeader);
  if (session) toCore(3, Buffer.alloc(0)); // a fresh keyframe for the new viewer
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const b = Buffer.from(data);
      if (b[0] === 1 && b.length === 15) toCore(1, b.subarray(1)); // controller state
      return;
    }
    let m;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.type === 'start') startSession(m.source);
    else if (m.type === 'stop') stopSession();
    else if (m.type === 'idr') requestIdr();
    else if (m.type === 'home') toCore(4, Buffer.alloc(0));
    else if (m.type === 'rtc-start') toCore(7, Buffer.from(JSON.stringify({ id: ws.id })));
    else if (m.type === 'rtc-answer' && typeof m.sdp === 'string') toCore(8, Buffer.from(JSON.stringify({ id: ws.id, sdp: m.sdp })));
    else if (m.type === 'rtc-up') ws.rtc = true;
    else if (m.type === 'rtc-down') {
      if (ws.rtc) { ws.rtc = false; ws.needKey = true; requestIdr(); }
      toCore(9, Buffer.from(JSON.stringify({ id: ws.id })));
    }
    else if (m.type === 'settings') {
      const s = applySettingsPatch(m);
      toCore(2, Buffer.from(JSON.stringify(s)));
      // every viewer's panel follows
      for (const v of viewers) if (v !== ws && v.readyState === 1) v.send(frame(4, Buffer.from(JSON.stringify({ settings: s }))));
    }
  });
  ws.on('close', () => {
    clearInterval(ws.netTimer);
    toCore(9, Buffer.from(JSON.stringify({ id: ws.id })));
    viewers.delete(ws);
    if (!viewers.size) idleTimer = setTimeout(stopSession, 60000); // keep the session through a reload
  });
});

process.on('uncaughtException', (e) => console.error('[server]', e));
server.listen(PORT, () => console.log(`Neural Play One on :${PORT}`));
