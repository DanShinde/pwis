// Live voice mode: talk, and Hermes talks back. Everything stays on free tiers:
//   - speech-to-text: Groq Whisper through /api/transcribe (same as voice notes)
//   - the reply: the normal Hermes chat stream, in the open chat
//   - text-to-speech: the browser's own speechSynthesis (no server, no key)
//
// The loop: listen → detect the end of what you said (energy-based, no model)
// → transcribe → send → speak the reply sentence by sentence as it streams →
// listen again. Tap the orb to interrupt Hermes; the mic is off while Hermes
// speaks so it doesn't hear itself. Approvals still need a tap in the chat.

import { transcribe } from './api.js';
import { sendLive, stopTurn } from './chat.js';

const $ = (id) => document.getElementById(id);
const SILENCE_MS = 1100; // quiet this long after speech = you've finished
const MIN_SPEECH_MS = 300;
const MAX_TURN_MS = 45000;
const IDLE_RESET_MS = 15000; // restart the recorder after this much silence
const VOICE_KEY = 'pwis.live.voice';

let state = 'off';
let stream = null;
let ctx = null;
let analyser = null;
let freq = null;
let timeBuf = null;
let rec = null;
let chunks = [];
let recStart = 0;
let speechAt = 0;
let lastLoud = 0;
let floor = 0.01;
let raf = 0;
let canvas = null;
let g = null;
let paused = false;
let speakQueue = 0;
let ttsBuffer = '';
let botRaw = '';
let inCode = false;
let turnStop = null;
let boundaryPulse = 0;
let accent = '#38d3ff';
let onErrorCb = () => {};
const tts = typeof speechSynthesis !== 'undefined' ? speechSynthesis : null;

const LABEL = {
  starting: 'Starting…', listening: 'Listening', hearing: 'Hearing you', thinking: 'Thinking',
  speaking: 'Speaking', paused: 'Mic paused', error: 'Something went wrong',
};

export function initLive(enabled, onError) {
  const btn = $('live-btn');
  if (!enabled || !navigator.mediaDevices || typeof MediaRecorder === 'undefined') return;
  onErrorCb = onError;
  btn.hidden = false;
  btn.addEventListener('click', open);
  $('live-end').addEventListener('click', () => close());
  $('live-end2').addEventListener('click', () => close());
  $('live-pause').addEventListener('click', togglePause);
  $('live-orb').addEventListener('click', interrupt);
  document.addEventListener('keydown', (e) => {
    if ($('live').hidden) return;
    if (e.key === 'Escape') close();
    else if (e.key === ' ' && e.target === document.body) { e.preventDefault(); interrupt(); }
  });
  canvas = $('live-canvas');
  g = canvas.getContext('2d');
  new ResizeObserver(resize).observe(canvas);
  if (tts) {
    const sel = $('live-voice');
    const fill = () => {
      const voices = tts.getVoices().filter((v) => /^en/i.test(v.lang));
      if (!voices.length) return;
      const saved = localStorage.getItem(VOICE_KEY) || '';
      sel.replaceChildren(...voices.map((v) => {
        const o = document.createElement('option');
        o.value = v.name;
        o.textContent = `${v.name.replace(/^(Microsoft|Google)\s+/, '')} (${v.lang})`;
        if (v.name === saved) o.selected = true;
        return o;
      }));
      if (!saved) {
        const pref = voices.find((v) => /en-IN/i.test(v.lang)) || voices.find((v) => /natural|online/i.test(v.name)) || voices.find((v) => v.default);
        if (pref) sel.value = pref.name;
      }
      sel.parentElement.hidden = false;
    };
    fill();
    tts.addEventListener?.('voiceschanged', fill);
    sel.addEventListener('change', () => localStorage.setItem(VOICE_KEY, sel.value));
  }
}

function setState(s, detail = '') {
  state = s;
  const el = $('live');
  el.dataset.state = s;
  $('live-state').textContent = detail || LABEL[s] || s;
  $('live-pause').setAttribute('aria-pressed', String(paused));
  $('live-pause').querySelector('span').textContent = paused ? 'Resume mic' : 'Pause mic';
  $('live-orb').setAttribute('aria-label', s === 'speaking' || s === 'thinking' ? 'Interrupt and talk' : 'Live voice orb');
}

async function open() {
  if (!$('live').hidden) return;
  if (!navigator.onLine) { onErrorCb('Live voice needs a connection.'); return; }
  $('live').hidden = false;
  document.body.classList.add('live-open');
  const a = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  accent = /^#[0-9a-f]{6}$/i.test(a) ? a : document.documentElement.dataset.profile === 'personal' ? '#ff5ea3' : '#38d3ff';
  $('live-you').textContent = '';
  $('live-bot').textContent = '';
  paused = false;
  setState('starting');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    setState('error', 'Microphone permission was refused');
    return;
  }
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.6;
  ctx.createMediaStreamSource(stream).connect(analyser);
  freq = new Uint8Array(analyser.frequencyBinCount);
  timeBuf = new Float32Array(analyser.fftSize);
  // Unlock speech on iOS/Safari: it must start inside a user gesture.
  if (tts) { const u = new SpeechSynthesisUtterance(''); tts.speak(u); }
  floor = 0.01;
  resize();
  loop();
  listen();
}

function close({ keepTurn = false } = {}) {
  if ($('live').hidden) return;
  if (keepTurn) turnStop = null;
  $('live').hidden = true;
  document.body.classList.remove('live-open');
  state = 'off';
  cancelAnimationFrame(raf);
  stopRecorder(true);
  if (!keepTurn) tts?.cancel();
  speakQueue = 0;
  if (turnStop) { turnStop(); turnStop = null; }
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  ctx?.close().catch(() => {});
  ctx = null;
}

function togglePause() {
  paused = !paused;
  if (paused) {
    stopRecorder(true);
    if (state === 'listening' || state === 'hearing') setState('paused');
    else setState(state);
  } else if (state === 'paused') listen();
  else setState(state);
}

// Tap the orb: stop Hermes (speech and stream) and listen again.
function interrupt() {
  if (state === 'speaking' || state === 'thinking') {
    tts?.cancel();
    speakQueue = 0;
    if (turnStop) { turnStop(); turnStop = null; }
    paused = false;
    listen();
  } else if (state === 'paused') {
    togglePause();
  }
}

// ------------------------------------------------------------------ listening

function rms() {
  analyser.getFloatTimeDomainData(timeBuf);
  let s = 0;
  for (let i = 0; i < timeBuf.length; i++) s += timeBuf[i] * timeBuf[i];
  return Math.sqrt(s / timeBuf.length);
}

function listen() {
  if (!stream || paused) { if (paused) setState('paused'); return; }
  setState('listening');
  speechAt = 0;
  lastLoud = 0;
  startRecorder();
}

function startRecorder() {
  stopRecorder(true);
  const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.start(250);
  recStart = performance.now();
}

function stopRecorder(discard) {
  const r = rec;
  rec = null;
  if (!r || r.state === 'inactive') return Promise.resolve(null);
  return new Promise((resolve) => {
    r.onstop = () => resolve(discard ? null : new Blob(chunks, { type: (r.mimeType || 'audio/webm').split(';')[0] }));
    r.stop();
  });
}

// Called every frame while listening: simple energy-based voice activity.
function detect(now) {
  const level = rms();
  if (state === 'listening' && !speechAt) floor = floor * 0.98 + Math.min(level, 0.05) * 0.02; // track room noise
  const loud = level > Math.max(0.02, floor * 3);
  if (loud) {
    lastLoud = now;
    if (!speechAt) speechAt = now;
    if (state === 'listening' && now - speechAt > MIN_SPEECH_MS / 2) setState('hearing');
  }
  if (speechAt && now - lastLoud > SILENCE_MS) {
    if (lastLoud - speechAt >= MIN_SPEECH_MS) finishTurn();
    else { speechAt = 0; setState('listening'); }
  } else if (speechAt && now - speechAt > MAX_TURN_MS) {
    finishTurn();
  } else if (!speechAt && now - recStart > IDLE_RESET_MS) {
    startRecorder(); // keep the clip short while nothing is said
  }
}

async function finishTurn() {
  setState('thinking', 'Transcribing');
  speechAt = 0;
  const blob = await stopRecorder(false);
  if (state === 'off') return;
  if (!blob || !blob.size) { listen(); return; }
  let text = '';
  try {
    ({ text } = await transcribe(blob));
  } catch (err) {
    setState('thinking', err.message || 'Transcription failed');
    setTimeout(() => state !== 'off' && listen(), 1500);
    return;
  }
  if (state === 'off') return;
  if (!text || text.length < 2) { listen(); return; }
  $('live-you').textContent = text;
  $('live-bot').textContent = '';
  botRaw = '';
  ttsBuffer = '';
  inCode = false;
  setState('thinking');
  const ok = sendLive(text, onTurnEvent);
  if (!ok) {
    setState('thinking', 'Hermes is busy; try again in a moment');
    setTimeout(() => state !== 'off' && listen(), 2000);
  }
}

// ------------------------------------------------------------------ the reply

function onTurnEvent(ev) {
  if (state === 'off') return;
  if (ev.type === 'start') { turnStop = ev.stop; return; }
  if (ev.type === 'delta') {
    botRaw += ev.text;
    $('live-bot').textContent = botRaw.replace(/```[\s\S]*?(```|$)/g, '[code on screen]').replace(/[*`#>]+/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    $('live-bot').scrollTop = $('live-bot').scrollHeight;
    ttsBuffer += ev.text;
    flushSpeech(false);
  } else if (ev.type === 'approval') {
    // Hermes waits for a tap; hand over to the chat, where the card is.
    say('Hermes needs your OK before it does that. The request is on screen.');
    close({ keepTurn: true });
  } else if (ev.type === 'tool') {
    if (state === 'thinking') setState('thinking', `Using ${(ev.tool && (ev.tool.label || ev.tool.tool)) || 'a tool'}`);
  } else if (ev.type === 'end') {
    turnStop = null;
    if (ev.approval) {
      say('Hermes needs your OK before it does that. Check the chat.');
      paused = true;
    } else if (!ev.ok && !ev.text) {
      say(ev.error || 'I could not reach Hermes.');
    }
    flushSpeech(true);
    if (!speakQueue) afterSpeech();
  }
}

// Markdown → something worth saying. Code blocks are skipped.
function speakable(s) {
  const out = [];
  for (const line of s.split('\n')) {
    if (/^\s*```/.test(line)) { inCode = !inCode; if (inCode) out.push('(code shown on screen)'); continue; }
    if (inCode) continue;
    out.push(line
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, 'a link')
      .replace(/^\s*(#{1,6}|[-*+]|\d+\.)\s+/, '')
      .replace(/[*_~>#|]+/g, ''));
  }
  return out.join('. ').replace(/\s+/g, ' ').replace(/(\.\s*){2,}/g, '. ').trim();
}

function flushSpeech(all) {
  if (!tts) return;
  // Speak whole sentences as they arrive; keep the tail until it ends.
  const re = all ? /[\s\S]+/ : /[\s\S]*?(?:[.!?;:](?=\s)|\n)/;
  for (;;) {
    const m = ttsBuffer.match(re);
    if (!m || !m[0].trim()) { if (all) ttsBuffer = ''; break; }
    ttsBuffer = ttsBuffer.slice(m[0].length);
    const text = speakable(m[0]);
    if (text && /\w/.test(text)) say(text);
    if (all) break;
  }
}

function say(text) {
  if (!tts || state === 'off') return;
  const u = new SpeechSynthesisUtterance(text);
  const name = $('live-voice').value;
  const v = tts.getVoices().find((x) => x.name === name);
  if (v) { u.voice = v; u.lang = v.lang; }
  u.rate = 1.05;
  u.onstart = () => { if (state !== 'off') setState('speaking'); };
  u.onboundary = () => { boundaryPulse = 1; };
  u.onend = u.onerror = () => {
    speakQueue = Math.max(0, speakQueue - 1);
    if (!speakQueue && !turnStop) afterSpeech();
  };
  speakQueue++;
  tts.speak(u);
}

function afterSpeech() {
  if (state === 'off') return;
  setTimeout(() => { if (state !== 'off' && !speakQueue && !turnStop) listen(); }, 250);
}

// ------------------------------------------------------------------ the orb

function resize() {
  const r = canvas.getBoundingClientRect();
  const d = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(r.width * d);
  canvas.height = Math.round(r.height * d);
}

function loop() {
  const now = performance.now();
  if (stream && rec && (state === 'listening' || state === 'hearing')) detect(now);
  draw(now);
  raf = requestAnimationFrame(loop);
}

function draw(now) {
  const w = canvas.width;
  const h = canvas.height;
  const cx = w / 2;
  const cy = h / 2;
  const base = Math.min(w, h) * 0.28;
  g.clearRect(0, 0, w, h);
  const N = 96;
  const amps = new Array(N).fill(0);
  if (analyser && (state === 'listening' || state === 'hearing')) {
    analyser.getByteFrequencyData(freq);
    for (let i = 0; i < N; i++) {
      const k = Math.floor((i < N / 2 ? i : N - i) * (freq.length * 0.5) / (N / 2));
      amps[i] = freq[k] / 255;
    }
  } else if (state === 'speaking') {
    boundaryPulse *= 0.92;
    for (let i = 0; i < N; i++) amps[i] = 0.25 + 0.2 * Math.sin(now / 180 + i * 0.35) * Math.sin(now / 470 + i * 0.12) + boundaryPulse * 0.35;
  } else {
    for (let i = 0; i < N; i++) amps[i] = 0.05 + 0.04 * Math.sin(now / 600 + i * 0.2);
  }

  // glow core
  const grad = g.createRadialGradient(cx, cy, base * 0.1, cx, cy, base * 1.6);
  grad.addColorStop(0, `${accent}55`);
  grad.addColorStop(0.55, `${accent}14`);
  grad.addColorStop(1, 'transparent');
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);

  // radial spectrum ring
  g.save();
  g.translate(cx, cy);
  g.shadowColor = accent;
  g.shadowBlur = 18;
  g.strokeStyle = accent;
  g.lineCap = 'round';
  g.lineWidth = Math.max(2, base * 0.025);
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 - Math.PI / 2;
    const len = base * (0.06 + amps[i] * 0.55);
    g.globalAlpha = 0.35 + amps[i] * 0.65;
    g.beginPath();
    g.moveTo(Math.cos(a) * base, Math.sin(a) * base);
    g.lineTo(Math.cos(a) * (base + len), Math.sin(a) * (base + len));
    g.stroke();
  }
  // inner ring, and a spinning arc while thinking
  g.globalAlpha = 0.9;
  g.lineWidth = Math.max(1.5, base * 0.012);
  g.beginPath();
  g.arc(0, 0, base * 0.86, 0, Math.PI * 2);
  g.stroke();
  if (state === 'thinking' || state === 'starting') {
    const t = now / 500;
    g.lineWidth = Math.max(3, base * 0.04);
    g.beginPath();
    g.arc(0, 0, base * 0.72, t, t + Math.PI * 0.6);
    g.stroke();
    g.beginPath();
    g.arc(0, 0, base * 0.72, t + Math.PI, t + Math.PI * 1.6);
    g.stroke();
  }
  // dotted outer ring
  g.globalAlpha = 0.5;
  g.shadowBlur = 0;
  g.fillStyle = accent;
  for (let i = 0; i < 120; i++) {
    const a = (i / 120) * Math.PI * 2 + now / 20000;
    g.beginPath();
    g.arc(Math.cos(a) * base * 1.75, Math.sin(a) * base * 1.75, Math.max(1, base * 0.008), 0, Math.PI * 2);
    g.fill();
  }
  g.restore();
}
