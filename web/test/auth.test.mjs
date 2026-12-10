import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  COOKIE, configured, hashPassword, login, makeSession, readSession, resetLoginState, totpAt, verifyPassword, verifyTotp,
} from '../lib/auth.js';
import { toBase32, fromBase32 } from '../public/js/otp.js';

// RFC 6238 test secret ("12345678901234567890") and vectors (SHA-1, last 6 digits).
const RFC_SECRET = toBase32(new TextEncoder().encode('12345678901234567890'));
const NOW = 1_800_000_000_000;
let env;

beforeEach(async () => {
  resetLoginState();
  env = { WEB_PASSWORD_HASH: await hashPassword('correct horse battery'), WEB_TOTP_SECRET: RFC_SECRET, WEB_SESSION_SECRET: 'x'.repeat(40) };
});

const codeAt = (now) => totpAt(RFC_SECRET, Math.floor(now / 30000));
const cookieReq = (value) => new Request('https://work.example.com/', { headers: { cookie: `other=1; ${COOKIE}=${value}` } });

test('TOTP matches the RFC 6238 vectors', async () => {
  assert.equal(await totpAt(RFC_SECRET, Math.floor(59 / 30)), '287082');
  assert.equal(await totpAt(RFC_SECRET, Math.floor(1111111109 / 30)), '081804');
  assert.equal(await totpAt(RFC_SECRET, Math.floor(2000000000 / 30)), '279037');
  assert.deepEqual([...fromBase32(RFC_SECRET)], [...new TextEncoder().encode('12345678901234567890')]);
});

test('TOTP accepts one step of drift, not more', async () => {
  const step = Math.floor(NOW / 30000);
  assert.equal(await verifyTotp(RFC_SECRET, await codeAt(NOW - 30000), NOW), step - 1);
  assert.equal(await verifyTotp(RFC_SECRET, await codeAt(NOW - 90000), NOW), -1);
  assert.equal(await verifyTotp(RFC_SECRET, 'abcdef', NOW), -1);
});

test('password hash round-trips and rejects wrong or malformed input', async () => {
  assert.equal(await verifyPassword('correct horse battery', env.WEB_PASSWORD_HASH), true);
  assert.equal(await verifyPassword('wrong', env.WEB_PASSWORD_HASH), false);
  assert.equal(await verifyPassword('x', 'plain-text'), false);
  assert.equal(await verifyPassword('x', 'pbkdf2-sha256$999999999$aa$bb'), false);
});

test('fail-closed when any secret is missing or weak', async () => {
  assert.equal(configured(env), true);
  for (const k of ['WEB_PASSWORD_HASH', 'WEB_TOTP_SECRET', 'WEB_SESSION_SECRET']) assert.equal(configured({ ...env, [k]: '' }), false);
  assert.equal(configured({ ...env, WEB_SESSION_SECRET: 'short' }), false);
  await assert.rejects(login({}, 'work', { password: 'x', code: '123456' }), (e) => e.status === 503);
  await assert.rejects(readSession(cookieReq('a.b'), {}, 'work'), (e) => e.status === 503);
});

test('login needs both the password and a fresh code, and a code works once', async () => {
  const code = await codeAt(NOW);
  await assert.rejects(login(env, 'work', { password: 'wrong', code }, NOW), (e) => e.status === 401);
  await assert.rejects(login(env, 'work', { password: 'correct horse battery', code: '000000' }, NOW), (e) => e.status === 401);
  const cookie = await login(env, 'work', { password: 'correct horse battery', code }, NOW);
  assert.match(cookie, /^__Host-pwis_session=[^;]+; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict$/);
  await assert.rejects(login(env, 'work', { password: 'correct horse battery', code }, NOW), (e) => e.status === 401);
});

test('five wrong tries lock sign-in for 15 minutes', async () => {
  for (let i = 0; i < 5; i++) await assert.rejects(login(env, 'work', { password: 'no', code: '000000' }, NOW));
  const code = await codeAt(NOW);
  await assert.rejects(login(env, 'work', { password: 'correct horse battery', code }, NOW), (e) => e.status === 429);
  const later = NOW + 16 * 60 * 1000;
  assert.ok(await login(env, 'work', { password: 'correct horse battery', code: await codeAt(later) }, later));
});

test('session cookie: valid for its profile only, until it expires, and not forgeable', async () => {
  const value = await makeSession(env, 'work', NOW);
  assert.deepEqual(await readSession(cookieReq(value), env, 'work', NOW + 1000), { profile: 'work', exp: NOW + 30 * 86400000 });
  assert.equal(await readSession(cookieReq(value), env, 'personal', NOW), null);
  assert.equal(await readSession(cookieReq(value), env, 'work', NOW + 31 * 86400000), null);
  assert.equal(await readSession(cookieReq(value), { ...env, WEB_SESSION_SECRET: 'y'.repeat(40) }, 'work', NOW), null);
  const [body] = value.split('.');
  const forged = Buffer.from(JSON.stringify({ p: 'work', iat: NOW, exp: NOW + 9e12 })).toString('base64url');
  assert.equal(await readSession(cookieReq(`${forged}.${value.split('.')[1]}`), env, 'work', NOW), null);
  assert.equal(await readSession(cookieReq(body), env, 'work', NOW), null);
  assert.equal(await readSession(new Request('https://w/'), env, 'work', NOW), null);
});
