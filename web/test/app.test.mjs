import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../lib/app.js';

const env = {
  PWIS_PROFILE: 'work', HERMES_URL: 'https://hermes-work.example.com', HERMES_API_KEY: 'k-work',
  HERMES_ACCESS_CLIENT_ID: 'cid', HERMES_ACCESS_CLIENT_SECRET: 'csec', OTHER_PROFILE_URL: 'https://personal.example.com',
};
const staticOk = async () => new Response('<html>shell</html>', { headers: { 'content-type': 'text/html' } });
const ORIGIN = 'https://work.example.com';

function call(path, { method = 'GET', body, headers = {}, e = env, fetchImpl, devUser = 'dan@example.com' } = {}) {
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

test('without a dev user, sign-in is required (fail-closed)', async () => {
  const res = await handleRequest(new Request(ORIGIN + '/'), env, staticOk, {});
  assert.equal(res.status, 503); // Access not configured
  const api = await handleRequest(new Request(ORIGIN + '/api/me'), { ...env, ACCESS_TEAM_DOMAIN: 'https://t.cloudflareaccess.com', ACCESS_AUD: 'a', ALLOWED_EMAILS: 'x@y.z' }, staticOk, {});
  assert.equal(api.status, 401);
  assert.equal(api.headers.get('x-frame-options'), 'DENY');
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
  assert.ok(!text.includes('k-work') && !text.includes('csec'));
  const me = JSON.parse(text);
  assert.equal(me.profile, 'work');
  assert.equal(me.otherProfileUrl, 'https://personal.example.com');
  assert.equal(me.voice, false);
});

test('manifest is per profile', async () => {
  const m = await (await call('/manifest.webmanifest', { e: { ...env, PWIS_PROFILE: 'personal' } })).json();
  assert.equal(m.name, 'PWIS Personal');
  assert.match(m.icons[0].src, /personal-192/);
});

test('chat forwards only to this profile, with only server-side credentials', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const res = await call('/api/chat', {
    method: 'POST', fetchImpl,
    headers: { cookie: 'CF_Authorization=secret-jwt', 'cf-access-jwt-assertion': 'secret-jwt' },
    body: { sessionId: 'pwis-web-abc12345', message: ' hello ', idempotencyKey: 'idem-12345678' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(seen.url, 'https://hermes-work.example.com/v1/chat/completions');
  const h = seen.init.headers;
  assert.equal(h.authorization, 'Bearer k-work');
  assert.equal(h['cf-access-client-id'], 'cid');
  assert.equal(h['x-hermes-session-id'], 'pwis-web-abc12345');
  assert.equal(h['idempotency-key'], 'idem-12345678');
  assert.ok(!('cookie' in h) && !('cf-access-jwt-assertion' in h));
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hello' }]);
  assert.equal(body.stream, true);
  assert.match(await res.text(), /\[DONE\]/);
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
    if (url.endsWith('/health')) return new Response('{"status":"ok"}');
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
