// Windows connector end to end: the real agent code (connector/lib) talking to
// the real server through app.fetch, against a temp vault standing in for E:\Vault.
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGuard } from '../../connector/lib/guard.js';
import { createLink } from '../../connector/lib/link.js';
import { BASE, PASSWORD, call, code, connect, makeApp, makeVault, req } from './helpers.mjs';

async function signIn(app, step = 0) {
  const r = await req(app, 'POST', '/mcp/approvals/login', { form: { password: PASSWORD, code: await code(step) } });
  assert.equal(r.status, 303);
  return r.headers.get('set-cookie').split(';')[0];
}

async function addDevice(app, cookie, name = 'Dan PC') {
  const r = await req(app, 'POST', '/mcp/approvals/device-add', { headers: { cookie }, form: { name } });
  const page = await r.text();
  const token = /(pwisd_[a-z]+_d[0-9a-f]{10}_[A-Za-z0-9_-]+)/.exec(page)?.[1];
  assert.ok(token, 'token shown once on the page');
  return token;
}

const viaApp = (app) => (url, init = {}) => app.fetch(new Request(url, init));

async function setup() {
  const { app, dir } = await makeApp({}, {}, { deviceReadWaitMs: 3000 });
  const t = await connect(app, { step: -1 });
  const cookie = await signIn(app, 0);
  const token = await addDevice(app, cookie);
  // The PC's own vault copy (E:\Vault\MyVault stand-in) can differ from the host's checkout.
  const { dir: pcVault } = await makeVault();
  const guard = createGuard({ root: pcVault, profile: 'work', read: ['*'], write: ['08-AI'], backupDir: path.join(await mkdtemp(path.join(tmpdir(), 'bk-')), 'work') });
  const link = createLink({ profile: 'work', url: BASE, token, guard, whisper: { status: async () => ({ ready: true, model: 'ggml-base.bin' }) }, fetchImpl: viaApp(app) });
  return { app, dir, t, cookie, token, pcVault, link };
}

test('device tokens: shown once, hashed, profile-bound, revocable; browsers refused', async () => {
  const { app, cookie, token, link } = await setup();
  assert.ok(!JSON.stringify(app.store.data).includes(token.split('_').pop()), 'only the hash is stored');
  const hb = (auth, headers = {}) => req(app, 'POST', '/device/heartbeat', { headers: { authorization: auth, ...headers }, json: {} });
  assert.equal((await hb('')).status, 401);
  assert.equal((await hb(`Bearer ${token}x`)).status, 401);
  assert.equal((await hb(`Bearer ${token.replace('pwisd_work_', 'pwisd_personal_')}`)).status, 401);
  assert.equal((await hb(`Bearer ${token}`, { origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await link.heartbeat()).ok, true);
  // Adding a device needs the approvals sign-in.
  assert.equal((await req(app, 'POST', '/mcp/approvals/device-add', { form: { name: 'x' } })).status, 401);
  const page = await (await req(app, 'GET', '/mcp/approvals', { headers: { cookie } })).text();
  assert.match(page, /Dan PC.*online/s);
  assert.ok(!page.includes(token), 'token never shown again');
  const id = token.split('_')[2];
  await req(app, 'POST', '/mcp/approvals/device-remove', { headers: { cookie }, form: { id } });
  await assert.rejects(link.heartbeat(), /token refused/);
});

test('heartbeat feeds pc_status; reads go to the PC and come back redacted', async () => {
  const { app, t, link } = await setup();
  let r = await call(app, t.access_token, 'pc_read_file', { path: '08-AI/readme.md' });
  assert.ok(r.isError && /No PC is online/.test(r.content[0].text));
  await link.heartbeat();
  const st = (await call(app, t.access_token, 'pc_status')).structuredContent;
  assert.equal(st.devices[0].online, true);
  assert.deepEqual(st.devices[0].whisper, { ready: true, model: 'ggml-base.bin' });
  assert.deepEqual(st.devices[0].allowlist.write, ['08-AI']);

  const pending = call(app, t.access_token, 'pc_read_file', { path: '04-People/Rohit G.md' });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(await link.pollOnce(1), 1);
  r = (await pending).structuredContent;
  assert.ok(r.text.includes('Likes conveyor work') && !r.text.includes('SECRET-RATING-TEXT'));

  const listing = call(app, t.access_token, 'pc_list_files', { path: '' });
  await new Promise((res) => setTimeout(res, 20));
  await link.pollOnce(1);
  const names = (await listing).structuredContent.entries.map((e) => e.name);
  assert.ok(names.includes('08-AI') && !names.includes('Personal') && !names.includes('.obsidian') && !names.includes('90-Templates'));

  // Refused on the server before anything reaches the PC.
  for (const p of ['Personal/Health.md', '00-Dashboard/Team Ratings.md', '../x.md', '08-AI/a.md:ads']) {
    r = await call(app, t.access_token, 'pc_read_file', { path: p });
    assert.ok(r.isError, p);
  }
  assert.equal(await link.pollOnce(0), 0);
});

test('writes wait for approval, then the PC applies them inside its allowlist only', async () => {
  const { app, t, cookie, pcVault, link } = await setup();
  await link.heartbeat();
  let p = (await call(app, t.access_token, 'propose_pc_file_change', { op: 'create', path: '08-AI/From Claude.md', text: '# Hi\n', request_id: 'w1' })).structuredContent;
  assert.equal(p.status, 'pending');
  assert.equal((await call(app, t.access_token, 'propose_pc_file_change', { op: 'create', path: '08-AI/Other.md', text: 'x', request_id: 'w1' })).structuredContent.id, p.id);
  assert.equal(await link.pollOnce(0), 0, 'nothing reaches the PC before approval');
  await assert.rejects(readFile(path.join(pcVault, '08-AI/From Claude.md')));

  let page = await (await req(app, 'GET', '/mcp/approvals', { headers: { cookie } })).text();
  assert.match(page, /PC file change.*create.*08-AI\/From Claude\.md/s);
  let r = await req(app, 'POST', '/mcp/approvals/pc-decide', { headers: { cookie, origin: 'https://evil.example.com' }, form: { id: p.id, decision: 'approve' } });
  assert.equal(r.status, 403);
  r = await req(app, 'POST', '/mcp/approvals/pc-decide', { headers: { cookie }, form: { id: p.id, decision: 'approve' } });
  assert.match(decodeURIComponent(r.headers.get('location')), /Sent to the PC/);
  assert.equal(await link.pollOnce(0), 1);
  assert.equal(await readFile(path.join(pcVault, '08-AI/From Claude.md'), 'utf8'), '# Hi\n');
  let recent = (await call(app, t.access_token, 'pc_status')).structuredContent.recent_changes;
  assert.equal(recent.find((j) => j.id === p.id).status, 'done');
  assert.ok(!JSON.stringify(app.store.data).includes('# Hi'), 'content dropped once applied');

  // Approved on the server, but outside the PC's own write allowlist: the PC refuses.
  p = (await call(app, t.access_token, 'propose_pc_file_change', { op: 'append', path: '01-Daily/2026-12-10.md', text: 'x' })).structuredContent;
  await req(app, 'POST', '/mcp/approvals/pc-decide', { headers: { cookie }, form: { id: p.id, decision: 'approve' } });
  await link.pollOnce(0);
  recent = (await call(app, t.access_token, 'pc_status')).structuredContent.recent_changes;
  const j = recent.find((x) => x.id === p.id);
  assert.equal(j.status, 'failed');
  assert.match(j.error, /write allowlist/);

  // Rejected changes never reach the PC; personal paths are refused at proposal time.
  p = (await call(app, t.access_token, 'propose_pc_file_change', { op: 'create', path: '08-AI/No.md', text: 'x' })).structuredContent;
  await req(app, 'POST', '/mcp/approvals/pc-decide', { headers: { cookie }, form: { id: p.id, decision: 'reject' } });
  assert.equal(await link.pollOnce(0), 0);
  assert.ok((await call(app, t.access_token, 'propose_pc_file_change', { op: 'create', path: 'Personal/x.md', text: 'x' })).isError);
  page = await (await req(app, 'GET', '/mcp/approvals', { headers: { cookie } })).text();
  assert.ok(!page.includes('PC file change'), 'nothing left waiting');
});

test('voice transcripts become capture proposals (text only, idempotent)', async () => {
  const { app, t, link } = await setup();
  const a = await link.postTranscript('Remind me to call the vendor about the VFD.', { source: 'memo.wav', request_id: 'abc' });
  const b = await link.postTranscript('Remind me to call the vendor about the VFD.', { source: 'memo.wav', request_id: 'abc' });
  assert.equal(a.status, 'pending');
  assert.equal(b.proposal, a.proposal);
  const props = (await call(app, t.access_token, 'list_proposals')).structuredContent.proposals;
  assert.equal(props.length, 1);
  assert.match(props[0].preview, /Voice note \(memo\.wav\)/);
  const { app: ro } = await makeApp({ MCP_WRITES: 'off' });
  const cookie = await signIn(ro, 0);
  const token = await addDevice(ro, cookie);
  const r = await req(ro, 'POST', '/device/transcripts', { headers: { authorization: `Bearer ${token}` }, json: { text: 'x' } });
  assert.equal(r.status, 403);
});
