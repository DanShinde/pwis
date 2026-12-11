// OAuth 2.1 authorization server + resource checks for ONE profile, single user.
//
// What Claude's connector client needs (claude.com/docs/connectors/building/authentication):
// - 401 with WWW-Authenticate: Bearer resource_metadata=... on the MCP URL
// - RFC 9728 protected resource metadata, RFC 8414 authorization server metadata
// - Dynamic Client Registration (RFC 7591), public clients, PKCE S256 only
// - redirect https://claude.ai/api/mcp/auth_callback (web, desktop, mobile, Cowork, Duet)
//   and loopback http://localhost:<any>/callback, http://127.0.0.1:<any>/callback (Claude Code)
// - form-encoded /token, invalid_grant for dead refresh tokens, refresh rotation
//
// Signing in is Dan's own password + authenticator code (the same scheme as the
// web app), checked on the consent page. Registration is open, as DCR requires,
// but only to the redirect URIs above, and a client gets nothing until Dan signs in.

import { verifyPassword, verifyTotp } from '../../web/lib/auth.js';
import { b64url, fromB64url } from '../../web/public/js/otp.js';
import { escapeHtml, html, json, page } from './http.js';

const enc = new TextEncoder();
export const SCOPES = {
  'vault.read': 'Search and read notes and tasks',
  'vault.propose': 'Propose notes and tasks (nothing is written until you approve it)',
};
const DEFAULT_SCOPE = 'vault.read vault.propose';
const ACCESS_TTL = 3600;               // seconds
const REFRESH_TTL = 30 * 86400;        // seconds
const CODE_TTL_MS = 120 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
export const SESSION_COOKIE = '__Host-pwis_mcp';
const SESSION_TTL_MS = 12 * 3600 * 1000;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256(s) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

function safeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// ------------------------------------------------------------ redirect URIs

/** Allowed: Claude's hosted callback, loopback /callback on any port, plus any exact extras. */
export function redirectAllowed(uri, extras = []) {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  if (uri === CLAUDE_CALLBACK || extras.includes(uri)) return true;
  let u;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') &&
    u.pathname === '/callback' && !u.username && !u.password && !u.hash;
}

/** RFC 8252 7.3: loopback redirects match with the port ignored. */
export function redirectMatches(registered, requested) {
  if (registered.includes(requested)) return true;
  let r;
  try { r = new URL(requested); } catch { return false; }
  if (r.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(r.hostname)) return false;
  return registered.some((reg) => {
    try {
      const g = new URL(reg);
      return g.protocol === 'http:' && g.hostname === r.hostname && g.pathname === r.pathname && g.search === r.search;
    } catch { return false; }
  });
}

function parseScope(s) {
  const asked = String(s || DEFAULT_SCOPE).split(/\s+/).filter(Boolean);
  const granted = asked.filter((x) => Object.hasOwn(SCOPES, x));
  return granted.length ? granted : ['vault.read'];
}

// ------------------------------------------------------------ sign-in with lockout

export function createLogin(cfg) {
  const state = { fails: 0, lockedUntil: 0, lastStep: -1 };
  return async function login(password, code, now = Date.now()) {
    if (state.lockedUntil > now) return { ok: false, status: 429, message: 'Too many wrong tries. Wait 15 minutes.' };
    const okPassword = await verifyPassword(String(password || ''), cfg.passwordHash);
    const step = await verifyTotp(cfg.totpSecret, code, now);
    if (!okPassword || step < 0 || step <= state.lastStep) {
      state.fails += 1;
      if (state.fails >= MAX_FAILS) { state.lockedUntil = now + LOCK_MS; state.fails = 0; }
      await new Promise((r) => setTimeout(r, cfg.slowFail === false ? 0 : 400));
      return { ok: false, status: 401, message: 'Wrong password or code.' };
    }
    state.fails = 0;
    state.lastStep = step;
    return { ok: true };
  };
}

// ------------------------------------------------------------ the server

export function createOAuth(cfg, store, login) {
  const codes = new Map(); // code -> grant (memory only: they live two minutes)

  const asMetadata = () => ({
    issuer: cfg.base,
    authorization_endpoint: `${cfg.base}/oauth/authorize`,
    token_endpoint: `${cfg.base}/oauth/token`,
    registration_endpoint: `${cfg.base}/oauth/register`,
    revocation_endpoint: `${cfg.base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...Object.keys(SCOPES), 'offline_access'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: 'https://github.com/DanShinde/pwis/blob/main/docs/CONNECTOR.md',
  });

  const prMetadata = () => ({
    resource: cfg.resource,
    authorization_servers: [cfg.base],
    scopes_supported: Object.keys(SCOPES),
    bearer_methods_supported: ['header'],
    resource_name: cfg.title,
  });

  function challenge(status = 401, error = '', description = '') {
    let h = `Bearer resource_metadata="${cfg.base}/.well-known/oauth-protected-resource/mcp", scope="${DEFAULT_SCOPE}"`;
    if (error) h += `, error="${error}"`;
    if (description) h += `, error_description="${description.replace(/"/g, "'")}"`;
    return json({ error: error || 'unauthorized', error_description: description || 'Sign in to use this connector' }, status, { 'www-authenticate': h });
  }

  async function issueTokens(cid, scope, family = randomToken(12)) {
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url(enc.encode(JSON.stringify({ v: 1, p: cfg.profile, aud: cfg.resource, cid, scope, iat: now, exp: now + ACCESS_TTL })));
    const access = `pwis1.${payload}.${await hmac(cfg.tokenSecret, payload)}`;
    const refresh = randomToken(32);
    const hash = await sha256(refresh);
    await store.update((d) => {
      d.refresh[hash] = { cid, scope, family, exp: Date.now() + REFRESH_TTL * 1000, created: Date.now() };
    });
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope };
  }

  /** Returns { cid, scopes } for a valid access token of THIS profile and resource, else null. */
  async function verifyAccess(request) {
    const h = request.headers.get('authorization') || '';
    const m = /^Bearer\s+(pwis1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(h);
    if (!m) return null;
    const [, payload, sig] = m[1].split('.');
    if (!safeEqual(sig, await hmac(cfg.tokenSecret, payload))) return null;
    let t;
    try { t = JSON.parse(new TextDecoder().decode(fromB64url(payload))); } catch { return null; }
    if (t.v !== 1 || t.p !== cfg.profile || t.aud !== cfg.resource) return null;
    if (typeof t.exp !== 'number' || t.exp * 1000 < Date.now()) return null;
    // A client removed on the approvals page ("disconnect") loses access at once.
    if (!store.data.clients[t.cid]) return null;
    return { cid: t.cid, scopes: String(t.scope).split(' ') };
  }

  // -------------------------------------------------------- endpoints

  async function register(request) {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'invalid_client_metadata', error_description: 'JSON body required' }, 400); }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (!uris.length || uris.length > 10) return json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris required' }, 400);
    const bad = uris.find((u) => !redirectAllowed(u, cfg.extraRedirects));
    if (bad) return json({ error: 'invalid_redirect_uri', error_description: `redirect not allowed: ${String(bad).slice(0, 200)}` }, 400);
    const method = body.token_endpoint_auth_method || 'none';
    if (method !== 'none') return json({ error: 'invalid_client_metadata', error_description: 'only public clients (token_endpoint_auth_method none)' }, 400);
    const clientId = `pwis-${randomToken(16)}`;
    const name = String(body.client_name || 'MCP client').replace(/[\u0000-\u001f]/g, '').slice(0, 80);
    const created = Date.now();
    await store.update((d) => { d.clients[clientId] = { name, redirect_uris: uris, created }; });
    return json({
      client_id: clientId,
      client_id_issued_at: Math.floor(created / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }, 201);
  }

  /**
   * A registered (DCR) client, or a Client ID Metadata Document client: the
   * client_id is an https URL on an allowed host (claude.ai by default, which
   * hosts "Claude's published identity" for the apps and Claude Code). The
   * document is fetched once, checked and remembered like a registration.
   */
  async function resolveClient(cid) {
    if (store.data.clients[cid]) return store.data.clients[cid];
    let u;
    try { u = new URL(cid); } catch { return null; }
    if (u.protocol !== 'https:' || !cfg.cimdHosts.includes(u.hostname) || u.hash || u.username) return null;
    let doc;
    try {
      const res = await (cfg.fetch || fetch)(cid, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const text = await res.text();
      if (text.length > 10000) return null;
      doc = JSON.parse(text);
    } catch { return null; }
    if (!doc || doc.client_id !== cid) return null;
    if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== 'none') return null;
    const uris = (Array.isArray(doc.redirect_uris) ? doc.redirect_uris : []).filter((x) => redirectAllowed(x, cfg.extraRedirects));
    if (!uris.length) return null;
    const client = { name: String(doc.client_name || u.hostname).replace(/[\u0000-\u001f]/g, '').slice(0, 80), redirect_uris: uris, created: Date.now(), cimd: true };
    await store.update((d) => { d.clients[cid] = client; });
    return client;
  }

  /** Validates an authorization request; returns { params, client } or { error: Response }. */
  async function checkAuthorize(p) {
    const client = await resolveClient(p.client_id || '');
    if (!client) return { error: page('Unknown app', 'This connector app is not registered here. Remove the connector in Claude and add it again.', 400) };
    if (!p.redirect_uri || !redirectMatches(client.redirect_uris, p.redirect_uri)) return { error: page('Wrong redirect', 'The app asked to return to an address it did not register.', 400) };
    const back = (error, description) => {
      const u = new URL(p.redirect_uri);
      u.searchParams.set('error', error);
      if (description) u.searchParams.set('error_description', description);
      if (p.state) u.searchParams.set('state', p.state);
      u.searchParams.set('iss', cfg.base);
      return { error: Response.redirect(u.toString(), 302) };
    };
    if (p.response_type !== 'code') return back('unsupported_response_type');
    if (p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge || '')) return back('invalid_request', 'PKCE S256 required');
    if (p.resource && p.resource.replace(/\/+$/, '') !== cfg.resource) return back('invalid_target', 'unknown resource');
    return { client };
  }

  const FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

  function consentPage(p, client, message = '', status = 200) {
    const scopes = parseScope(p.scope);
    const host = new URL(p.redirect_uri).host;
    const loopback = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
    const hidden = FIELDS.map((f) => (p[f] ? `<input type="hidden" name="${f}" value="${escapeHtml(p[f])}">` : '')).join('');
    return html(`
      <h1>Connect to ${escapeHtml(cfg.title)}</h1>
      <p><b>${escapeHtml(client.name)}</b> wants access to your <b>${escapeHtml(cfg.profile)}</b> vault. After sign-in you return to <b>${escapeHtml(host)}</b>.</p>
      ${loopback ? '<p class="warn">This returns to a program on your own computer (Claude Code). Continue only if you started it.</p>' : ''}
      <ul>${scopes.map((s) => `<li>${escapeHtml(SCOPES[s])}</li>`).join('')}</ul>
      ${message ? `<p class="err">${escapeHtml(message)}</p>` : ''}
      <form method="post" action="/oauth/authorize" autocomplete="off">
        ${hidden}
        <label>Password <input type="password" name="password" required autocomplete="current-password"></label>
        <label>Authenticator code <input name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" required autocomplete="one-time-code"></label>
        <div class="row"><button name="decision" value="allow">Allow</button><button name="decision" value="deny" class="ghost" formnovalidate>Deny</button></div>
      </form>`, status);
  }

  async function authorizeGet(url) {
    const p = Object.fromEntries(FIELDS.map((f) => [f, url.searchParams.get(f) || '']));
    const { client, error } = await checkAuthorize(p);
    if (error) return error;
    return consentPage(p, client);
  }

  async function authorizePost(request) {
    const form = await request.formData();
    const p = Object.fromEntries(FIELDS.map((f) => [f, String(form.get(f) || '')]));
    const { client, error } = await checkAuthorize(p);
    if (error) return error;
    const ret = new URL(p.redirect_uri);
    if (p.state) ret.searchParams.set('state', p.state);
    ret.searchParams.set('iss', cfg.base);
    if (form.get('decision') === 'deny') {
      ret.searchParams.set('error', 'access_denied');
      return Response.redirect(ret.toString(), 302);
    }
    const r = await login(form.get('password'), form.get('code'));
    if (!r.ok) return consentPage(p, client, r.message, r.status);
    const code = randomToken(32);
    codes.set(code, {
      cid: p.client_id, redirect_uri: p.redirect_uri, challenge: p.code_challenge,
      scope: parseScope(p.scope).join(' '), exp: Date.now() + CODE_TTL_MS,
    });
    for (const [k, v] of codes) if (v.exp < Date.now()) codes.delete(k);
    ret.searchParams.set('code', code);
    await audit('connect', p.client_id, { client: client.name });
    return Response.redirect(ret.toString(), 302);
  }

  async function token(request) {
    const type = request.headers.get('content-type') || '';
    if (!type.startsWith('application/x-www-form-urlencoded')) return json({ error: 'invalid_request', error_description: 'form-encoded body required' }, 400);
    const form = new URLSearchParams(await request.text());
    const grant = form.get('grant_type');
    const cid = form.get('client_id') || '';
    if (!store.data.clients[cid]) return json({ error: 'invalid_client' }, 401);

    if (grant === 'authorization_code') {
      const code = form.get('code') || '';
      const g = codes.get(code);
      codes.delete(code); // one use, even when the rest fails
      if (!g || g.exp < Date.now() || g.cid !== cid) return json({ error: 'invalid_grant' }, 400);
      if (form.get('redirect_uri') && form.get('redirect_uri') !== g.redirect_uri) return json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
      const verifier = form.get('code_verifier') || '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(await sha256(verifier), g.challenge)) {
        return json({ error: 'invalid_grant', error_description: 'PKCE check failed' }, 400);
      }
      return json(await issueTokens(cid, g.scope), 200);
    }

    if (grant === 'refresh_token') {
      const hash = await sha256(form.get('refresh_token') || '');
      const rec = store.data.refresh[hash];
      if (!rec) return json({ error: 'invalid_grant' }, 400);
      if (rec.cid !== cid || rec.exp < Date.now()) return json({ error: 'invalid_grant' }, 400);
      if (rec.used) {
        // Replay of a rotated token: assume theft, end the whole family.
        await store.update((d) => { for (const [k, v] of Object.entries(d.refresh)) if (v.family === rec.family) delete d.refresh[k]; });
        await audit('refresh-replay', cid, {});
        return json({ error: 'invalid_grant' }, 400);
      }
      await store.update((d) => { if (d.refresh[hash]) { d.refresh[hash].used = Date.now(); d.refresh[hash].exp = Math.min(d.refresh[hash].exp, Date.now() + 86400000); } });
      return json(await issueTokens(cid, rec.scope, rec.family), 200);
    }
    return json({ error: 'unsupported_grant_type' }, 400);
  }

  async function revoke(request) {
    const form = new URLSearchParams(await request.text());
    const hash = await sha256(form.get('token') || '');
    await store.update((d) => {
      const rec = d.refresh[hash];
      if (rec) for (const [k, v] of Object.entries(d.refresh)) if (v.family === rec.family) delete d.refresh[k];
    });
    return new Response(null, { status: 200 });
  }

  async function audit(event, cid, detail) {
    await store.update((d) => { d.audit.push({ at: new Date().toISOString(), event, cid, ...detail }); });
  }

  // -------------------------------------------------------- approvals page session

  async function makeSession() {
    const body = b64url(enc.encode(JSON.stringify({ p: cfg.profile, exp: Date.now() + SESSION_TTL_MS })));
    return `${body}.${await hmac(cfg.tokenSecret + ':approvals', body)}`;
  }

  async function readSession(request) {
    const raw = request.headers.get('cookie') || '';
    const part = raw.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${SESSION_COOKIE}=`));
    if (!part) return false;
    const [body, sig] = part.slice(SESSION_COOKIE.length + 1).split('.');
    if (!body || !sig || !safeEqual(sig, await hmac(cfg.tokenSecret + ':approvals', body))) return false;
    try {
      const d = JSON.parse(new TextDecoder().decode(fromB64url(body)));
      return d.p === cfg.profile && d.exp > Date.now();
    } catch { return false; }
  }

  return {
    asMetadata, prMetadata, challenge, verifyAccess, register, authorizeGet, authorizePost, token, revoke,
    audit, makeSession, readSession, _codes: codes,
  };
}
