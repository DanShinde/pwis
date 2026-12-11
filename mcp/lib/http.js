// Small HTTP helpers shared by the OAuth pages, the approvals page and the MCP endpoint.

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE, ...extra },
  });
}

const CSS = `
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#04070d;color:#e4ecf9;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:20px}
main{width:100%;max-width:640px;background:#0b111c;border:1px solid #1b2638;border-radius:14px;padding:24px}
h1{font-size:22px;margin:0 0 10px}h2{font-size:17px;margin:22px 0 8px}
p,li{color:#b8c6dc}b{color:#e4ecf9}.warn{color:#ffcf5e}.err{color:#ff6b7f}.muted{color:#71839f;font-size:14px}
label{display:block;margin:12px 0;color:#8597b2;font-size:14px}
input{display:block;width:100%;margin-top:4px;padding:10px 12px;border-radius:9px;border:1px solid #24324a;background:#060b14;color:#e4ecf9;font:inherit}
.row{display:flex;gap:10px;margin-top:16px;flex-wrap:wrap}
button{padding:10px 18px;border-radius:9px;border:0;background:#38d3ff;color:#04121a;font:600 15px system-ui,sans-serif;cursor:pointer}
button.ghost{background:transparent;color:#b8c6dc;border:1px solid #2b3a55}button.danger{background:#ff5e7a;color:#1a0409}
.card{border:1px solid #1b2638;border-radius:10px;padding:12px 14px;margin:10px 0;background:#08101b}
pre{white-space:pre-wrap;word-break:break-word;background:#060b14;padding:10px;border-radius:8px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;color:#d4def0}
table{width:100%;border-collapse:collapse;font-size:13px}td{padding:4px 6px;border-top:1px solid #162033;color:#9fb0ca;vertical-align:top}
`;

export function html(body, status = 200, extra = {}) {
  const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>PWIS connector</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;
  return new Response(doc, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
      'x-frame-options': 'DENY',
      ...NO_STORE,
      ...extra,
    },
  });
}

export function page(title, message, status = 200) {
  return html(`<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`, status);
}

/** Node http.IncomingMessage -> WHATWG Request (body capped). */
export async function toRequest(req, base, maxBytes = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v != null) headers.set(k, v);
  }
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
  return new Request(new URL(req.url, base), { method: req.method, headers, body });
}

/** WHATWG Response -> Node http.ServerResponse. */
export async function sendResponse(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => {
    if (k === 'set-cookie') return;
    headers[k] = v;
  });
  const cookies = response.headers.getSetCookie?.() || [];
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
}
