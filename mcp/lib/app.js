// Request router for ONE profile's connector. Public paths (through Caddy):
//   /.well-known/oauth-protected-resource[/mcp]   resource metadata (RFC 9728)
//   /.well-known/oauth-authorization-server       AS metadata (RFC 8414)
//   /oauth/register|authorize|token|revoke         OAuth 2.1 + DCR
//   /mcp                                           MCP endpoint (bearer token)
//   /mcp/approvals                                 Dan's approvals page (password + code)
//   /device/*                                      Windows connector (per-device token, outbound from the PC)
//   /webapi/*                                      web app data (tasks, insights); server-to-server, HERMES_API_KEY

import { escapeHtml, html, json } from './http.js';
import { createDevices, DeviceError } from './devices.js';
import { createMcp } from './mcp.js';
import { createLogin, createOAuth, SESSION_COOKIE } from './oauth.js';
import { createProposals } from './proposals.js';
import { openStore } from './store.js';
import { createVault } from './vault.js';
import { createWebApi } from './webapi.js';

export async function createApp(cfg, overrides = {}) {
  const store = overrides.store || await openStore(cfg.dataDir);
  const vault = createVault({ dir: cfg.vaultDir, profile: cfg.profile, exclude: cfg.exclude });
  const login = overrides.login || createLogin(cfg);
  const oauth = createOAuth(cfg, store, login);
  const proposals = createProposals(cfg, store, vault);
  const devices = cfg.devices ? createDevices(cfg, store, vault, proposals, oauth.audit) : null;
  const mcp = createMcp(cfg, { vault, proposals, devices, audit: oauth.audit });
  const webapi = createWebApi(cfg, { vault, proposals, ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}), ...(overrides.now ? { now: overrides.now } : {}) });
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
    const pcPending = devices ? devices.pendingWrites() : [];
    const pcCard = (j) => `
      <div class="card">
        <div class="muted">PC file change · <b>${escapeHtml(j.op)}</b> ${escapeHtml(j.path)}${j.to ? ` → ${escapeHtml(j.to)}` : ''} · ${escapeHtml(new Date(j.created).toISOString().slice(0, 16).replace('T', ' '))} UTC</div>
        ${j.op === 'move' ? '' : `<pre>${escapeHtml(j.text.length > 4000 ? `${j.text.slice(0, 4000)}\n… (${j.text.length} characters in all)` : j.text)}</pre>`}
        ${j.op === 'replace' ? '<p class="warn">Replaces the whole file. The agent keeps a backup of the old one on the PC.</p>' : ''}
        <form method="post" action="/mcp/approvals/pc-decide" class="row">
          <input type="hidden" name="id" value="${escapeHtml(j.id)}">
          <button name="decision" value="approve">Approve and send to the PC</button>
          <button name="decision" value="reject" class="ghost">Reject</button>
        </form>
      </div>`;
    const devs = devices ? devices.status().devices : [];
    const devicesHtml = !devices ? '' : `
      <h2>Windows connector</h2>
      ${devs.length ? devs.map((d) => `
        <div class="card"><b>${escapeHtml(d.name)}</b> <span class="muted">${d.online ? '<span style="color:#5eff9b">online</span>' : 'offline'} · last seen ${escapeHtml(d.last_seen ? d.last_seen.slice(0, 16).replace('T', ' ') + ' UTC' : 'never')}${d.agent_version ? ` · agent ${escapeHtml(d.agent_version)}` : ''}${d.whisper ? ` · whisper ${d.whisper.ready ? `ready (${escapeHtml(d.whisper.model)})` : 'not set up'}` : ''}</span>
        ${d.allowlist.write.length || d.allowlist.read.length ? `<div class="muted">reads: ${escapeHtml(d.allowlist.read.join(', ') || 'none')} · writes: ${escapeHtml(d.allowlist.write.join(', ') || 'none')}</div>` : ''}
        <form method="post" action="/mcp/approvals/device-remove" class="row"><input type="hidden" name="id" value="${escapeHtml(d.id)}"><button class="danger">Remove device</button></form></div>`).join('') : '<p class="muted">No PC added yet.</p>'}
      <form method="post" action="/mcp/approvals/device-add" class="row" autocomplete="off">
        <input name="name" placeholder="Device name, e.g. Dan's laptop" maxlength="40" style="flex:1;margin:0">
        <button>Add a device</button>
      </form>`;
    return html(`
      <h1>${escapeHtml(cfg.title)} · connector approvals</h1>
      ${flash ? `<p class="warn">${escapeHtml(flash)}</p>` : ''}
      <h2>Waiting for you (${pending.length + pcPending.length})</h2>
      ${pending.length || pcPending.length ? pending.map(card).join('') + pcPending.map(pcCard).join('') : '<p class="muted">Nothing to approve.</p>'}
      <h2>Recent decisions</h2>
      ${recent.length ? `<table>${recent.map((p) => `<tr><td>${escapeHtml(p.status)}</td><td>${escapeHtml(p.preview.slice(0, 90))}</td><td>${escapeHtml(p.commit || '')}</td></tr>`).join('')}</table>` : '<p class="muted">None yet.</p>'}
      ${devicesHtml}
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
    } else if (devices && url.pathname === '/mcp/approvals/pc-decide') {
      const decision = form.get('decision') === 'approve' ? 'approve' : 'reject';
      try {
        const j = await devices.decideWrite(String(form.get('id') || ''), decision);
        await oauth.audit(`pc-${decision}`, '', { tool: j.id });
        msg = j.status === 'queued' ? `Sent to the PC: ${j.op} ${j.path}. It runs within a minute.` : j.status === 'rejected' ? 'Rejected.' : `Already ${j.status}.`;
      } catch (e) {
        if (!(e instanceof DeviceError)) throw e;
        msg = `Still waiting: ${e.message}`;
      }
    } else if (devices && url.pathname === '/mcp/approvals/device-add') {
      try {
        const d = await devices.addDevice(form.get('name'));
        // Shown once, on this response only; never in a URL.
        return html(`
          <h1>Device added: ${escapeHtml(d.name)}</h1>
          <p>Copy this token into the PWIS agent installer on that PC now. It is shown <b>once</b>; only its hash is kept here.</p>
          <pre>${escapeHtml(d.token)}</pre>
          <p class="muted">Lost it? Remove the device and add it again.</p>
          <div class="row"><a href="/mcp/approvals" style="color:#38d3ff">Back to approvals</a></div>`);
      } catch (e) {
        if (!(e instanceof DeviceError)) throw e;
        msg = e.message;
      }
    } else if (devices && url.pathname === '/mcp/approvals/device-remove') {
      msg = (await devices.removeDevice(String(form.get('id') || ''))) ? 'Device removed. Its token stops working at once.' : 'No such device.';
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
      if (p.startsWith('/webapi/')) return await webapi.handle(request, url);
      if (devices && p.startsWith('/device/')) {
        // The agent is not a browser; refuse anything that looks like one.
        if (request.headers.get('origin') || request.headers.get('sec-fetch-site')) return json({ error: 'browsers are not allowed here' }, 403);
        return await devices.handle(request, url);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      if (e?.status === 413) return json({ error: 'body too large' }, 413);
      console.error('[mcp] unhandled', e);
      return json({ error: 'server error' }, 500);
    }
  }

  return { fetch, store, vault, oauth, proposals, devices, mcp, webapi };
}
