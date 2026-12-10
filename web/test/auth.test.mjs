import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { verifyAccess, clearKeyCache, parseAllowlist } from '../lib/auth.js';

const TEAM = 'https://pwis.cloudflareaccess.com';
const AUD = 'aud-work-123';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64u = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function sign(payload, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) {
  const head = b64u({ alg, kid, typ: 'JWT' });
  const body = b64u(payload);
  const s = createSign('RSA-SHA256').update(`${head}.${body}`).sign(key).toString('base64url');
  return `${head}.${body}.${s}`;
}
const now = Date.now();
const good = (over = {}) => ({ aud: [AUD], iss: TEAM, email: 'Dan@Example.com', exp: Math.floor(now / 1000) + 600, iat: Math.floor(now / 1000), ...over });
const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ALLOWED_EMAILS: 'dan@example.com' };
const fetchImpl = async (url) => {
  assert.equal(url, `${TEAM}/cdn-cgi/access/certs`);
  return new Response(JSON.stringify({ keys: [jwk] }));
};
const req = (token, how = 'header') =>
  new Request('https://work.example.com/', { headers: how === 'header' ? { 'cf-access-jwt-assertion': token } : { cookie: `a=b; CF_Authorization=${token}` } });
const run = (r, e = env) => { clearKeyCache(); return verifyAccess(r, e, { fetchImpl, now }); };
const rejects = (p, status) => assert.rejects(p, (err) => err.status === status);

test('valid token from header or cookie gives the email', async () => {
  assert.deepEqual(await run(req(sign(good()))), { email: 'dan@example.com' });
  assert.deepEqual(await run(req(sign(good()), 'cookie')), { email: 'dan@example.com' });
});

test('fail-closed when settings are missing', async () => {
  const t = sign(good());
  await rejects(run(req(t), { ...env, ALLOWED_EMAILS: '' }), 503);
  await rejects(run(req(t), { ...env, ACCESS_AUD: '' }), 503);
  await rejects(run(req(t), { ...env, ACCESS_TEAM_DOMAIN: 'http://x' }), 503);
});

test('rejects missing, malformed, forged and wrong tokens', async () => {
  await rejects(run(new Request('https://w/')), 401);
  await rejects(run(req('abc.def')), 401);
  await rejects(run(req(sign(good(), { key: other.privateKey }))), 401);
  await rejects(run(req(sign(good(), { kid: 'nope' }))), 401);
  await rejects(run(req(sign(good({ aud: ['aud-personal'] })))), 401);
  await rejects(run(req(sign(good({ iss: 'https://evil.cloudflareaccess.com' })))), 401);
  await rejects(run(req(sign(good({ exp: Math.floor(now / 1000) - 120 })))), 401);
  const t = sign(good()).split('.');
  await rejects(run(req(`${b64u({ alg: 'none', kid: 'k1' })}.${t[1]}.`)), 401);
});

test('email must be on the allowlist', async () => {
  await rejects(run(req(sign(good({ email: 'someone@else.com' })))), 403);
  await rejects(run(req(sign(good({ email: '' })))), 403);
});

test('allowlist parsing', () => {
  assert.deepEqual(parseAllowlist(' A@b.com, ,c@d.com '), ['a@b.com', 'c@d.com']);
  assert.deepEqual(parseAllowlist(undefined), []);
});
