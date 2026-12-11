// Calls to this profile's own /api/* routes (same origin only). The Pages
// Function adds the Hermes key; the browser never sees it.

import { readSSE, interpret } from './sse.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function check(res) {
  if (res.ok) return res;
  // Session ended (30 days, or signed out elsewhere): back to the sign-in page.
  if (res.status === 401 && location.pathname !== '/login') location.replace('/login');
  let msg = `Request failed (${res.status})`;
  try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
  throw new ApiError(res.status, msg);
}

const opts = (extra = {}) => ({ credentials: 'same-origin', cache: 'no-store', ...extra });

export async function getMe() {
  return (await check(await fetch('/api/me', opts()))).json();
}

export async function getHealth() {
  return (await check(await fetch('/api/health', opts()))).json();
}

export async function getHistory() {
  return (await check(await fetch('/api/history', opts()))).json();
}

export async function getHistoryMessages(sessionId) {
  return (await check(await fetch(`/api/history/${encodeURIComponent(sessionId)}`, opts()))).json();
}

export async function getToday() {
  return (await check(await fetch('/api/today', opts()))).json();
}

export async function approve(runId, choice, requestId) {
  const res = await fetch('/api/approval', opts({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId, choice, requestId }),
  }));
  return (await check(res)).json();
}

export async function transcribe(blob) {
  const res = await fetch('/api/transcribe', opts({
    method: 'POST',
    headers: { 'content-type': blob.type || 'audio/webm' },
    body: blob,
  }));
  return (await check(res)).json();
}

/**
 * Streams one chat turn. Calls on(event) for each delta/tool/approval event.
 * Resolves when the stream ends; rejects with ApiError or a network error.
 */
export async function streamChat({ sessionId, message, idempotencyKey, image, signal }, on) {
  const res = await check(await fetch('/api/chat', opts({
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ sessionId, message, idempotencyKey, ...(image ? { image } : {}) }),
    signal,
  })));
  let finished = false;
  for await (const raw of readSSE(res.body)) {
    const ev = interpret(raw);
    if (!ev) continue;
    if (ev.type === 'done' || ev.type === 'finish') finished = true;
    if (ev.type === 'error') throw new ApiError(502, ev.message);
    on(ev);
  }
  if (!finished) throw new ApiError(502, 'The reply was cut off');
}

// Vault data (Tasks board, Insights) from this profile's host, through /api/vault/*.
export async function vaultGet(sub) {
  return (await check(await fetch(`/api/vault/${sub}`, opts()))).json();
}

export async function vaultPost(sub, body) {
  return (await check(await fetch(`/api/vault/${sub}`, opts({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })))).json();
}
