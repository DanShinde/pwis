import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hashPassword, totpAt } from '../../web/public/js/otp.js';
import { createApp } from '../lib/app.js';
import { loadConfig } from '../lib/config.js';

export const PASSWORD = 'correct horse battery';
export const TOTP = 'JBSWY3DPEHPK3PXPJBSWY3DP';
export const BASE = 'https://work.example.test';

export async function code(offsetSteps = 0) {
  return totpAt(TOTP, Math.floor(Date.now() / 30000) + offsetSteps);
}

export async function makeVault({ git = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pwis-vault-'));
  const files = {
    '01-Daily/2026-12-10.md': '---\ntype: daily\n---\n# Thursday\n\n## 🎯 Top 3 Priorities\n- [ ] Send FAT report for A1562 📅 2026-12-10 ⏫\n- [x] Call vendor ✅ 2026-12-09\n- [ ] Drink water #habit\n',
    '02-Projects/A1562.md': '---\ntype: project\n---\n# A1562 Conveyor\n\nFAT punch list is open. PLC sequencing reviewed.\n\n- [ ] Close punch item 4 📅 2026-12-20 🔺\n- [ ] Undated backlog thing\n',
    '04-People/Rohit G.md': '# Rohit G\n\n## 👤 About\nControls engineer, PLC.\n\n## ⭐ Monthly feedback / rating\n\n### November 2026 — 🏆 Outstanding\n> SECRET-RATING-TEXT\n\n## 📝 Notes\nLikes conveyor work.\n',
    '00-Dashboard/Team Ratings.md': '# Team Ratings\nSECRET-ROSTER\n',
    'Personal/Health.md': '# Health\nPERSONAL-SECRET conveyor\n',
    '90-Templates/Daily.md': '# template conveyor\n',
    '.obsidian/workspace.md': 'conveyor\n',
    '08-AI/readme.md': '# AI\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
  let remote = null;
  if (git) {
    remote = await mkdtemp(path.join(tmpdir(), 'pwis-remote-'));
    const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });
    g(remote, 'init', '-q', '--bare', '-b', 'main');
    g(dir, 'init', '-q', '-b', 'main');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-q', '-m', 'init');
    g(dir, 'remote', 'add', 'origin', remote);
    g(dir, 'push', '-q', '-u', 'origin', 'main');
  }
  return { dir, remote };
}

export async function makeApp(envOver = {}, vaultOpts = {}, cfgOver = {}) {
  const { dir, remote } = await makeVault(vaultOpts);
  const env = {
    PWIS_PROFILE: 'work',
    MCP_PUBLIC_URL: BASE,
    MCP_PASSWORD_HASH: await hashPassword(PASSWORD, new Uint8Array(16), 10000),
    MCP_TOTP_SECRET: TOTP,
    MCP_TOKEN_SECRET: 'x'.repeat(40),
    VAULT_DIR: dir,
    MCP_DATA_DIR: await mkdtemp(path.join(tmpdir(), 'pwis-data-')),
    MCP_GIT: vaultOpts.git ? 'on' : 'off',
    ...envOver,
  };
  const cfg = loadConfig(env);
  cfg.slowFail = false;
  Object.assign(cfg, cfgOver);
  const app = await createApp(cfg);
  return { app, cfg, dir, remote };
}

export function req(app, method, pathname, { headers = {}, body, form, json } = {}) {
  const h = new Headers(headers);
  let b = body;
  if (form) { h.set('content-type', 'application/x-www-form-urlencoded'); b = new URLSearchParams(form).toString(); }
  if (json !== undefined) { h.set('content-type', 'application/json'); b = JSON.stringify(json); }
  return app.fetch(new Request(BASE + pathname, { method, headers: h, body: b, redirect: 'manual' }));
}

export async function pkce() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = Buffer.from(bytes).toString('base64url');
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  return { verifier, challenge };
}

/** Full DCR + authorize + token dance; returns tokens and client id. */
export async function connect(app, { scope = 'vault.read vault.propose', redirect = 'https://claude.ai/api/mcp/auth_callback', step = 0 } = {}) {
  const reg = await (await req(app, 'POST', '/oauth/register', { json: { client_name: 'Claude', redirect_uris: [redirect] } })).json();
  const { verifier, challenge } = await pkce();
  const params = {
    response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'st8', scope, resource: `${BASE}/mcp`,
  };
  const res = await req(app, 'POST', '/oauth/authorize', { form: { ...params, password: PASSWORD, code: await code(step), decision: 'allow' } });
  const loc = new URL(res.headers.get('location'));
  const tok = await (await req(app, 'POST', '/oauth/token', {
    form: { grant_type: 'authorization_code', code: loc.searchParams.get('code'), redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier },
  })).json();
  return { ...tok, client_id: reg.client_id, location: loc };
}

export async function rpc(app, token, method, params = {}, id = 1) {
  const res = await req(app, 'POST', '/mcp', { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, json: { jsonrpc: '2.0', id, method, params } });
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}

export async function call(app, token, name, args = {}) {
  const r = await rpc(app, token, 'tools/call', { name, arguments: args });
  return r.body.result;
}
