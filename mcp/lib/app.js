// Request router for ONE profile's connector. Public paths (through Caddy):
//   /.well-known/oauth-protected-resource[/mcp]   resource metadata (RFC 9728)
//   /.well-known/oauth-authorization-server       AS metadata (RFC 8414)
//   /oauth/register|authorize|token|revoke         OAuth 2.1 + DCR
//   /mcp                                           MCP endpoint (bearer token)
//   /mcp/approvals                                 Dan's approvals page (password + code)

import { escapeHtml, html, json } from './http.js';
import { createMcp } from './mcp.js';
import { createLogin, createOAuth, SESSION_COOKIE } from './oauth.js';
import { createProposals } from './proposals.js';
import { openStore } from './store.js';
import { createVault } from './vault.js';

export async function createApp(cfg, overrides = {}) {
  const store = overrides.store || await openStore(cfg.dataDir);
  const vault = createVault({ dir: cfg.vaultDir, profile: cfg.profile, exclude: cfg.exclude });
  const login = overrides.login || createLogin(cfg);
  const oauth = createOAuth(cfg, store, login);
  const proposals = createProposals(cfg, store, vault);
  const mcp = createMcp(cfg, { vault, proposals, audit: oauth.audit });
  const allowedOrigins = new Set([cfg.base, 'https://claude.ai']);

  // Form posts from our own pages. Browsers send `Origin: null` under
  // Referrer-Policy no-referrer, so Fetch Metadata decides when it is present.
  function sameOrigin(request) {
    const site = request.headers.get('sec-fetch-site');
    if (site) return site === 'same-origin' || site === 'none';
    const o = request.headers.get('origin');
    return !o || o === cfg.base;
  }

  // ------------------------------------------------------------ approvals page

  function signInPage(message = '', status = 200) {
    return html(`
      <h1>${escapeHtml(cfg.title)} · connector approvals</h1>
      <p class="muted">Sign in with the same password and authenticator code you use for the connector.</p>
      ${message ? `<p class="err">${escapeHtml(message)}</p>` : ''}
      <form method="post" action="/mcp/approvals/login" autocomplete="off">
        <label>Password <input type="password" name="password" required autocomplete="current-password"></label>
        <label>Authenticator code <input name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" required autocomplete="one-time-code"></label>
        <div class="row"><button>Sign in</button></div>
      </form>`, status);
  }

  function approvalsPage(flash = '') {
    const pending = proposals.list('pending', 100);
    const recent = proposals.list('all', 15).filter((p) => p.status !== 'pending');
    const clients = Object.entries(store.data.clients);
    const live = new Set(Object.values(store.data.refresh).filter((r) => !r.used).map((r) => r.cid));
    const card = (p) => `
      <div class="card">
        <div class="muted">${escapeHtml(p.kind)} → ${escapeHtml(p.target)} · ${escapeHtml(p.created.slice(0, 16).replace('T', ' '))} UTC${p.due_defaulted_to_today ? ' · <span class="warn">due defaulted to today</span>' : ''}</div>
        <pre>${escapeHtml(p.preview)}</pre>
        ${p.error ? `<p class="err">Last try failed: ${escapeHtml(p.error)}</p>` : ''}
        <form method="post" action="/mcp/approvals/decide" class="row">
          <input type="hidden" name="id" value="${escapeHtml(p.id)}">
          <button name="decision" value="approve">Approve and write</button>
          <button name="decision" value="reject" class="ghost">Reject</button>
        </form>
      </div>`;
    const audit = store.data.audit.slice(-25).reverse();
    return html(`
      <h1>${escapeHtml(cfg.title)} · connector approvals</h1>
      ${flash ? `<p class="warn">${escapeHtml(flash)}</p>` : ''}
      <h2>Waiting for you (${pending.length})</h2>
      ${pending.length ? pending.map(card).join('') : '<p class="muted">Nothing to approve.</p>'}
      <h2>Recent decisions</h2>
      ${recent.length ? `<table>${recent.map((p) => `<tr><td>${escapeHtml(p.status)}</td><td>${escapeHtml(p.preview.slice(0, 90))}</td><td>${escapeHtml(p.commit || '')}</td></tr>`).join('')}</table>` : '<p class="muted">None yet.</p>'}
      <h2>Connected apps</h2>
      ${clients.length ? clients.map(([id, c]) => `
        <div class="card"><b>${escapeHtml(c.name)}</b> <span class="muted">${live.has(id) ? 'signed in' : 'not signed in'} · added ${escapeHtml(new Date(c.created).toISOString().slice(0, 10))}</span>
        <form method="post" action="/mcp/approvals/disconnect" class="row"><input type="hidden" name="cid" value="${escapeHtml(id)}"><button class="danger">Disconnect</button></form></div>`).join('') : '<p class="muted">No apps registered.</p>'}
      <h2>Recent activity</h2>
      ${audit.length ? `<table>${audit.map((a) => `<tr><td>${escapeHtml(a.at.slice(5, 16).replace('T', ' '))}</td><td>${escapeHtml(a.event)}</td><td>${escapeHtml(a.tool || a.client || '')}</td><td>${a.ok === false ? 'failed' : ''}</td></tr>`).join('')}</table>` : '<p class="muted">No activity.</p>'}
      <form method="post" action="/mcp/approvals/logout" class="row"><button class="ghost">Sign out</button></form>`);
  }

  async function approvals(request, url) {
    if (request.method === 'POST' && !sameOrigin(request)) return json({ error: 'cross-site request refused' }, 403);
    if (url.pathname === '/mcp/approvals/login' && request.method === 'POST') {
      const form = await request.formData();
      const r = await login(form.get('password'), form.get('code'));
      if (!r.ok) return signInPage(r.message, r.status);
      return new Response(null, {
        status: 303,
        headers: { location: '/mcp/approvals', 'set-cookie': `${SESSION_COOKIE}=${await oauth.makeSession()}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict` },
      });
    }
    if (!(await oauth.readSession(request))) return request.method === 'GET' ? signInPage() : signInPage('Sign in again.', 401);
    if (url.pathname === '/mcp/approvals' && request.method === 'GET') return approvalsPage(url.searchParams.get('m') || '');
    if (request.method !== 'POST') return json({ error: 'not found' }, 404);
    const form = await request.formData();
    let msg = '';
    if (url.pathname === '/mcp/approvals/decide') {
      const decision = form.get('decision') === 'approve' ? 'approve' : 'reject';
      const p = await proposals.decide(String(form.get('id') || ''), decision);
      await oauth.audit(decision, '', { tool: p.id });
      msg = p.status === 'applied' ? `Written to ${p.target}${p.note ? ` (${p.note})` : ''}.` : p.status === 'rejected' ? 'Rejected.' : `Not written: ${p.error || p.status}`;
    } else if (url.pathname === '/mcp/approvals/disconnect') {
      const cid = String(form.get('cid') || '');
      await store.update((d) => {
        delete d.clients[cid];
        for (const [k, v] of Object.entries(d.refresh)) if (v.cid === cid) delete d.refresh[k];
      });
      await oauth.audit('disconnect', cid, {});
      msg = 'Disconnected. That app has to sign in again.';
    } else if (url.pathname === '/mcp/approvals/logout') {
      return new Response(null, { status: 303, headers: { location: '/mcp/approvals', 'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` } });
    } else {
      return json({ error: 'not found' }, 404);
    }
    return new Response(null, { status: 303, headers: { location: `/mcp/approvals?m=${encodeURIComponent(msg)}` } });
  }

  // ------------------------------------------------------------ router

  async function fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/healthz') return json({ ok: true, profile: cfg.profile });
      if (request.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) return json(oauth.prMetadata());
      if (request.method === 'GET' && p === '/.well-known/oauth-authorization-server') return json(oauth.asMetadata());

      if (p === '/oauth/register' && request.method === 'POST') return await oauth.register(request);
      if (p === '/oauth/authorize' && request.method === 'GET') return await oauth.authorizeGet(url);
      if (p === '/oauth/authorize' && request.method === 'POST') {
        if (!sameOrigin(request)) return json({ error: 'cross-site request refused' }, 403);
        return await oauth.authorizePost(request);
      }
      if (p === '/oauth/token' && request.method === 'POST') return await oauth.token(request);
      if (p === '/oauth/revoke' && request.method === 'POST') return await oauth.revoke(request);

      if (p === '/mcp' || p === '/mcp/') {
        // DNS-rebinding guard: a browser page elsewhere can't drive this endpoint.
        const origin = request.headers.get('origin');
        if (origin && !allowedOrigins.has(origin)) return json({ error: 'origin not allowed' }, 403);
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
        const auth = await oauth.verifyAccess(request);
        if (!auth) return oauth.challenge(401, request.headers.get('authorization') ? 'invalid_token' : '');
        return await mcp.handle(request, auth);
      }
      if (p === '/mcp/approvals' || p.startsWith('/mcp/approvals/')) return await approvals(request, url);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      if (e?.status === 413) return json({ error: 'body too large' }, 413);
      console.error('[mcp] unhandled', e);
      return json({ error: 'server error' }, 500);
    }
  }

  return { fetch, store, vault, oauth, proposals, mcp };
}
