// Reads a Server-Sent Events stream (Hermes chat completions) and yields
// { event, data } objects. Comment lines (": keepalive") are skipped.

export async function* readSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data = [];
  const emit = function* () {
    if (data.length) yield { event: event || 'message', data: data.join('\n') };
    event = '';
    data = [];
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) > -1) {
        let line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') { yield* emit(); continue; }
        if (line.startsWith(':')) continue;
        const i = line.indexOf(':');
        const field = i === -1 ? line : line.slice(0, i);
        const val = i === -1 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'event') event = val;
        else if (field === 'data') data.push(val);
      }
    }
    buf += decoder.decode();
    if (buf.trim() && !buf.startsWith(':')) {
      const m = buf.match(/^data: ?(.*)$/m);
      if (m) data.push(m[1]);
    }
    yield* emit();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Turns raw SSE events from /api/chat into app events:
 *   { type: 'delta', text } | { type: 'tool', tool } | { type: 'approval', req } | { type: 'done' }
 */
export function interpret({ event, data }) {
  if (data === '[DONE]') return { type: 'done' };
  let obj;
  try { obj = JSON.parse(data); } catch { return null; }
  if (event === 'hermes.tool.progress') return { type: 'tool', tool: obj };
  if (event === 'approval.request') return { type: 'approval', req: obj };
  if (obj && obj.error) return { type: 'error', message: String(obj.error.message || obj.error) };
  const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
  if (!choice) return null;
  const text = choice.delta && typeof choice.delta.content === 'string' ? choice.delta.content : '';
  if (text) return { type: 'delta', text };
  if (choice.finish_reason) return { type: 'finish', reason: choice.finish_reason };
  return null;
}
