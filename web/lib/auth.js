// Sign-in for ONE profile's web app, with no outside service: a password plus a
// 6-digit authenticator code (TOTP), then a signed session cookie.
//
// Settings (secrets of this profile's Pages project; fail-closed if any is missing):
//   WEB_PASSWORD_HASH   pbkdf2-sha256$<iterations>$<salt b64url>$<hash b64url>  (made on /setup)
//   WEB_TOTP_SECRET     base32 authenticator secret                            (made on /setup)
//   WEB_SESSION_SECRET  32+ random characters that sign the session cookie     (made on /setup)
// Changing WEB_SESSION_SECRET signs everyone out.

import { PBKDF2_ITERATIONS, b64url, fromB64url, hashPassword, totpAt } from '../public/js/otp.js';

export { hashPassword, totpAt };
const enc = new TextEncoder();
export const COOKIE = '__Host-pwis_session';
export const SESSION_DAYS = 30;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ------------------------------------------------------------ password

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > PBKDF2_ITERATIONS) return false;
  let salt;
  try { salt = fromB64url(parts[2]); } catch { return false; }
  const again = await hashPassword(String(password), salt, iterations);
  return timingSafeEqual(enc.encode(again), enc.encode(stored));
}

// ------------------------------------------------------------ TOTP

/** Returns the matched time step, or -1. Accepts one step either side for clock drift. */
export async function verifyTotp(secretBase32, code, now = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return -1;
  const step = Math.floor(now / 30000);
  for (const s of [step, step - 1, step + 1]) {
    if (timingSafeEqual(enc.encode(await totpAt(secretBase32, s)), enc.encode(c))) return s;
  }
  return -1;
}

// ------------------------------------------------------------ session cookie

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

export function configured(env) {
  return Boolean(
    String(env.WEB_PASSWORD_HASH || '').startsWith('pbkdf2-sha256$') &&
    /^[A-Z2-7=\s]{16,}$/i.test(String(env.WEB_TOTP_SECRET || '')) &&
    String(env.WEB_SESSION_SECRET || '').length >= 32
  );
}

export async function makeSession(env, profile, now = Date.now()) {
  const body = b64url(enc.encode(JSON.stringify({ p: profile, iat: now, exp: now + SESSION_DAYS * 86400000 })));
  const sig = b64url(await hmac(env.WEB_SESSION_SECRET, body));
  return `${body}.${sig}`;
}

export function sessionCookie(value, maxAgeSec = SESSION_DAYS * 86400) {
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Strict`;
}

export function readCookie(request, name = COOKIE) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/** Returns { profile, exp } for a valid session of THIS profile, else null. */
export async function readSession(request, env, profile, now = Date.now()) {
  if (!configured(env)) throw new AuthError(503, 'Sign-in is not set up for this profile yet');
  const value = readCookie(request);
  const dot = value.indexOf('.');
  if (dot < 1) return null;
  const body = value.slice(0, dot);
  let sig;
  try { sig = fromB64url(value.slice(dot + 1)); } catch { return null; }
  if (!timingSafeEqual(sig, await hmac(env.WEB_SESSION_SECRET, body))) return null;
  let data;
  try { data = JSON.parse(new TextDecoder().decode(fromB64url(body))); } catch { return null; }
  if (data.p !== profile || typeof data.exp !== 'number' || data.exp < now) return null;
  return { profile, exp: data.exp };
}

// ------------------------------------------------------------ login with lockout

// Per isolate. A single-user app: five wrong tries lock sign-in for 15 minutes.
const state = { fails: 0, lockedUntil: 0, lastStep: -1 };
export function resetLoginState() {
  state.fails = 0; state.lockedUntil = 0; state.lastStep = -1;
}

/** Checks password + code. Returns the Set-Cookie value on success; throws AuthError otherwise. */
export async function login(env, profile, { password, code }, now = Date.now()) {
  if (!configured(env)) throw new AuthError(503, 'Sign-in is not set up for this profile yet');
  if (state.lockedUntil > now) throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const okPassword = await verifyPassword(String(password || ''), env.WEB_PASSWORD_HASH);
  const step = await verifyTotp(env.WEB_TOTP_SECRET, code, now);
  // A code is good once: the same 30-second code can't sign in twice.
  if (!okPassword || step < 0 || step <= state.lastStep) {
    state.fails += 1;
    if (state.fails >= MAX_FAILS) { state.lockedUntil = now + LOCK_MS; state.fails = 0; }
    await new Promise((r) => setTimeout(r, 400));
    throw new AuthError(401, 'Wrong password or code');
  }
  state.fails = 0;
  state.lastStep = step;
  return sessionCookie(await makeSession(env, profile, now));
}
