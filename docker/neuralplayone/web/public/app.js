'use strict';
const $ = (id) => document.getElementById(id);
const api = (path, body) =>
  fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    .then((r) => r.json()).catch((e) => ({ error: String(e) }));
const msg = (id, text, cls = '') => { const el = $(id); el.textContent = text || ''; el.className = 'msg ' + cls; };
const pill = (text, cls = '') => { const el = $('pill'); el.textContent = text; el.className = 'pill ' + cls; };

let state = {};
async function refresh() {
  state = await api('/api/state');
  if (state.error) return pill(t('pill.unreachable'), 'err');
  $('host').value ||= state.host;
  $('s1').classList.toggle('done', !!state.host);
  $('s2').classList.toggle('done', state.hasAccount);
  $('s3').classList.toggle('done', state.paired);
  $('setup').hidden = state.paired;
  $('play').hidden = !state.paired && !state.testVideo;
  $('demo').hidden = !state.testVideo;
  $('start').hidden = !state.paired;
  $('wake').hidden = !state.paired;
  $('rest').hidden = $('restbar').hidden = !state.paired;
  if (state.paired) $('otitle').textContent = state.nickname || t('ov.paired');
  else if (state.testVideo) { $('otitle').textContent = t('ov.demo'); $('osub').textContent = t('ov.demoHint'); }
  applySettingsUi(state.settings);
  pill(state.paired ? (state.nickname || t('pill.paired')) : t('pill.unpaired'), state.paired ? 'ok' : '');
}

// ---------- pairing ----------
$('probe').onclick = async () => {
  msg('m1', t('probe.searching'));
  const r = await api('/api/probe', { host: $('host').value.trim() });
  if (r.error) return msg('m1', te(r.error), 'err');
  if (r.state === 'unreachable') return msg('m1', t('probe.none'), 'err');
  msg('m1', t('probe.found', { name: r.name || 'PS5', state: t(r.state === 'standby' ? 'probe.standby' : 'probe.on') }), 'ok');
  refresh();
};
$('psn').onclick = async () => { const r = await api('/api/psn/login-url'); window.open(r.url, '_blank', 'noopener'); };
$('sendcode').onclick = async () => {
  msg('m2', t('psn.checking'));
  const r = await api('/api/psn/code', { code: $('code').value });
  r.ok ? (msg('m2', t('psn.ok'), 'ok'), refresh()) : msg('m2', te(r.error), 'err');
};
$('register').onclick = async () => {
  msg('m3', t('reg.busy'));
  $('register').disabled = true;
  const r = await api('/api/register', { host: $('host').value.trim(), pin: $('pin').value });
  $('register').disabled = false;
  r.ok ? (msg('m3', t('reg.ok', { name: r.nickname || 'PS5' }), 'ok'), refresh()) : msg('m3', te(r.error), 'err');
};
$('forget').onclick = async (e) => { e.preventDefault(); if (confirm(t('forget.confirm'))) { await api('/api/forget', {}); location.reload(); } };
$('wake').onclick = async () => { $('osub').textContent = t('wake.sent'); await api('/api/wake', {}); };
let resting = false;
async function rest(ask) {
  if (ask && !confirm(t('rest.confirm'))) return;
  resting = true;
  const r = await api('/api/rest', {});
  r.ok ? overlay(true, t('rest.title'), t('rest.sent')) : overlay(true, t('err.title'), te(r.error));
}
$('rest').onclick = () => rest(false);
$('restbar').onclick = () => rest(true);

// ---------- settings ----------
// Shared ones live on the server (every viewer's panel follows); smoothing, the video link and the stats line
// belong to this browser.
let settings = { nr: true, intensity: 1, style: 1, skin: 0, streamMbps: 10, adaptive: true, ps5Mbps: 15, ps5Res: 1080, ps5Fps: 60,
  ps5Codec: 'h264', outCodec: 'h264' };
let videoCodec = 'h264';  // what the running session encodes for this browser
let sessionPs5 = null;  // what the running session asked the console for
let live = false;       // a session is streaming
const pref = (k, d) => { try { return localStorage.getItem('npo.' + k) ?? d; } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem('npo.' + k, v); } catch {} };
let transport = pref('transport', 'auto'), showStats = pref('stats', '1') !== '0';
const segSet = (id, v) => { for (const b of $(id).children) b.classList.toggle('on', b.dataset.v === String(v)); };
const segBind = (id, fn) => { $(id).onclick = (e) => { const b = e.target.closest('button'); if (b?.dataset.v) fn(b.dataset.v); }; };
function applySettingsUi(s) {
  if (!s) return;
  settings = { ...settings, ...s };
  s = settings;
  $('nr').checked = $('nr2').checked = s.nr;
  $('intensity').value = s.intensity;
  $('ival').textContent = '×' + s.intensity;
  segSet('style', s.style);
  segSet('skin', s.skin);
  segSet('ps5Codec', s.ps5Codec); segSet('outCodec', s.outCodec);
  $('streamMbps').value = s.streamMbps; $('streamMbpsVal').textContent = s.streamMbps + ' Mb/s';
  $('ps5Mbps').value = s.ps5Mbps; $('ps5MbpsVal').textContent = s.ps5Mbps + ' Mb/s';
  $('adaptive').checked = s.adaptive;
  segSet('ps5Res', s.ps5Res); segSet('ps5Fps', s.ps5Fps);
  for (const b of $('presets').children)
    b.classList.toggle('on', +b.dataset.res === s.ps5Res && +b.dataset.ps5 === s.ps5Mbps && +b.dataset.out === s.streamMbps);
  $('pending').hidden = !(live && sessionPs5
    && (sessionPs5.res !== s.ps5Res || sessionPs5.fps !== s.ps5Fps || sessionPs5.mbps !== s.ps5Mbps
      || (sessionPs5.codec || 'h264') !== s.ps5Codec || (sessionPs5.out || 'h264') !== s.outCodec));
  $('badge').textContent = s.nr ? `DLSS 5 ×${s.intensity}${s.style ? ' · ' + t('bar.style').toLowerCase() + ' ' + s.style : ''}` : t('badge.original');
  $('badge').classList.toggle('off', !s.nr);
}
function pushSettings(patch) {
  Object.assign(settings, patch);
  applySettingsUi(settings);
  if (ws && ws.readyState === 1) wsSend(JSON.stringify({ type: 'settings', ...settings }));
  else api('/api/settings', settings);  // before a session: no socket yet
}
$('nr').onchange = () => pushSettings({ nr: $('nr').checked });
$('nr2').onchange = () => pushSettings({ nr: $('nr2').checked });
$('intensity').oninput = () => { $('ival').textContent = '×' + $('intensity').value; };
$('intensity').onchange = () => pushSettings({ intensity: Number($('intensity').value) });
segBind('style', (v) => pushSettings({ style: Number(v) }));
segBind('skin', (v) => pushSettings({ skin: Number(v) }));
segBind('ps5Codec', (v) => pushSettings({ ps5Codec: v }));
segBind('outCodec', (v) => { if (v !== 'av1' || av1Ok) pushSettings({ outCodec: v }); });
// AV1 only where this browser can decode it (WebRTC or WebCodecs).
let av1Ok = false;
(async () => {
  try { av1Ok = RTCRtpReceiver.getCapabilities('video').codecs.some((c) => /av1/i.test(c.mimeType)); } catch {}
  try { av1Ok ||= (await VideoDecoder.isConfigSupported({ codec: 'av01.0.09M.08' })).supported; } catch {}
  $('outCodec').querySelector('[data-v="av1"]').disabled = !av1Ok;
  if (!av1Ok) { $('outCodecHint').removeAttribute('data-i18n'); $('outCodecHint').textContent = t('set.av1No'); }
})();
$('streamMbps').oninput = () => { $('streamMbpsVal').textContent = $('streamMbps').value + ' Mb/s'; };
$('streamMbps').onchange = () => pushSettings({ streamMbps: Number($('streamMbps').value) });
$('ps5Mbps').oninput = () => { $('ps5MbpsVal').textContent = $('ps5Mbps').value + ' Mb/s'; };
$('ps5Mbps').onchange = () => pushSettings({ ps5Mbps: Number($('ps5Mbps').value) });
$('adaptive').onchange = () => pushSettings({ adaptive: $('adaptive').checked });
segBind('ps5Res', (v) => pushSettings({ ps5Res: Number(v) }));
segBind('ps5Fps', (v) => pushSettings({ ps5Fps: Number(v) }));
$('presets').onclick = (e) => {
  const b = e.target.closest('button');
  if (b) pushSettings({ ps5Res: +b.dataset.res, ps5Mbps: +b.dataset.ps5, streamMbps: +b.dataset.out });
};
segSet('transport', transport);
segBind('transport', (v) => {
  transport = v; setPref('transport', v); segSet('transport', v);
  if (v === 'ws') rtcFallback();
  else { rtcFails = 0; if (live) startRtc(); }
});
$('showStats').checked = showStats;
$('showStats').onchange = () => { showStats = $('showStats').checked; setPref('stats', showStats ? '1' : '0'); if (!showStats) $('stats').hidden = true; };
// Restart: stop, then start again once the core has let go of the console.
let restartWanted = false;
$('restart').onclick = () => { restartWanted = true; overlay(true, t('sess.connecting'), ''); wsSend(JSON.stringify({ type: 'stop' })); };

// The drawer. Escape closes it only from inside: on the page, Escape is the Circle button.
const panel = $('panel');
function togglePanel(open = !panel.classList.contains('open')) {
  panel.classList.toggle('open', open);
  $('openSettings').setAttribute('aria-expanded', String(open));
  if (open) $('closeSettings').focus({ preventScroll: true }); else $('openSettings').focus({ preventScroll: true });
}
$('openSettings').onclick = () => togglePanel();
$('closeSettings').onclick = () => togglePanel(false);
panel.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') togglePanel(false); });
panel.addEventListener('keyup', (e) => e.stopPropagation());

// The picture's path with live figures: PS5 -> One -> screen.
function updateChain(st, fpsShown) {
  const ps5 = sessionPs5 || { mbps: settings.ps5Mbps, res: settings.ps5Res, fps: settings.ps5Fps };
  const enc = st.enc ?? st.mode === 'nr';  // the One encodes the stream (else: the console's own, passed on)
  $('cSrc').textContent = (st.src || ps5.res) + 'p';
  $('cSrcFps').textContent = t('chain.fps', { n: Math.round(st.fps_in) });
  $('cInRate').textContent = ps5.mbps + ' Mb/s';
  const lost = st.lost || 0, inBad = lost > 3 || st.fps_in < 40, inWarn = lost > 0 || st.fps_in < 55;
  $('cIn').className = 'link ' + (inBad ? 'bad' : inWarn ? 'warn' : 'ok');
  $('cInQ').textContent = lost ? t('chain.lost', { n: lost }) : t('chain.clean');
  $('cOne').textContent = st.mode === 'nr' ? 'DLSS' : t(st.mode === 'busy' ? 'chain.busy' : 'chain.direct');
  // time in the One: decoding, DLSS, encoding
  $('cOneMs').textContent = enc ? ((st.dec_ms || 0) + st.frame_ms).toFixed(0) + ' ms' : '\u00a0';
  $('cOutRate').textContent = (enc ? st.mbps : ps5.mbps) + ' Mb/s';
  let q, cls;
  if (rtcActive) {
    const l = st.loss >= 0 ? st.loss : 0;
    q = l ? t('chain.loss', { n: l.toFixed(1) }) : t('chain.clean');
    cls = l > 4 ? 'bad' : l > 1 ? 'warn' : 'ok';
  } else {
    const d = viewerNet?.dropped || 0;
    q = d ? t('chain.dropped', { n: d }) : t('chain.clean');
    cls = d > 10 ? 'bad' : d ? 'warn' : 'ok';
  }
  $('cOut').className = 'link ' + cls;
  $('cOutQ').textContent = q;
  $('cFps').textContent = t('chain.fps', { n: fpsShown });
  $('cVia').textContent = rtcActive ? 'WebRTC' : 'WebSocket';
}

// ---------- stream ----------
const canvas = $('screen');
const ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
let ws = null, decoder = null, needKey = true, audio = null;
let decErrors = [], softDecode = false;  // repeated decoder errors (Safari): fall back to software decoding
const wsSend = (d) => ws && ws.readyState === 1 && ws.send(d);

function overlay(show, title, sub) {
  $('overlay').classList.toggle('hidden', !show);
  if (title) $('otitle').textContent = title;
  if (sub !== undefined) $('osub').textContent = sub;
}

function newDecoder() {
  if (!('VideoDecoder' in window)) {  // no WebCodecs (Firefox, an http:// address): only WebRTC can play
    if (!rtcAvail || rtcFails >= 2 || !('RTCPeerConnection' in window)) overlay(true, t('browser.title'), t('browser.hint'));
    return null;
  }
  const d = new VideoDecoder({
    output: (frame) => (smooth ? enqueueFrame(frame) : drawFrame(frame)),
    error: (e) => {
      console.warn('decoder', e);
      const now = performance.now();
      decErrors = decErrors.filter((t0) => now - t0 < 10000).concat(now);
      if (decErrors.length >= 3) softDecode = true;
      dropDecoder();
      askIdr();
    },
  });
  // AV1: main profile, level 4.1 (1080p60), 8 bits; software decoding where the device has no AV1 hardware.
  const av1 = videoCodec === 'av1';
  d.configure({ codec: av1 ? 'av01.0.09M.08' : 'avc1.64002A', optimizeForLatency: true,
    ...(av1 ? {} : { hardwareAcceleration: softDecode ? 'prefer-software' : 'prefer-hardware' }) });
  needKey = true;
  return d;
}

function drawFrame(frame) {
  if (canvas.width !== frame.displayWidth) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
  ctx2d.drawImage(frame, 0, 0);
  frame.close();
  shown++;
}

// ---------- display pacing ----------
// Wi-Fi delivers frames in bursts. With smoothing on, each frame is shown at its place on the console's steady
// 60 fps timeline (its pts), PACE_MS after the earliest arrival seen over the last 2 s, instead of the moment it
// was decoded. That costs PACE_MS of latency; off, frames are drawn as soon as they are decoded.
const PACE_MS = 20;
let smooth = pref('smooth', '1') !== '0';
let paced = [], offsets = [];  // decoded frames waiting for their time; [arrival, arrival - pts] samples
function paceReset() { for (const f of paced) f.close(); paced = []; offsets = []; }
function enqueueFrame(frame) {
  const now = performance.now(), off = now - frame.timestamp / 1000;
  if (offsets.length && Math.abs(off - offsets[offsets.length - 1][1]) > 1000) paceReset(); // the timeline restarted
  offsets.push([now, off]);
  while (now - offsets[0][0] > 2000) offsets.shift();
  paced.push(frame);
  while (paced.length > 6) paced.shift().close();  // never more than ~100 ms behind
}
function paceTick() {
  requestAnimationFrame(paceTick);
  if (!paced.length) return;
  let base = Infinity;
  for (const o of offsets) base = Math.min(base, o[1]);
  const now = performance.now();
  let pick = -1;  // the newest frame that is due; older due ones are skipped
  for (let i = 0; i < paced.length; i++) if (paced[i].timestamp / 1000 + base + PACE_MS <= now + 4) pick = i;
  if (pick < 0) return;
  for (let i = 0; i < pick; i++) paced[i].close();
  const f = paced[pick];
  paced = paced.slice(pick + 1);
  drawFrame(f);
}
requestAnimationFrame(paceTick);
$('smooth').checked = smooth;
$('smooth').onchange = () => {
  smooth = $('smooth').checked;
  rtcJitter();
  if (!smooth) for (const f of paced.splice(0)) drawFrame(f);
  setPref('smooth', smooth ? '1' : '0');
};

// Always close a decoder before replacing it: an abandoned hardware decoder per error is what crashes Safari.
function dropDecoder() {
  paceReset();
  if (decoder) { try { if (decoder.state !== 'closed') decoder.close(); } catch {} }
  decoder = null;
  needKey = true;
}

function connect(source) {
  if (ws) ws.close();
  const sock = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + location.pathname.replace(/[^/]*$/, '') + 'ws');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify({ type: 'start', source }));
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') return;
    const b = new Uint8Array(ev.data);
    const type = b[0], view = new DataView(ev.data);
    const len = view.getUint32(1, true), p = b.subarray(5, 5 + len);
    if (type === 1) onVideo(p, view);
    else if (type === 2) onAudioHeader(JSON.parse(new TextDecoder().decode(p)));
    else if (type === 3) onAudio(p);
    else if (type === 4) onStatus(JSON.parse(new TextDecoder().decode(p)));
  };
  ws.onclose = () => { if (sock !== ws) return; stopRtc(); overlay(true, t('ws.closed'), t('ws.closedHint')); };
}

let waitingVideo = true; // the status overlay hides at the first frame after each (re)connection
let received = 0, shown = 0, lastAsk = 0, skipped = 0, viewerNet = null;
function askIdr() { const n = performance.now(); if (n - lastAsk > 500) { lastAsk = n; wsSend(JSON.stringify({ type: 'idr' })); } }
function onVideo(p, view) {
  const key = p[0] === 1;
  const pts = Number(view.getBigUint64(6, true));
  if (needKey && !key) return;  // (re)start only on a keyframe
  if (!decoder || decoder.state === 'closed') decoder = newDecoder();
  if (!decoder) return;
  if (decoder.decodeQueueSize > 8 && !key) { needKey = true; skipped++; askIdr(); return; } // far behind: skip to the next keyframe
  needKey = false;
  received++;
  try {
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts, data: p.subarray(9) }));
  } catch (e) { dropDecoder(); askIdr(); }
  if (waitingVideo) { waitingVideo = false; overlay(false); }
}

function setVideoCodec(c) {
  if (c === videoCodec) return;
  videoCodec = c;
  dropDecoder();
}
function onStatus(s) {
  if (s.hello) {
    rtcAvail = !!s.hello.rtc;
    live = !!s.hello.streaming;
    sessionPs5 = s.hello.sessionPs5 || null;
    if (s.hello.video) setVideoCodec(s.hello.video.codec);
    if (s.hello.settings) applySettingsUi(s.hello.settings);
    if (live) startRtc();
    return;
  }
  if (s.settings) { applySettingsUi(s.settings); return; }
  if (s.video) { setVideoCodec(s.video.codec); return; }
  if (s.rtc) { onRtc(s.rtc); return; }
  if (s.viewer) { viewerNet = s.viewer; return; }
  if (s.stats) {
    const st = s.stats;
    if (!live) { live = true; applySettingsUi(settings); }
    updateChain(st, shown);
    $('stats').hidden = !showStats;
    $('stats').textContent = t('stats', { fps: st.fps_out.toFixed(0), nr: st.nr ? st.nr_ms.toFixed(1) + ' ms' : 'off', shown })
      + ` · 🎮 ${st.inputs ?? 0}/s` + (st.buttons ? ' ●' : '')
      + (viewerNet ? ` · net ${viewerNet.sent}/${viewerNet.sent + viewerNet.dropped}${viewerNet.buffered > 65536 ? ' ' + Math.round(viewerNet.buffered / 1024) + 'K' : ''}` : '')
      + (skipped ? ` · skip ${skipped}` : '')
      + (st.mode === 'busy' ? ' · ' + t('stats.gpuBusy') : st.mode === 'direct' ? ' · ' + t('stats.direct') : '')
      + (rtcActive ? ' · WebRTC' : '')
      + (st.mbps ? ` · ${st.mbps} Mb/s` : '')
      + ((rtcActive ? rtcv.muted : audio?.ctx && audio.ctx.state !== 'running') ? ' · ' + t('stats.muted') : '');
    skipped = 0;
    shown = 0;
    return;
  }
  if (/^(starting|connecting|connected|retrying)$/.test(s.session || '')) waitingVideo = true;
  if (s.session === 'starting' && s.ps5) sessionPs5 = s.ps5;
  if (s.session === 'connected') { live = true; applySettingsUi(settings); }
  if (s.session === 'ended' || s.session === 'quit') { live = false; applySettingsUi(settings); }
  if (s.session === 'ended' && restartWanted) { restartWanted = false; dropDecoder(); begin('ps5'); return; }
  if (s.session === 'starting') overlay(true, t('sess.connecting'), t(s.source === 'file' ? 'sess.file' : 'sess.ps5'));
  if (s.session === 'connected') overlay(true, t('sess.connected'), t('sess.firstFrames'));
  if (s.session === 'quit' && !resting && !/already in use/i.test(s.reason || '')) overlay(true, t('sess.ended'), s.detail || s.reason || '');
  // DLSS on/off switches between two H.264 streams (NVENC's and the console's): feeding the second to the
  // decoder of the first broke it, so start a new one on the next keyframe.
  if (s.stream) { dropDecoder(); return; }
  if (s.session === 'connected') { resumeAudio(); startRtc(); }
  if (/^(retrying|ended|quit|starting)$/.test(s.session || '')) stopRtc();
  if (s.session === 'retrying') { overlay(true, t('sess.retrying', { n: s.attempt, max: s.max }), t('sess.retryingHint')); dropDecoder(); }
  if (s.session === 'ended') { if (!resting) overlay(true, t('sess.ended'), ''); dropDecoder(); }
  if (s.nr === 'error') $('badge').textContent = t('badge.unavailable');
  if (s.error) overlay(true, t('err.title'), te(s.error));
  if (s.session === 'connected' && videoCodec === 'av1' && !av1Ok) overlay(true, t('err.title'), t('set.av1No'));
}

// ---------- audio (Opus from the PS5, decoded in the browser) ----------
function onAudioHeader(h) {
  if (!('AudioDecoder' in window)) return;
  audio ||= { ctx: new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }), at: 0 };
  audio.header = h;
  audio.lastReset = performance.now();
  // close() throws on a decoder an error already closed: that used to leave the next session silent.
  try { if (audio.dec && audio.dec.state !== 'closed') audio.dec.close(); } catch {}
  resumeAudio();
  audio.pending = []; audio.pendingFrames = 0;
  audio.dec = new AudioDecoder({
    output: (data) => {
      const ch = data.numberOfChannels, n = data.numberOfFrames;
      const planes = [];
      for (let c = 0; c < ch; c++) { const p = new Float32Array(n); data.copyTo(p, { planeIndex: c, format: 'f32-planar' }); planes.push(p); }
      const rate = data.sampleRate;
      data.close();
      audio.pending.push(planes); audio.pendingFrames += n;
      if (audio.pendingFrames < rate * 0.04) return;  // schedule ~40 ms at a time
      const a = audio.ctx, buf = a.createBuffer(ch, audio.pendingFrames, rate);
      for (let c = 0; c < ch; c++) { let o = 0; const dst = buf.getChannelData(c); for (const pl of audio.pending) { dst.set(pl[c], o); o += pl[c].length; } }
      audio.pending = []; audio.pendingFrames = 0;
      const now = a.currentTime;
      if (audio.at < now + 0.02 || audio.at > now + 0.3) audio.at = now + 0.06; // resync on drift
      const src = a.createBufferSource();
      src.buffer = buf; src.connect(a.destination); src.start(audio.at);
      audio.at += buf.duration;
    },
    error: (e) => console.warn('audio', e),  // onAudio rebuilds a decoder that closed
  });
  audio.dec.configure({ codec: 'opus', sampleRate: h.rate, numberOfChannels: h.channels });
  audio.ts = 0;
}
function onAudio(p) {
  if (!audio?.header) return;
  if (!audio.dec || audio.dec.state === 'closed') {
    if (performance.now() - audio.lastReset < 1000) return;  // at most one rebuild per second
    onAudioHeader(audio.header);
  }
  if (audio.dec.state !== 'configured') return;
  try { audio.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: audio.ts, data: p })); } catch { return; }
  audio.ts += 10000;
}
// Browsers suspend (Safari: "interrupt") an AudioContext; resuming needs a user gesture, so any tap or key retries.
function resumeAudio() {
  if (rtcActive && rtcv.muted) { rtcv.muted = false; rtcv.play().catch(() => { rtcv.muted = true; }); }
  try { if (audio?.ctx && audio.ctx.state !== 'running' && audio.ctx.state !== 'closed') audio.ctx.resume(); } catch {} }
for (const ev of ['pointerdown', 'keydown', 'touchend']) document.addEventListener(ev, resumeAudio, { capture: true });

// ---------- controller ----------
const B = { CROSS: 1, MOON: 2, BOX: 4, PYRAMID: 8, LEFT: 16, RIGHT: 32, UP: 64, DOWN: 128, L1: 256, R1: 512,
  L3: 1024, R3: 2048, OPTIONS: 4096, SHARE: 8192, TOUCHPAD: 16384, PS: 32768 };
const padMap = [B.CROSS, B.MOON, B.BOX, B.PYRAMID, B.L1, B.R1, 0, 0, B.SHARE, B.OPTIONS, B.L3, B.R3, B.UP, B.DOWN, B.LEFT, B.RIGHT, B.PS, B.TOUCHPAD];
const keys = new Set();
let psPulse = 0, lastSent = '', lastAt = 0, padShown = null;
addEventListener('keydown', (e) => { if (e.target.tagName !== 'INPUT') { keys.add(e.code); if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault(); } });
addEventListener('keyup', (e) => keys.delete(e.code));
$('ps').onclick = () => { psPulse = performance.now() + 150; };

function readInput() {
  let buttons = 0, l2 = 0, r2 = 0, lx = 0, ly = 0, rx = 0, ry = 0, name = '';
  for (const g of navigator.getGamepads ? navigator.getGamepads() : []) {
    if (!g || !g.connected) continue;
    name = g.id;
    g.buttons.forEach((b, i) => { if (b.pressed && padMap[i]) buttons |= padMap[i]; });
    l2 = Math.max(l2, Math.round((g.buttons[6]?.value || 0) * 255));
    r2 = Math.max(r2, Math.round((g.buttons[7]?.value || 0) * 255));
    const ax = (i) => { const v = g.axes[i] || 0; return Math.abs(v) < 0.08 ? 0 : Math.round(v * 32767); };
    lx = ax(0); ly = ax(1); rx = ax(2); ry = ax(3);
    break;
  }
  const k = (c) => keys.has(c);
  if (k('ArrowUp')) buttons |= B.UP; if (k('ArrowDown')) buttons |= B.DOWN;
  if (k('ArrowLeft')) buttons |= B.LEFT; if (k('ArrowRight')) buttons |= B.RIGHT;
  if (k('Enter')) buttons |= B.CROSS; if (k('Escape') || k('Backspace')) buttons |= B.MOON;
  if (k('KeyE')) buttons |= B.PYRAMID; if (k('KeyR')) buttons |= B.BOX; if (k('KeyO')) buttons |= B.OPTIONS;
  if (k('KeyW') || k('KeyZ')) ly = -32767; if (k('KeyS')) ly = 32767;
  if (k('KeyA') || k('KeyQ')) lx = -32767; if (k('KeyD')) lx = 32767;
  if (performance.now() < psPulse) buttons |= B.PS;
  if (name !== padShown) {  // this runs 250 times a second: touch the page only when the controller changes
    padShown = name;
    const short = name ? name.replace(/\(.*?\)/g, '').trim().slice(0, 28) : '';
    $('pad').textContent = name ? '🎮 ' + short : t('pad.none');
    $('pad').classList.toggle('on', !!name);
    $('padState').textContent = name ? t('pad.detected', { name: short }) : t('pad.waiting');
    $('padState').classList.toggle('on', !!name);
  }
  return { buttons, l2, r2, lx, ly, rx, ry };
}
// The controller is read every 4 ms, not once per displayed frame (up to 16 ms late), and a change leaves at once.
// With WebRTC it goes on the "input" data channel, which never retransmits: a packet lost on Wi-Fi delays nothing
// behind it (over the WebSocket, TCP held every later state until the lost one was resent). So each change is sent
// three times, 4 ms apart, with a sequence number; the core keeps the newest. Otherwise, the WebSocket.
let inputDc = null, inputSeq = 0, inputRepeat = 0;
function inputTick() {
  const s = readInput();
  const sig = s.buttons + ',' + s.l2 + ',' + s.r2 + ',' + s.lx + ',' + s.ly + ',' + s.rx + ',' + s.ry;
  const now = performance.now();
  const dc = inputDc && inputDc.readyState === 'open' ? inputDc : null;
  const changed = sig !== lastSent;
  if (changed) inputRepeat = dc ? 2 : 0;
  else if (inputRepeat > 0) inputRepeat--;
  else if (now - lastAt < 100) return;
  const b = new ArrayBuffer(16), v = new DataView(b);
  v.setUint32(2, s.buttons, true); v.setUint8(6, s.l2); v.setUint8(7, s.r2);
  v.setInt16(8, s.lx, true); v.setInt16(10, s.ly, true); v.setInt16(12, s.rx, true); v.setInt16(14, s.ry, true);
  if (dc) {
    v.setUint16(0, inputSeq = (inputSeq + 1) & 0xffff, true);
    try { dc.send(b); } catch {}
  } else {
    v.setUint8(1, 1);  // WebSocket framing: [1][14 bytes of state]
    wsSend(b.slice(1));
  }
  lastSent = sig; lastAt = now;
}
setInterval(inputTick, 4);

// ---------- WebRTC ----------
// Video and audio as RTP tracks straight from the core: the browser's WebRTC stack absorbs jitter, asks for
// lost packets again and drops what comes too late, where the WebSocket (TCP) held every frame behind a lost
// packet. The WebSocket keeps carrying input and status, and the stream itself until the first WebRTC picture,
// or again if WebRTC can't connect in 8 s (the UDP port is reachable on the LAN and through LarePass VPN, not
// through the Olares relay). ?rtc=0 turns it off.
const rtcv = $('rtcv');
let rtcAvail = false, pc = null, rtcActive = false, rtcTimer = null, rtcFails = 0;
function startRtc() {
  if (!rtcAvail || !('RTCPeerConnection' in window) || rtcFails >= 2 || transport === 'ws' || /[?&]rtc=0/.test(location.search)) return;
  stopRtc();
  const p = pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  p.ondatachannel = (e) => { if (p === pc && e.channel.label === 'input') inputDc = e.channel; };
  p.ontrack = (e) => {
    if (!rtcv.srcObject) rtcv.srcObject = new MediaStream();
    rtcv.srcObject.addTrack(e.track);
    rtcJitter();
    rtcv.play().catch(() => { rtcv.muted = true; rtcv.play().catch(() => {}); });  // no sound until a tap
  };
  // 'disconnected' is often a passing blip that ICE recovers from: give it 5 s before falling back.
  let blip = null;
  p.onconnectionstatechange = () => {
    if (p !== pc) return;
    const st = p.connectionState;
    clearTimeout(blip);
    if (st === 'failed' || st === 'closed') { rtcFails++; rtcFallback(); }
    else if (st === 'disconnected') blip = setTimeout(() => { if (p === pc && p.connectionState !== 'connected') { rtcFails++; rtcFallback(); } }, 5000);
  };
  rtcTimer = setTimeout(() => { if (p === pc && !rtcActive) { rtcFails++; rtcFallback(); } }, 8000);
  wsSend(JSON.stringify({ type: 'rtc-start' }));
}
async function onRtc(r) {
  const p = pc;
  if (!p) return;
  if (r.type === 'offer') {
    try {
      await p.setRemoteDescription({ type: 'offer', sdp: r.sdp });
      await p.setLocalDescription(await p.createAnswer());
      wsSend(JSON.stringify({ type: 'rtc-answer', sdp: p.localDescription.sdp }));
    } catch (e) { console.warn('rtc', e); rtcFails++; rtcFallback(); }
  } else if (r.state === 'unavailable') { rtcFails = 9; rtcFallback(); }
  else if (r.state === 'failed') { rtcFails++; rtcFallback(); }
}
// Smoothing on: the browser's own adaptive jitter buffer; off: as little buffering as it allows.
function rtcJitter() {
  if (!pc) return;
  for (const r of pc.getReceivers()) if ('jitterBufferTarget' in r) try { r.jitterBufferTarget = smooth ? null : 0; } catch {}
}
function rtcPlaying() {  // the first WebRTC picture: switch the screen over
  if (rtcActive || !pc) return;
  rtcActive = true;
  clearTimeout(rtcTimer);
  rtcFails = 0;
  wsSend(JSON.stringify({ type: 'rtc-up' }));
  rtcv.hidden = false;
  canvas.hidden = true;
  dropDecoder();
  if (waitingVideo) { waitingVideo = false; overlay(false); }
}
rtcv.addEventListener('playing', rtcPlaying);
if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
  const count = () => { if (rtcActive) shown++; rtcv.requestVideoFrameCallback(count); };
  rtcv.requestVideoFrameCallback(count);
}
function stopRtc() {
  clearTimeout(rtcTimer);
  inputDc = null;
  if (pc) { const p = pc; pc = null; try { p.close(); } catch {} }
  if (rtcv.srcObject) { for (const tr of rtcv.srcObject.getTracks()) tr.stop(); rtcv.srcObject = null; }
  const was = rtcActive;
  rtcActive = false;
  rtcv.hidden = true;
  canvas.hidden = false;
  return was;
}
function rtcFallback() {  // back to the WebSocket stream
  const was = stopRtc();
  if (!('VideoDecoder' in window) && rtcFails >= 2) overlay(true, t('browser.title'), t('browser.hint'));
  wsSend(JSON.stringify({ type: 'rtc-down' }));
  if (was) { dropDecoder(); askIdr(); }
}

// ---------- buttons ----------
function begin(source) {
  // The AudioContext must be created and resumed inside this click.
  try { audio ||= { ctx: new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }), at: 0 }; audio.ctx.resume(); } catch {}
  resting = false;
  waitingVideo = true;
  overlay(true, t('sess.connecting'), '');
  dropDecoder();
  connect(source);
}
$('start').onclick = () => begin('ps5');
const openPadHelp = () => $('padDialog').showModal();
$('pad').onclick = openPadHelp;
$('padhelp').onclick = openPadHelp;
$('padClose').onclick = () => $('padDialog').close();
$('demo').onclick = () => begin('file');
$('stop').onclick = () => { wsSend(JSON.stringify({ type: 'stop' })); };
$('fs').onclick = () => {
  const el = $('play');
  if (document.fullscreenElement) document.exitFullscreen();
  else (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el);
};
document.addEventListener('fullscreenchange', () => { $('fs').textContent = t(document.fullscreenElement ? 'btn.fsExit' : 'btn.fs'); });

// ---------- relay detection: recommend the local address when we come through the Olares cloud ----------
async function checkNetwork() {
  const net = state.net;
  const force = new URLSearchParams(location.search).get('net') === 'relay'; // diagnostics: always show the hint
  if (!net || (!force && !location.hostname.endsWith('.olares.com'))) return;
  try { if (!force && localStorage.getItem('npo.netDismissed') === location.hostname) return; } catch {}
  const rtts = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    try { await fetch('api/ping', { cache: 'no-store' }); rtts.push(performance.now() - t0); } catch { return; }
  }
  rtts.sort((x, y) => x - y);
  const rtt = Math.round(rtts[2]);
  const relayed = force || !net.clientPrivate || rtt > 15;
  if (!relayed) return;
  $('netRtt').textContent = '(' + t('net.rtt', { ms: rtt }) + ')';
  $('netLocal').textContent = net.localUrl; $('netLocal').href = net.localUrl;
  $('netLocal').parentElement.hidden = !net.localUrl;
  $('netHosts').textContent = net.hostsLine;
  $('netHostsRow').hidden = !net.hostsLine;
  $('net').hidden = false;
}
$('netCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('netHosts').textContent); $('netCopy').textContent = t('net.copied'); } catch {}
};
$('netDismiss').onclick = () => { $('net').hidden = true; try { localStorage.setItem('npo.netDismissed', location.hostname); } catch {} };

applyI18n();
refresh().then(checkNetwork);
