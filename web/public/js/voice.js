// Voice notes: record in the browser, transcribe on the server (Groq Whisper via
// /api/transcribe), and put the text in the message box to check before sending.
// Server-side transcription avoids the duplicated text Android dictation gave
// in Obsitant.

import { transcribe } from './api.js';

const MAX_MS = 5 * 60 * 1000;

export function initVoice(enabled, onText, onError) {
  const btn = document.getElementById('mic');
  if (!enabled || !navigator.mediaDevices || typeof MediaRecorder === 'undefined') return;
  btn.hidden = false;

  let rec = null;
  let chunks = [];
  let timer = 0;

  const setState = (state) => {
    btn.classList.toggle('rec', state === 'rec');
    btn.disabled = state === 'busy';
    btn.setAttribute('aria-label', state === 'rec' ? 'Stop recording' : state === 'busy' ? 'Transcribing…' : 'Record a voice note');
    btn.setAttribute('aria-pressed', String(state === 'rec'));
  };
  const sync = () => { btn.disabled = !navigator.onLine; btn.title = navigator.onLine ? '' : 'Voice notes need a connection'; };
  window.addEventListener('online', sync);
  window.addEventListener('offline', sync);
  sync();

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
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      clearTimeout(timer);
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: (rec.mimeType || 'audio/webm').split(';')[0] });
      rec = null;
      if (!blob.size) { setState('idle'); return; }
      setState('busy');
      try {
        const { text } = await transcribe(blob);
        if (text) onText(text);
        else onError('Nothing was heard in that recording.');
      } catch (err) {
        onError(err.message || 'Transcription failed.');
      } finally {
        setState('idle');
        sync();
      }
    };
    rec.start();
    setState('rec');
    timer = setTimeout(() => rec && rec.state === 'recording' && rec.stop(), MAX_MS);
  });
}
