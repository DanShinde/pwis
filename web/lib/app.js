// Request handler for ONE profile's web app (work or personal).
// Used by the Cloudflare Pages middleware (functions/_middleware.js) and by the
// local dev server (dev/server.mjs), so both run the same code.
//
// Every request is signed in first, static files included (only the sign-in and
// setup pages and their assets are public). /api/* routes talk only to THIS
// profile's Hermes, with a key that never reaches the browser.

import { AuthError, COOKIE, login, readSession } from './auth.js';
import { normaliseJobs, normaliseMessages, normaliseSessions } from './hermes-data.js';

const PROFILES = {
  work: { name: 'PWIS Work', short: 'Work', color: '#38d3ff' },
  personal: { name: 'PWIS Personal', short: 'Personal', color: '#ff5ea3' },
};

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const IDEM_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const RUN_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const APPROVAL_CHOICES = new Set(['once', 'session', 'deny']);
const MAX_MESSAGE_CHARS = 16000;
// One photo per turn, compressed in the browser (<= 1600 px JPEG); ~4 MB of base64 is plenty.
const MAX_IMAGE_CHARS = 4_000_000;
const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const GROQ_DEFAULT = 'https://api.groq.com/openai/v1';

const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
};

function withSecurityHeaders(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function errorPage(status, message, profile) {
  const title = profile ? PROFILES[profile].name : 'PWIS';
  const body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#04070d;color:#e4ecf9;font:16px/1.5 system-ui,sans-serif;padding:24px;text-align:center"><div><h1 style="font-size:24px;margin:0 0 8px">${title}</h1><p style="color:#8597b2;margin:0">${message}</p></div></body></html>`;
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

export function profileOf(env) {
  const p = String(env.PWIS_PROFILE || '');
  return Object.hasOwn(PROFILES, p) ? p : null;
}

function hermesBase(env) {
  const url = String(env.HERMES_URL || '').replace(/\/+$/, '');
  return /^https?:\/\//.test(url) && env.HERMES_API_KEY ? url : null;
}

// Only this profile's Hermes key. Nothing from the browser request (cookies,
// session) is forwarded. HERMES_URL is the host's Caddy HTTPS address.
function hermesHeaders(env, extra = {}) {
  return { authorization: `Bearer ${env.HERMES_API_KEY}`, ...extra };
}

async function timed(fetchImpl, url, init, ms) {
  const t0 = Date.now();
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) });
    return { res, ms: Date.now() - t0 };
  } catch (err) {
    return { err, ms: Date.now() - t0 };
  }
}

// ---------------------------------------------------------------- routes

function manifest(profile) {
  const p = PROFILES[profile];
  return {
    name: p.name,
    short_name: p.name,
    description: `Your ${p.short.toLowerCase()} assistant`,
    id: `/?profile=${profile}`,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#04070d',
    theme_color: '#04070d',
    icons: [
      { src: `/icons/${profile}-192.png`, sizes: '192x192', type: 'image/png' },
      { src: `/icons/${profile}-512.png`, sizes: '512x512', type: 'image/png' },
      { src: `/icons/${profile}-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    // "Share to PWIS" from other apps (Android): opens a new chat with the shared
    // text or link in the message box, ready to send or edit.
    share_target: {
      action: '/',
      method: 'GET',
      params: { title: 'share_title', text: 'share_text', url: 'share_url' },
    },
    shortcuts: [
      { name: 'Tasks', url: '/#/tasks' },
      { name: 'Insights', url: '/#/insights' },
      { name: 'New chat', url: '/#/chat/new' },
    ],
  };
}

function me(env, profile, session) {
  const other = String(env.OTHER_PROFILE_URL || '');
  return json({
    profile,
    name: PROFILES[profile].name,
    sessionExpires: session.exp ? new Date(session.exp).toISOString() : null,
    otherProfileUrl: /^https?:\/\//.test(other) ? other : null,
    voice: Boolean(env.GROQ_API_KEY),
    model: String(env.HERMES_MODEL_LABEL || 'Nemotron 3.5 Super VL'),
    hermesConfigured: Boolean(hermesBase(env)),
  });
}

async function chat(request, env, fetchImpl) {
  const base = hermesBase(env);
  if (!base) return json({ error: 'Hermes is not configured for this profile yet' }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Expected JSON' }, 400);
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const sessionId = String(body.sessionId || '');
  const idem = String(body.idempotencyKey || '');
  if (!message) return json({ error: 'Empty message' }, 400);
  if (message.length > MAX_MESSAGE_CHARS) return json({ error: 'Message is too long' }, 413);
  if (!SESSION_ID_RE.test(sessionId)) return json({ error: 'Bad session id' }, 400);
  if (idem && !IDEM_RE.test(idem)) return json({ error: 'Bad idempotency key' }, 400);
  const image = body.image == null || body.image === '' ? '' : String(body.image);
  if (image.length > MAX_IMAGE_CHARS) return json({ error: 'Photo is too large' }, 413);
  if (image && !IMAGE_RE.test(image)) return json({ error: 'Bad photo' }, 400);

  const headers = hermesHeaders(env, {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'x-hermes-session-id': sessionId,
  });
  if (idem) headers['idempotency-key'] = idem;

  let upstream;
  try {
    upstream = await fetchImpl(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      // With X-Hermes-Session-Id, Hermes keeps the history; send only the new turn.
      body: JSON.stringify({
        model: String(env.HERMES_MODEL || 'hermes-agent'),
        stream: true,
        messages: [{
          role: 'user',
          // A photo goes as an OpenAI-style image part; Hermes hands the pixels to the
          // vision model and keeps the file so a capture can copy it into the vault.
          content: image ? [{ type: 'text', text: message }, { type: 'image_url', image_url: { url: image } }] : message,
        }],
      }),
      signal: request.signal,
    });
  } catch {
    return json({ error: 'Hermes is unreachable' }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    const status = upstream.status === 409 ? 409 : upstream.status === 429 ? 429 : 502;
    const msg =
      status === 409 ? 'This chat belongs to another Hermes surface; start a new chat'
      : status === 429 ? 'Hermes is busy or out of quota; try again shortly'
      : `Hermes answered ${upstream.status}`;
    return json({ error: msg }, status);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  });
}

// Answers an approval.request that Hermes sent in the chat stream
// (POST /v1/runs/{run_id}/approval). "always" is not offered from the web app.
async function approval(request, env, fetchImpl) {
  const base = hermesBase(env);
  if (!base) return json({ error: 'Hermes is not configured for this profile yet' }, 503);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Expected JSON' }, 400);
  }
  const runId = String(body.runId || '');
  const choice = String(body.choice || '');
  const requestId = body.requestId == null ? '' : String(body.requestId);
  if (!RUN_ID_RE.test(runId)) return json({ error: 'Bad run id' }, 400);
  if (!APPROVAL_CHOICES.has(choice)) return json({ error: 'Bad choice' }, 400);
  if (requestId.length > 256) return json({ error: 'Bad request id' }, 400);
  let res;
  try {
    res = await fetchImpl(`${base}/v1/runs/${encodeURIComponent(runId)}/approval`, {
      method: 'POST',
      headers: hermesHeaders(env, { 'content-type': 'application/json', accept: 'application/json' }),
      body: JSON.stringify(requestId ? { choice, request_id: requestId } : { choice }),
    });
  } catch {
    return json({ error: 'Hermes is unreachable' }, 502);
  }
  if (res.status === 409) return json({ error: 'That request already ended' }, 409);
  if (!res.ok) return json({ error: `Hermes answered ${res.status}` }, 502);
  return json({ ok: true, choice });
}

function summariseReadiness(detail) {
  const checks = detail && detail.readiness && detail.readiness.checks;
  if (!checks || typeof checks !== 'object') return [];
  const entries = Array.isArray(checks)
    ? checks.map((c, i) => [c.name || c.id || `check ${i + 1}`, c])
    : Object.entries(checks);
  return entries.slice(0, 20).map(([name, c]) => {
    const raw = typeof c === 'object' && c !== null ? c.status ?? c.state ?? (c.ok === false ? 'fail' : c.ok === true ? 'ok' : '') : c;
    const s = String(raw).toLowerCase();
    const state = ['ok', 'pass', 'healthy', 'ready', 'true', 'up'].includes(s) ? 'ok'
      : ['fail', 'error', 'down', 'false', 'unhealthy'].includes(s) ? 'fail' : 'warn';
    return { name: String(name).replace(/_/g, ' '), state, detail: s || 'unknown' };
  });
}

async function health(env, profile, fetchImpl) {
  const checks = [{ name: 'Web app', state: 'ok', detail: `${PROFILES[profile].name}, signed in` }];
  const base = hermesBase(env);
  if (!base) {
    checks.push({ name: 'Hermes API', state: 'fail', detail: 'HERMES_URL / HERMES_API_KEY not set' });
    return json({ profile, checkedAt: new Date().toISOString(), overall: 'down', checks });
  }

  const auth = { headers: hermesHeaders(env, { accept: 'application/json' }) };
  // /health on the host is Caddy's own answer; /v1/health is Hermes itself.
  const [basic, detailed, models] = await Promise.all([
    timed(fetchImpl, `${base}/v1/health`, auth, 8000),
    timed(fetchImpl, `${base}/health/detailed`, auth, 8000),
    timed(fetchImpl, `${base}/v1/models`, auth, 8000),
  ]);

  const up = basic.res && basic.res.ok;
  checks.push({
    name: 'Hermes API',
    state: up ? 'ok' : 'fail',
    detail: up ? `reachable in ${basic.ms} ms` : basic.res ? `answered ${basic.res.status}` : 'unreachable',
    ms: basic.ms,
  });

  if (detailed.res && detailed.res.ok) {
    let body = null;
    try { body = await detailed.res.json(); } catch { /* ignore */ }
    const status = String((body && body.status) || 'unknown').toLowerCase();
    checks.push({
      name: 'Hermes readiness',
      state: ['ok', 'ready', 'healthy'].includes(status) ? 'ok' : 'warn',
      detail: status,
    });
    checks.push(...summariseReadiness(body));
  } else if (up) {
    checks.push({ name: 'Hermes readiness', state: 'warn', detail: detailed.res ? `answered ${detailed.res.status}` : 'no answer' });
  }

  if (models.res && models.res.ok) {
    let ids = [];
    try { ids = ((await models.res.json()).data || []).map((m) => String(m.id)).slice(0, 5); } catch { /* ignore */ }
    checks.push({ name: 'Agent model', state: 'ok', detail: ids.join(', ') || 'listed' });
  } else if (up) {
    checks.push({ name: 'Agent model', state: 'warn', detail: models.res ? `answered ${models.res.status}` : 'no answer' });
  }

  checks.push({
    name: 'Voice notes',
    state: env.GROQ_API_KEY ? 'ok' : 'warn',
    detail: env.GROQ_API_KEY ? 'Groq Whisper' : 'GROQ_API_KEY not set; mic hidden',
  });

  const overall = checks.some((c) => c.state === 'fail') ? (up ? 'degraded' : 'down')
    : checks.some((c) => c.state === 'warn') ? 'degraded' : 'ok';
  return json({ profile, checkedAt: new Date().toISOString(), overall, checks });
}

// Read-only views of this profile's Hermes: its session list, one session's
// transcript, and its scheduled jobs. GET only; nothing is written.
async function hermesGet(env, fetchImpl, path, ms = 10000) {
  const base = hermesBase(env);
  if (!base) return { error: json({ error: 'Hermes is not configured for this profile yet' }, 503) };
  const { res } = await timed(fetchImpl, `${base}${path}`, { headers: hermesHeaders(env, { accept: 'application/json' }) }, ms);
  if (!res) return { error: json({ error: 'Hermes is unreachable' }, 502) };
  if (res.status === 404) return { error: json({ error: 'Not found on Hermes' }, 404), status: 404 };
  if (!res.ok) return { error: json({ error: `Hermes answered ${res.status}` }, 502), status: res.status };
  try {
    return { body: await res.json() };
  } catch {
    return { error: json({ error: 'Hermes sent something unexpected' }, 502) };
  }
}

async function history(env, fetchImpl) {
  const r = await hermesGet(env, fetchImpl, '/api/sessions?limit=60');
  if (r.error) return r.error;
  return json({ sessions: normaliseSessions(r.body) });
}

async function historyMessages(env, fetchImpl, id) {
  if (!SESSION_ID_RE.test(id)) return json({ error: 'Bad session id' }, 400);
  const r = await hermesGet(env, fetchImpl, `/api/sessions/${encodeURIComponent(id)}/messages`);
  if (r.error) return r.error;
  return json({ id, messages: normaliseMessages(r.body) });
}

// Vault data for the Tasks board and Insights, from this profile's connector on
// the host (/webapi/*, same Caddy address, same Hermes key). Only these routes
// are forwarded, and nothing from the browser but the JSON body.
const VAULT_ROUTES = new Set([
  'GET tasks', 'POST tasks/done', 'POST tasks/snooze', 'GET metrics', 'POST mood',
  'GET onthisday', 'GET links', 'POST links',
]);

async function vaultApi(request, env, fetchImpl, sub) {
  if (!VAULT_ROUTES.has(`${request.method} ${sub}`)) return json({ error: 'Not found' }, 404);
  const base = hermesBase(env);
  if (!base) return json({ error: 'This profile is not connected to its host yet' }, 503);
  let body;
  if (request.method === 'POST') {
    body = await request.text();
    if (body.length > 16000) return json({ error: 'Too large' }, 413);
    try { JSON.parse(body); } catch { return json({ error: 'Expected JSON' }, 400); }
  }
  const { res, err } = await timed(fetchImpl, `${base}/webapi/${sub}`, {
    method: request.method,
    headers: hermesHeaders(env, body ? { 'content-type': 'application/json' } : {}),
    ...(body ? { body } : {}),
  }, request.method === 'POST' ? 60000 : 30000);
  if (err) return json({ error: 'The vault service is unreachable' }, 502);
  const data = await res.json().catch(() => null);
  if (res.ok && data) return json(data);
  // The host's own messages for these are written for Dan; anything else is generic.
  if ([400, 404, 409, 413, 422].includes(res.status) && data && typeof data.error === 'string') {
    return json({ error: data.error.slice(0, 300) }, res.status === 404 && /not found$/.test(data.error) ? 502 : res.status);
  }
  return json({ error: res.status === 401 || res.status === 502 ? 'The vault service is not set up on the host yet' : `The vault service answered ${res.status}` }, 502);
}

// The work profile's Today panel: what Hermes has scheduled and which chats
// moved today. Each half fails on its own so one bad route doesn't blank both.
async function today(env, profile, fetchImpl) {
  if (profile !== 'work') return json({ error: 'Today is part of the work profile' }, 404);
  const [jobs, sessions] = await Promise.all([
    hermesGet(env, fetchImpl, '/api/jobs', 8000),
    hermesGet(env, fetchImpl, '/api/sessions?limit=60', 8000),
  ]);
  return json({
    checkedAt: new Date().toISOString(),
    jobs: jobs.error ? null : normaliseJobs(jobs.body),
    jobsError: jobs.error ? (jobs.status === 404 ? 'Hermes has no jobs API' : 'Could not load jobs') : null,
    sessions: sessions.error ? null : normaliseSessions(sessions.body),
  });
}

async function transcribe(request, env, fetchImpl) {
  if (!env.GROQ_API_KEY) return json({ error: 'Voice notes are not set up' }, 503);
  const type = (request.headers.get('content-type') || '').split(';')[0].trim();
  if (!type.startsWith('audio/')) return json({ error: 'Expected audio' }, 415);
  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return json({ error: 'Empty recording' }, 400);
  if (buf.byteLength > MAX_AUDIO_BYTES) return json({ error: 'Recording is too long' }, 413);

  const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : type.includes('wav') ? 'wav' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([buf], { type }), `voice.${ext}`);
  form.append('model', 'whisper-large-v3-turbo');
  form.append('response_format', 'json');
  const base = String(env.GROQ_BASE_URL || GROQ_DEFAULT).replace(/\/+$/, '');
  let res;
  try {
    res = await fetchImpl(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: form,
    });
  } catch {
    return json({ error: 'Transcription service unreachable' }, 502);
  }
  if (!res.ok) return json({ error: `Transcription failed (${res.status})` }, 502);
  const out = await res.json().catch(() => ({}));
  return json({ text: String(out.text || '').trim() });
}

// ---------------------------------------------------------------- entry

/**
 * @param {Request} request
 * @param {object} env  this profile's settings (see web/README.md)
 * @param {() => Promise<Response>} serveStatic  serves files from web/public
 * @param {{ fetchImpl?: typeof fetch, devUser?: string }} opts
 *   devUser is ONLY passed by dev/server.mjs; Pages never sets it.
 */
const PUBLIC_PATHS = new Set([
  '/login', '/setup', '/login.html', '/setup.html', '/css/app.css', '/js/login.js', '/js/setup.js', '/js/otp.js', '/icons/icon.svg',
]);

function redirect(location, extra = {}) {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store', ...extra } });
}

/**
 * @param {Request} request
 * @param {object} env  this profile's settings (see web/README.md)
 * @param {() => Promise<Response>} serveStatic  serves the requested file from web/public
 * @param {{ fetchImpl?: typeof fetch, devUser?: boolean }} opts
 *   devUser is ONLY passed by dev/server.mjs; Pages never sets it.
 */
export async function handleRequest(request, env, serveStatic, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const url = new URL(request.url);
  const profile = profileOf(env);
  const isApi = url.pathname.startsWith('/api/');
  const route = `${request.method} ${url.pathname}`;

  if (!profile) {
    return withSecurityHeaders(isApi ? json({ error: 'PWIS_PROFILE is not set' }, 503) : errorPage(503, 'This app is not configured yet (PWIS_PROFILE).', null));
  }

  // Writes only from this app's own pages: same origin, and JSON or audio bodies
  // (a cross-site form can send neither without a CORS preflight, which we never grant).
  if (isApi && request.method !== 'GET' && request.method !== 'HEAD') {
    const origin = request.headers.get('origin');
    const site = request.headers.get('sec-fetch-site');
    const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if ((origin && origin !== url.origin) || (site && site !== 'same-origin') ||
        !(type === 'application/json' || type.startsWith('audio/'))) {
      return withSecurityHeaders(json({ error: 'Cross-site request refused' }, 403));
    }
  }

  // ---- public: sign-in, setup and what they need
  if (route === 'GET /api/public') {
    return withSecurityHeaders(json({ profile, name: PROFILES[profile].name }));
  }
  if (route === 'POST /api/login') {
    let body = {};
    try { body = await request.json(); } catch { /* empty */ }
    try {
      const cookie = await login(env, profile, body);
      return withSecurityHeaders(json({ ok: true }, 200, { 'set-cookie': cookie }));
    } catch (err) {
      const status = err instanceof AuthError ? err.status : 500;
      return withSecurityHeaders(json({ error: err instanceof AuthError ? err.message : 'Sign-in failed' }, status));
    }
  }
  if (route === 'POST /api/logout') {
    return withSecurityHeaders(json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` }));
  }
  if (request.method === 'GET' && (url.pathname === '/login' || url.pathname === '/setup')) {
    return withSecurityHeaders(await serveStatic()); // Pages serves login.html at /login
  }
  if (request.method === 'GET' && PUBLIC_PATHS.has(url.pathname)) {
    return withSecurityHeaders(await serveStatic());
  }

  // ---- everything else needs a session for THIS profile
  let session;
  if (opts.devUser) {
    session = { profile, exp: 0 };
  } else {
    try {
      session = await readSession(request, env, profile);
    } catch (err) {
      const msg = err instanceof AuthError ? err.message : 'Sign-in is unavailable';
      return withSecurityHeaders(isApi ? json({ error: msg }, 503) : errorPage(503, `${msg}. See /setup.`, profile));
    }
    if (!session) {
      if (isApi) return withSecurityHeaders(json({ error: 'Not signed in' }, 401));
      const accept = request.headers.get('accept') || '';
      if (request.method === 'GET' && (request.mode === 'navigate' || accept.includes('text/html') || url.pathname === '/')) {
        return withSecurityHeaders(redirect('/login'));
      }
      return withSecurityHeaders(new Response('Not signed in', { status: 401, headers: { 'cache-control': 'no-store' } }));
    }
  }

  let res;
  if (route === 'GET /manifest.webmanifest') {
    res = new Response(JSON.stringify(manifest(profile)), {
      headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' },
    });
  } else if (route === 'GET /api/me') {
    res = me(env, profile, session);
  } else if (route === 'POST /api/chat') {
    res = await chat(request, env, fetchImpl);
  } else if (route === 'POST /api/approval') {
    res = await approval(request, env, fetchImpl);
  } else if (route === 'GET /api/health') {
    res = await health(env, profile, fetchImpl);
  } else if (route === 'GET /api/history') {
    res = await history(env, fetchImpl);
  } else if (request.method === 'GET' && url.pathname.startsWith('/api/history/')) {
    res = await historyMessages(env, fetchImpl, decodeURIComponent(url.pathname.slice('/api/history/'.length)));
  } else if (route === 'GET /api/today') {
    res = await today(env, profile, fetchImpl);
  } else if (url.pathname.startsWith('/api/vault/')) {
    res = await vaultApi(request, env, fetchImpl, url.pathname.slice('/api/vault/'.length));
  } else if (route === 'POST /api/transcribe') {
    res = await transcribe(request, env, fetchImpl);
  } else if (isApi) {
    res = json({ error: 'Not found' }, 404);
  } else {
    res = await serveStatic();
  }
  return withSecurityHeaders(res);
}
