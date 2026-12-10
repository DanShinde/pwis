// Sign-in check for one profile's web app. Fail-closed: any missing setting,
// bad token or email not on the allowlist means no access.
//
// In production Cloudflare Access stands in front of the whole site and signs
// every request with a JWT (header Cf-Access-Jwt-Assertion, cookie
// CF_Authorization). We verify that JWT again here so a misconfigured Access
// policy or a direct *.pages.dev hit can't reach Hermes.

const enc = new TextEncoder();
const jwksCache = new Map(); // certsUrl -> { keys, fetchedAt }
const JWKS_TTL_MS = 60 * 60 * 1000;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function parseAllowlist(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodePart(part) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));
}

export function readAccessToken(request) {
  const header = request.headers.get('cf-access-jwt-assertion');
  if (header) return header.trim();
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return m ? m[1] : '';
}

async function getKeys(certsUrl, fetchImpl, now) {
  const hit = jwksCache.get(certsUrl);
  if (hit && now - hit.fetchedAt < JWKS_TTL_MS) return hit.keys;
  const res = await fetchImpl(certsUrl, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new AuthError(503, 'Could not load sign-in keys');
  const body = await res.json();
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(certsUrl, { keys, fetchedAt: now });
  return keys;
}

export function clearKeyCache() {
  jwksCache.clear();
}

/**
 * Verify a Cloudflare Access JWT (RS256) and return the signed-in email.
 * env: ACCESS_TEAM_DOMAIN (https://<team>.cloudflareaccess.com), ACCESS_AUD, ALLOWED_EMAILS
 */
export async function verifyAccess(request, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const team = String(env.ACCESS_TEAM_DOMAIN || '').replace(/\/+$/, '');
  const aud = String(env.ACCESS_AUD || '');
  const allow = parseAllowlist(env.ALLOWED_EMAILS);
  if (!team.startsWith('https://') || !aud || allow.length === 0) {
    throw new AuthError(503, 'Sign-in is not configured');
  }

  const token = readAccessToken(request);
  if (!token) throw new AuthError(401, 'Not signed in');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError(401, 'Malformed sign-in token');

  let header, payload;
  try {
    header = decodePart(parts[0]);
    payload = decodePart(parts[1]);
  } catch {
    throw new AuthError(401, 'Malformed sign-in token');
  }
  if (header.alg !== 'RS256') throw new AuthError(401, 'Unexpected token algorithm');

  const keys = await getKeys(`${team}/cdn-cgi/access/certs`, fetchImpl, now);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new AuthError(401, 'Unknown signing key');

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlToBytes(parts[2]),
    enc.encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw new AuthError(401, 'Bad token signature');

  const sec = Math.floor(now / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < sec - 30) throw new AuthError(401, 'Sign-in expired');
  if (typeof payload.nbf === 'number' && payload.nbf > sec + 30) throw new AuthError(401, 'Token not yet valid');
  if (payload.iss !== team) throw new AuthError(401, 'Wrong token issuer');
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) throw new AuthError(401, 'Token is for another app');

  const email = String(payload.email || '').toLowerCase();
  if (!email || !allow.includes(email)) throw new AuthError(403, 'This account is not allowed');
  return { email };
}
