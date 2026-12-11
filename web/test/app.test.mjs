import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../lib/app.js';
import { hashPassword, makeSession, resetLoginState, totpAt, COOKIE } from '../lib/auth.js';

const env = {
  PWIS_PROFILE: 'work', HERMES_URL: 'https://hermes-work.example.com', HERMES_API_KEY: 'k-work',
  OTHER_PROFILE_URL: 'https://personal.example.com',
};
const staticOk = async () => new Response('<html>shell</html>', { headers: { 'content-type': 'text/html' } });
const ORIGIN = 'https://work.example.com';

function call(path, { method = 'GET', body, headers = {}, e = env, fetchImpl, devUser = true } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers['content-type'] ??= 'application/json';
    init.headers.origin ??= ORIGIN;
  }
  return handleRequest(new Request(ORIGIN + path, init), e, staticOk, { devUser, fetchImpl });
}

test('no profile configured: everything 503', async () => {
  const res = await call('/', { e: { ...env, PWIS_PROFILE: 'both' } });
  assert.equal(res.status, 503);
});

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
async function authEnv() {
  return { ...env, WEB_PASSWORD_HASH: await hashPassword('pw-for-tests-123'), WEB_TOTP_SECRET: SECRET, WEB_SESSION_SECRET: 's'.repeat(40) };
}

test('fail-closed: no sign-in secrets means nothing is served', async () => {
  const res = await call('/', { devUser: false });
  assert.equal(res.status, 503);
  assert.equal((await call('/api/me', { devUser: false })).status, 503);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('signed out: pages redirect to /login, api says 401, login page is public', async () => {
  const e = await authEnv();
  const home = await call('/', { devUser: false, e, headers: { accept: 'text/html' } });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/login');
  assert.equal((await call('/api/me', { devUser: false, e })).status, 401);
  assert.equal((await call('/js/chat.js', { devUser: false, e })).status, 401);
  assert.equal((await call('/login', { devUser: false, e })).status, 200);
  assert.equal((await call('/js/otp.js', { devUser: false, e })).status, 200);
  assert.deepEqual(await (await call('/api/public', { devUser: false, e })).json(), { profile: 'work', name: 'PWIS Work' });
});

test('sign in with password + code, then the session cookie opens the app', async () => {
  resetLoginState();
  const e = await authEnv();
  const code = await totpAt(SECRET, Math.floor(Date.now() / 30000));
  const bad = await call('/api/login', { method: 'POST', devUser: false, e, body: { password: 'nope', code } });
  assert.equal(bad.status, 401);
  const ok = await call('/api/login', { method: 'POST', devUser: false, e, body: { password: 'pw-for-tests-123', code } });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  const me = await call('/api/me', { devUser: false, e, headers: { cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).profile, 'work');
  // A work session is no good on the personal app, even with the same secret.
  assert.equal((await call('/api/me', { devUser: false, e: { ...e, PWIS_PROFILE: 'personal' }, headers: { cookie } })).status, 401);
  const out = await call('/api/logout', { method: 'POST', devUser: false, e, body: {} });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
});

test('login from another site is refused', async () => {
  const e = await authEnv();
  const r = await call('/api/login', { method: 'POST', devUser: false, e, body: { password: 'x', code: '1' }, headers: { origin: 'https://evil.com' } });
  assert.equal(r.status, 403);
});

test('a session signed with another profile secret is refused', async () => {
  const e = await authEnv();
  const other = await makeSession({ WEB_SESSION_SECRET: 'p'.repeat(40) }, 'work');
  assert.equal((await call('/api/me', { devUser: false, e, headers: { cookie: `${COOKIE}=${other}` } })).status, 401);
});

test('static files get security headers', async () => {
  const res = await call('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /connect-src 'self'/);
});

test('/api/me never exposes the Hermes key', async () => {
  const res = await call('/api/me');
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!text.includes('k-work'));
  const me = JSON.parse(text);
  assert.equal(me.profile, 'work');
  assert.equal(me.otherProfileUrl, 'https://personal.example.com');
  assert.equal(me.voice, false);
});

test('manifest is per profile', async () => {
  const m = await (await call('/manifest.webmanifest', { e: { ...env, PWIS_PROFILE: 'personal' } })).json();
  assert.equal(m.name, 'PWIS Personal');
  assert.match(m.icons[0].src, /personal-192/);
  assert.deepEqual(m.share_target.params, { title: 'share_title', text: 'share_text', url: 'share_url' });
  assert.equal(m.share_target.method, 'GET');
});

test('vault routes: allowlisted, this host only, key server-side, errors mapped', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/webapi/tasks/done')) return new Response(JSON.stringify({ error: 'That task changed since the list was loaded. Refresh and try again.' }), { status: 409 });
    if (url.endsWith('/webapi/links')) return new Response('{"error":"unauthorised"}', { status: 401 });
    return new Response(JSON.stringify({ today: '2026-12-11', tasks: [] }));
  };
  const ok = await call('/api/vault/tasks', { fetchImpl });
  assert.equal(ok.status, 200);
  assert.equal(seen[0].url, 'https://hermes-work.example.com/webapi/tasks');
  assert.equal(seen[0].init.headers.authorization, 'Bearer k-work');
  assert.equal(seen[0].init.method, 'GET');
  const done = await call('/api/vault/tasks/done', { method: 'POST', body: { path: 'a.md', line: 1, text: 'x' }, fetchImpl });
  assert.equal(done.status, 409);
  assert.match((await done.json()).error, /changed since/);
  assert.deepEqual(JSON.parse(seen[1].init.body), { path: 'a.md', line: 1, text: 'x' });
  assert.equal((await call('/api/vault/links', { fetchImpl })).status, 502);
  const before = seen.length;
  for (const [m, p] of [['GET', '/api/vault/tasks/done'], ['POST', '/api/vault/metrics'], ['GET', '/api/vault/../mcp'], ['GET', '/api/vault/proposals']]) {
    assert.equal((await call(p, { method: m, body: m === 'POST' ? {} : undefined, fetchImpl })).status, 404, `${m} ${p}`);
  }
  assert.equal(seen.length, before, 'nothing off the list reaches the host');
  assert.equal((await call('/api/vault/mood', { method: 'POST', body: { score: 3 }, headers: { origin: 'https://evil.com' }, fetchImpl })).status, 403);
});

test('chat forwards only to this profile, with only server-side credentials', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const res = await call('/api/chat', {
    method: 'POST', fetchImpl,
    headers: { cookie: '__Host-pwis_session=secret-session' },
    body: { sessionId: 'pwis-web-abc12345', message: ' hello ', idempotencyKey: 'idem-12345678' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(seen.url, 'https://hermes-work.example.com/v1/chat/completions');
  const h = seen.init.headers;
  assert.equal(h.authorization, 'Bearer k-work');
  assert.equal(h['x-hermes-session-id'], 'pwis-web-abc12345');
  assert.equal(h['idempotency-key'], 'idem-12345678');
  assert.deepEqual(Object.keys(h).sort(), ['accept', 'authorization', 'content-type', 'idempotency-key', 'x-hermes-session-id']);
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hello' }]);
  assert.equal(body.stream, true);
  assert.match(await res.text(), /\[DONE\]/);
});

test('chat sends one photo as an image part', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const image = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  const res = await call('/api/chat', {
    method: 'POST', fetchImpl,
    body: { sessionId: 'pwis-web-abc12345', message: 'Log this photo.', image },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(seen.init.body).messages, [{
    role: 'user',
    content: [{ type: 'text', text: 'Log this photo.' }, { type: 'image_url', image_url: { url: image } }],
  }]);
  const never = async () => { throw new Error('must not be called'); };
  const base = { sessionId: 'pwis-web-abc12345', message: 'x' };
  for (const bad of ['https://evil.com/x.jpg', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/jpeg;base64,<script>', 'data:text/html;base64,AAAA']) {
    assert.equal((await call('/api/chat', { method: 'POST', body: { ...base, image: bad }, fetchImpl: never })).status, 400, bad);
  }
  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(4_000_000);
  assert.equal((await call('/api/chat', { method: 'POST', body: { ...base, image: huge }, fetchImpl: never })).status, 413);
});

test('chat input validation', async () => {
  const fetchImpl = async () => { throw new Error('must not be called'); };
  const bad = [
    { sessionId: 'short', message: 'x' },
    { sessionId: '../../etc/passwd-x', message: 'x' },
    { sessionId: 'pwis-web-abc12345', message: '   ' },
    { sessionId: 'pwis-web-abc12345', message: 'x', idempotencyKey: 'bad key!' },
  ];
  for (const body of bad) assert.equal((await call('/api/chat', { method: 'POST', body, fetchImpl })).status, 400);
  assert.equal((await call('/api/chat', { method: 'POST', body: { sessionId: 'pwis-web-abc12345', message: 'x'.repeat(16001) }, fetchImpl })).status, 413);
});

test('cross-site writes are refused', async () => {
  const fetchImpl = async () => { throw new Error('must not be called'); };
  const ok = { sessionId: 'pwis-web-abc12345', message: 'x' };
  assert.equal((await call('/api/chat', { method: 'POST', body: ok, headers: { origin: 'https://evil.com' }, fetchImpl })).status, 403);
  assert.equal((await call('/api/chat', { method: 'POST', body: JSON.stringify(ok), headers: { 'content-type': 'text/plain' }, fetchImpl })).status, 403);
  assert.equal((await call('/api/chat', { method: 'POST', body: ok, headers: { 'sec-fetch-site': 'cross-site' }, fetchImpl })).status, 403);
});

test('Hermes errors are mapped, not leaked', async () => {
  const mk = (status) => async () => new Response('internal trace with secrets', { status });
  const body = { sessionId: 'pwis-web-abc12345', message: 'x' };
  const r502 = await call('/api/chat', { method: 'POST', body, fetchImpl: mk(500) });
  assert.equal(r502.status, 502);
  assert.ok(!(await r502.text()).includes('secrets'));
  assert.equal((await call('/api/chat', { method: 'POST', body, fetchImpl: mk(409) })).status, 409);
  assert.equal((await call('/api/chat', { method: 'POST', body, fetchImpl: mk(429) })).status, 429);
  const down = await call('/api/chat', { method: 'POST', body, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(down.status, 502);
});

test('Hermes not configured: 503 on chat, health says so', async () => {
  const e = { ...env, HERMES_API_KEY: '' };
  assert.equal((await call('/api/chat', { method: 'POST', body: { sessionId: 'pwis-web-abc12345', message: 'x' }, e })).status, 503);
  const h = await (await call('/api/health', { e })).json();
  assert.equal(h.overall, 'down');
});

test('approval goes to this run only, with an allowed choice', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response('{}'); };
  const r = await call('/api/approval', { method: 'POST', body: { runId: 'chatcmpl-abc', choice: 'once', requestId: 'req_1' }, fetchImpl });
  assert.equal(r.status, 200);
  assert.equal(seen.url, 'https://hermes-work.example.com/v1/runs/chatcmpl-abc/approval');
  assert.deepEqual(JSON.parse(seen.init.body), { choice: 'once', request_id: 'req_1' });
  assert.equal((await call('/api/approval', { method: 'POST', body: { runId: 'chatcmpl-abc', choice: 'always' }, fetchImpl })).status, 400);
  assert.equal((await call('/api/approval', { method: 'POST', body: { runId: '../x/y', choice: 'once' }, fetchImpl })).status, 400);
});

test('health summarises Hermes checks', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/v1/health')) return new Response('{"status":"ok"}');
    if (url.endsWith('/health/detailed')) return new Response(JSON.stringify({ status: 'degraded', readiness: { checks: { state_db: { status: 'ok' }, disk: { status: 'error' } } } }));
    return new Response('{"data":[{"id":"hermes-agent"}]}');
  };
  const h = await (await call('/api/health', { fetchImpl })).json();
  assert.equal(h.profile, 'work');
  assert.equal(h.overall, 'degraded');
  const byName = Object.fromEntries(h.checks.map((c) => [c.name, c.state]));
  assert.equal(byName['Hermes API'], 'ok');
  assert.equal(byName['Hermes readiness'], 'warn');
  assert.equal(byName['disk'], 'fail');
  assert.equal(byName['Agent model'], 'ok');
});

test('unknown api routes 404 and never reach static files', async () => {
  assert.equal((await call('/api/sessions')).status, 404);
  assert.equal((await call('/api/nope')).status, 404);
});

test('transcribe needs a Groq key and audio', async () => {
  assert.equal((await call('/api/transcribe', { method: 'POST', body: 'x', headers: { 'content-type': 'audio/webm' } })).status, 503);
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response('{"text":" hello "}'); };
  const e = { ...env, GROQ_API_KEY: 'g' };
  const r = await call('/api/transcribe', { method: 'POST', body: 'abc', headers: { 'content-type': 'audio/webm' }, e, fetchImpl });
  assert.deepEqual(await r.json(), { text: 'hello' });
  assert.equal(seen.url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(seen.init.headers.authorization, 'Bearer g');
  assert.equal((await call('/api/transcribe', { method: 'POST', body: '{}', e, fetchImpl })).status, 415);
});
