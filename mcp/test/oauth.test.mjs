import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../lib/config.js';
import { redirectAllowed, redirectMatches } from '../lib/oauth.js';
import { BASE, PASSWORD, code, connect, makeApp, pkce, req, rpc } from './helpers.mjs';

test('config is fail-closed and personal is off by default', () => {
  const ok = { PWIS_PROFILE: 'work', PWIS_DOMAIN: 'w.example.com', MCP_PASSWORD_HASH: 'pbkdf2-sha256$1$a$b', MCP_TOTP_SECRET: 'JBSWY3DPEHPK3PXP', MCP_TOKEN_SECRET: 'y'.repeat(32) };
  assert.equal(loadConfig(ok).resource, 'https://w.example.com/mcp');
  assert.throws(() => loadConfig({ ...ok, MCP_TOKEN_SECRET: 'short' }), /MCP_TOKEN_SECRET/);
  assert.throws(() => loadConfig({ ...ok, MCP_PASSWORD_HASH: '' }), /MCP_PASSWORD_HASH/);
  assert.throws(() => loadConfig({ ...ok, PWIS_DOMAIN: '' }), /PWIS_DOMAIN/);
  assert.throws(() => loadConfig({ ...ok, PWIS_PROFILE: 'personal' }), /off by default/);
  assert.equal(loadConfig({ ...ok, PWIS_PROFILE: 'personal', MCP_PERSONAL_OPT_IN: 'yes' }).inboxPath, 'Personal/PWIS Inbox.md');
  assert.throws(() => loadConfig({ ...ok, MCP_PUBLIC_URL: 'http://evil.example.com' }), /https/);
});

test('redirect allowlist: Claude callback and loopback only', () => {
  assert.ok(redirectAllowed('https://claude.ai/api/mcp/auth_callback'));
  assert.ok(redirectAllowed('http://localhost:33418/callback'));
  assert.ok(redirectAllowed('http://127.0.0.1/callback'));
  assert.ok(!redirectAllowed('https://evil.example.com/callback'));
  assert.ok(!redirectAllowed('http://localhost.evil.com/callback'));
  assert.ok(!redirectAllowed('http://localhost:1/other'));
  assert.ok(!redirectAllowed('https://claude.ai/api/mcp/auth_callback/x'));
  assert.ok(redirectMatches(['http://localhost/callback'], 'http://localhost:5555/callback'));
  assert.ok(!redirectMatches(['http://localhost/callback'], 'http://127.0.0.1:5555/callback'));
  assert.ok(!redirectMatches(['https://claude.ai/api/mcp/auth_callback'], 'https://claude.ai/api/mcp/auth_callback?x=1'));
});

test('discovery: 401 with resource_metadata, then metadata documents', async () => {
  const { app } = await makeApp();
  const r = await req(app, 'POST', '/mcp', { json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), new RegExp(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`));
  const pr = await (await req(app, 'GET', '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(pr.resource, `${BASE}/mcp`);
  assert.deepEqual(pr.authorization_servers, [BASE]);
  const as = await (await req(app, 'GET', '/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, BASE);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint);
  assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
  assert.ok(as.scopes_supported.includes('offline_access'));
});

test('registration refuses foreign redirects and confidential clients', async () => {
  const { app } = await makeApp();
  let r = await req(app, 'POST', '/oauth/register', { json: { redirect_uris: ['https://evil.example.com/cb'] } });
  assert.equal(r.status, 400);
  r = await req(app, 'POST', '/oauth/register', { json: { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_basic' } });
  assert.equal(r.status, 400);
  r = await req(app, 'POST', '/oauth/register', { json: { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], client_name: 'Claude' } });
  assert.equal(r.status, 201);
  assert.match((await r.json()).client_id, /^pwis-/);
});

test('full flow: consent page, sign-in, code exchange, MCP call, refresh rotation and replay', async () => {
  const { app } = await makeApp();
  const reg = await (await req(app, 'POST', '/oauth/register', { json: { client_name: 'Claude <b>', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } })).json();
  const { verifier, challenge } = await pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'abc', scope: 'vault.read vault.propose', resource: `${BASE}/mcp` });
  const consent = await req(app, 'GET', `/oauth/authorize?${q}`);
  assert.equal(consent.status, 200);
  const page = await consent.text();
  assert.match(page, /claude\.ai/);
  assert.ok(!page.includes('<b>Claude <b>'), 'client name is escaped');

  // Wrong password: stays on the page, no code.
  let r = await req(app, 'POST', '/oauth/authorize', { form: { ...Object.fromEntries(q), password: 'nope', code: await code(), decision: 'allow' } });
  assert.equal(r.status, 401);

  // Cross-site post refused.
  r = await req(app, 'POST', '/oauth/authorize', { headers: { origin: 'https://evil.example.com' }, form: { ...Object.fromEntries(q), password: PASSWORD, code: await code(), decision: 'allow' } });
  assert.equal(r.status, 403);

  r = await req(app, 'POST', '/oauth/authorize', { form: { ...Object.fromEntries(q), password: PASSWORD, code: await code(), decision: 'allow' } });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(loc.searchParams.get('state'), 'abc');
  assert.equal(loc.searchParams.get('iss'), BASE);
  const authCode = loc.searchParams.get('code');

  // Bad verifier burns the code.
  r = await req(app, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code: authCode, client_id: reg.client_id, code_verifier: 'x'.repeat(43), redirect_uri: 'https://claude.ai/api/mcp/auth_callback' } });
  assert.equal((await r.json()).error, 'invalid_grant');
  r = await req(app, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code: authCode, client_id: reg.client_id, code_verifier: verifier, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' } });
  assert.equal((await r.json()).error, 'invalid_grant', 'a code is good once');

  // JSON body refused at /token (must be form-encoded).
  r = await req(app, 'POST', '/oauth/token', { json: { grant_type: 'refresh_token' } });
  assert.equal(r.status, 400);

  const t = await connect(app, { step: 1 });
  assert.equal(t.token_type, 'Bearer');
  assert.ok(t.refresh_token);
  const init = await rpc(app, t.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.equal(init.body.result.serverInfo.name, 'pwis-work');

  // Refresh rotates; the old refresh token then fails and kills the family.
  const r1 = await (await req(app, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id } })).json();
  assert.ok(r1.access_token && r1.refresh_token && r1.refresh_token !== t.refresh_token);
  const replay = await (await req(app, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id } })).json();
  assert.equal(replay.error, 'invalid_grant');
  const after = await (await req(app, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: t.client_id } })).json();
  assert.equal(after.error, 'invalid_grant', 'replay revoked the whole family');
});

test('tokens: forged, wrong profile, expired, and disconnected clients are refused', async () => {
  const { app } = await makeApp();
  const t = await connect(app);
  const [pfx, payload, sig] = t.access_token.split('.');
  const forged = `${pfx}.${payload}.${sig.slice(0, -2)}AA`;
  assert.equal((await rpc(app, forged, 'ping')).status, 401);

  // A token from the personal server (other secret) means nothing here.
  const { app: other } = await makeApp({ PWIS_PROFILE: 'personal', MCP_PERSONAL_OPT_IN: 'yes', MCP_TOKEN_SECRET: 'z'.repeat(40) });
  const pt = await connect(other);
  assert.equal((await rpc(app, pt.access_token, 'ping')).status, 401);
  // Same secret, other profile: still refused (profile + audience are in the token).
  const { app: twin } = await makeApp({ PWIS_PROFILE: 'personal', MCP_PERSONAL_OPT_IN: 'yes' });
  const tt = await connect(twin);
  assert.equal((await rpc(app, tt.access_token, 'ping')).status, 401);

  assert.equal((await rpc(app, t.access_token, 'ping')).status, 200);
  await app.store.update((d) => { delete d.clients[t.client_id]; });
  assert.equal((await rpc(app, t.access_token, 'ping')).status, 401);
});

test('lockout after five wrong tries, and a code works once', async () => {
  const { app } = await makeApp();
  const reg = await (await req(app, 'POST', '/oauth/register', { json: { redirect_uris: ['http://127.0.0.1/callback'] } })).json();
  const { challenge } = await pkce();
  const base = { response_type: 'code', client_id: reg.client_id, redirect_uri: 'http://127.0.0.1:4567/callback', code_challenge: challenge, code_challenge_method: 'S256' };
  const page = await (await req(app, 'GET', `/oauth/authorize?${new URLSearchParams(base)}`)).text();
  assert.match(page, /your own computer/);
  const c = await code();
  let r = await req(app, 'POST', '/oauth/authorize', { form: { ...base, password: PASSWORD, code: c, decision: 'allow' } });
  assert.equal(r.status, 302);
  assert.equal(new URL(r.headers.get('location')).port, '4567');
  r = await req(app, 'POST', '/oauth/authorize', { form: { ...base, password: PASSWORD, code: c, decision: 'allow' } });
  assert.equal(r.status, 401, 'same code twice');
  for (let i = 0; i < 4; i++) await req(app, 'POST', '/oauth/authorize', { form: { ...base, password: 'bad', code: '000000', decision: 'allow' } });
  r = await req(app, 'POST', '/oauth/authorize', { form: { ...base, password: PASSWORD, code: await code(1), decision: 'allow' } });
  assert.equal(r.status, 429);
});

test('authorize rejects plain PKCE, unknown clients and foreign resources', async () => {
  const { app } = await makeApp();
  const reg = await (await req(app, 'POST', '/oauth/register', { json: { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } })).json();
  const base = { response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: 'a'.repeat(43) };
  let r = await req(app, 'GET', `/oauth/authorize?${new URLSearchParams({ ...base, code_challenge_method: 'plain' })}`);
  assert.equal(r.status, 302);
  assert.equal(new URL(r.headers.get('location')).searchParams.get('error'), 'invalid_request');
  r = await req(app, 'GET', `/oauth/authorize?${new URLSearchParams({ ...base, code_challenge_method: 'S256', resource: 'https://other.example.com/mcp' })}`);
  assert.equal(new URL(r.headers.get('location')).searchParams.get('error'), 'invalid_target');
  r = await req(app, 'GET', `/oauth/authorize?${new URLSearchParams({ ...base, code_challenge_method: 'S256', client_id: 'pwis-nope' })}`);
  assert.equal(r.status, 400);
  r = await req(app, 'GET', `/oauth/authorize?${new URLSearchParams({ ...base, code_challenge_method: 'S256', redirect_uri: 'https://evil.example.com/cb' })}`);
  assert.equal(r.status, 400, 'never redirects to an unregistered address');
});

test('/mcp refuses browser origins and GET', async () => {
  const { app } = await makeApp();
  const t = await connect(app);
  let r = await req(app, 'POST', '/mcp', { headers: { origin: 'https://evil.example.com', authorization: `Bearer ${t.access_token}` }, json: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(r.status, 403);
  r = await req(app, 'GET', '/mcp', { headers: { authorization: `Bearer ${t.access_token}` } });
  assert.equal(r.status, 405);
});

test("CIMD: Claude's published identity on claude.ai works without registration; other hosts don't", async () => {
  const CC = 'https://claude.ai/oauth/claude-code-client-metadata';
  const docs = {
    [CC]: { client_id: CC, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' },
    'https://claude.ai/bad': { client_id: 'https://claude.ai/other', redirect_uris: ['http://localhost/callback'] },
  };
  let fetches = 0;
  const fakeFetch = async (url) => { fetches++; return docs[url] ? new Response(JSON.stringify(docs[url])) : new Response('no', { status: 404 }); };
  const { app } = await makeApp({}, {}, { fetch: fakeFetch });
  const as = await (await req(app, 'GET', '/.well-known/oauth-authorization-server')).json();
  assert.equal(as.client_id_metadata_document_supported, true);

  const { verifier, challenge } = await pkce();
  const params = { response_type: 'code', client_id: CC, redirect_uri: 'http://127.0.0.1:51234/callback', code_challenge: challenge, code_challenge_method: 'S256', scope: 'vault.read' };
  const consent = await req(app, 'GET', `/oauth/authorize?${new URLSearchParams(params)}`);
  assert.equal(consent.status, 200);
  assert.match(await consent.text(), /Claude Code/);
  const r = await req(app, 'POST', '/oauth/authorize', { form: { ...params, password: PASSWORD, code: await code(), decision: 'allow' } });
  const c = new URL(r.headers.get('location')).searchParams.get('code');
  const tok = await (await req(app, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code: c, client_id: CC, code_verifier: verifier, redirect_uri: params.redirect_uri } })).json();
  assert.ok(tok.access_token);
  assert.equal((await rpc(app, tok.access_token, 'ping')).status, 200);
  assert.equal(fetches, 1, 'document fetched once, then remembered');

  for (const cid of ['https://evil.example.com/meta', 'https://claude.ai/bad', 'http://claude.ai/oauth/claude-code-client-metadata']) {
    const x = await req(app, 'GET', `/oauth/authorize?${new URLSearchParams({ ...params, client_id: cid })}`);
    assert.equal(x.status, 400, cid);
  }
});
