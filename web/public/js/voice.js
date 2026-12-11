// Voice notes: record in the browser, transcribe on the server (Groq Whisper via
// /api/transcribe), and put the text in the message box to check before sending.
// Server-side transcription avoids the duplicated text Android dictation gave
// in Obsitant.
//
// Offline (or if the upload fails on the network), the recording waits in
// IndexedDB (voicequeue.js) and is transcribed once the connection is back.
// The text then waits in the strip above the message box until you use it.

import { transcribe } from './api.js';
import * as vq from './voicequeue.js';

const MAX_MS = 5 * 60 * 1000;
const BARS = 28;

let onText = () => {};
let onError = () => {};
let processing = false;

const fmt = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function initVoice(enabled, textCb, errorCb) {
  const btn = document.getElementById('mic');
  if (!enabled || !navigator.mediaDevices || typeof MediaRecorder === 'undefined') return;
  onText = textCb;
  onError = errorCb;
  btn.hidden = false;
  const bar = document.getElementById('rec-bar');
  const time = bar.querySelector('.rec-time');
  const wave = bar.querySelector('.rec-wave');
  wave.replaceChildren(...Array.from({ length: BARS }, () => document.createElement('i')));
  const canQueue = vq.available();

  let rec = null;
  let chunks = [];
  let timer = 0;
  let started = 0;
  let raf = 0;
  let audioCtx = null;
  let cancelled = false;

  const setState = (state) => {
    btn.classList.toggle('rec', state === 'rec');
    btn.disabled = state === 'busy';
    btn.setAttribute('aria-label', state === 'rec' ? 'Stop recording' : state === 'busy' ? 'Transcribing…' : 'Record a voice note');
    btn.setAttribute('aria-pressed', String(state === 'rec'));
    bar.hidden = state !== 'rec';
    document.getElementById('composer').classList.toggle('recording', state === 'rec');
  };
  const sync = () => {
    // Offline the mic still works when the note can wait in IndexedDB.
    btn.disabled = !navigator.onLine && !canQueue;
    btn.title = navigator.onLine ? '' : canQueue ? 'Recorded offline: transcribed when you are back online' : 'Voice notes need a connection';
  };
  window.addEventListener('online', () => { sync(); processQueue(); });
  window.addEventListener('offline', sync);
  sync();

  const meter = (stream) => {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const an = audioCtx.createAnalyser();
      an.fftSize = 64;
      audioCtx.createMediaStreamSource(stream).connect(an);
      const data = new Uint8Array(an.frequencyBinCount);
      const bars = [...wave.children];
      const draw = () => {
        an.getByteFrequencyData(data);
        bars.forEach((b, i) => { b.style.transform = `scaleY(${0.12 + (data[(i % data.length)] / 255) * 0.88})`; });
        time.textContent = fmt(Date.now() - started);
        raf = requestAnimationFrame(draw);
      };
      draw();
    } catch {
      const tick = () => { time.textContent = fmt(Date.now() - started); raf = requestAnimationFrame(tick); };
      tick();
    }
  };

  bar.querySelector('.rec-cancel').addEventListener('click', () => {
    cancelled = true;
    if (rec && rec.state === 'recording') rec.stop();
  });

  btn.addEventListener('click', async () => {
    if (rec && rec.state === 'recording') { rec.stop(); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      onError('Microphone permission was refused.');
      return;
    }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    chunks = [];
    cancelled = false;
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      clearTimeout(timer);
      cancelAnimationFrame(raf);
      audioCtx?.close().catch(() => {});
      audioCtx = null;
      stream.getTracks().forEach((t) => t.stop());
      const ms = Date.now() - started;
      const blob = new Blob(chunks, { type: (rec.mimeType || 'audio/webm').split(';')[0] });
      rec = null;
      setState('idle');
      if (cancelled || !blob.size) { sync(); return; }

      if (!navigator.onLine && canQueue) {
        await queue(blob, ms);
        sync();
        return;
      }
      setState('busy');
      try {
        const { text } = await transcribe(blob);
        if (text) onText(text);
        else onError('Nothing was heard in that recording.');
      } catch (err) {
        // A network failure (not a server refusal): keep the audio for later.
        if (err instanceof TypeError && canQueue) await queue(blob, ms);
        else onError(err.message || 'Transcription failed.');
      } finally {
        setState('idle');
        sync();
      }
    };
    rec.start();
    started = Date.now();
    setState('rec');
    meter(stream);
    timer = setTimeout(() => rec && rec.state === 'recording' && rec.stop(), MAX_MS);
  });

  renderQueue();
  if (navigator.onLine) processQueue();
}

async function queue(blob, ms) {
  try {
    await vq.add(blob, ms);
  } catch (err) {
    onError(err.message || 'Could not keep that voice note.');
  }
  renderQueue();
}

async function processQueue() {
  if (processing || !navigator.onLine || !vq.available()) return;
  processing = true;
  try {
    for (const n of await vq.list()) {
      if (n.status === 'ready' || !n.blob) continue;
      if (!navigator.onLine) break;
      await vq.update(n.id, { status: 'transcribing' });
      renderQueue();
      try {
        const { text } = await transcribe(n.blob);
        if (text) await vq.update(n.id, { status: 'ready', text });
        else await vq.update(n.id, { status: 'failed', error: 'Nothing was heard' });
      } catch (err) {
        await vq.update(n.id, { status: err instanceof TypeError ? 'waiting' : 'failed', error: err.message || 'Transcription failed' });
        if (err instanceof TypeError) break;
      }
      renderQueue();
    }
  } finally {
    processing = false;
    renderQueue();
  }
}

const LABEL = { waiting: 'Waiting for a connection', transcribing: 'Transcribing…', failed: 'Could not transcribe' };

async function renderQueue() {
  const box = document.getElementById('voice-queue');
  if (!box || !vq.available()) return;
  let notes = [];
  try { notes = await vq.list(); } catch { /* storage blocked */ }
  box.hidden = !notes.length;
  box.replaceChildren(...notes.map((n) => {
    const row = document.createElement('div');
    row.className = `vnote ${n.status}`;
    const icon = document.createElement('span');
    icon.className = 'vicon';
    icon.setAttribute('aria-hidden', 'true');
    const body = document.createElement('div');
    body.className = 'vbody';
    const head = document.createElement('b');
    head.textContent = `Voice note · ${fmt(n.ms)} · ${new Date(n.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    const sub = document.createElement('span');
    sub.textContent = n.status === 'ready' ? n.text : n.status === 'failed' ? `${LABEL.failed}${n.error ? `: ${n.error}` : ''}` : LABEL[n.status] || '';
    body.append(head, sub);
    row.append(icon, body);
    const acts = document.createElement('div');
    acts.className = 'vacts';
    if (n.status === 'ready') {
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'use';
      use.textContent = 'Use';
      use.addEventListener('click', async () => { onText(n.text); await vq.remove(n.id); renderQueue(); });
      acts.append(use);
    }
    if (n.status === 'failed' && n.blob) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Retry';
      retry.addEventListener('click', async () => { await vq.update(n.id, { status: 'waiting' }); processQueue(); });
      acts.append(retry);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = 'Discard';
    del.setAttribute('aria-label', 'Discard this voice note');
    del.addEventListener('click', async () => { await vq.remove(n.id); renderQueue(); });
    acts.append(del);
    row.append(acts);
    return row;
  }));
}
