import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildCapture } from '../lib/proposals.js';
import { parseTask, redact, todayIST } from '../lib/vault.js';
import { formatDate, insertWorkLog, renderTemplate } from '../lib/daily.js';
import { PASSWORD, call, code, connect, makeApp, req, rpc } from './helpers.mjs';

test('redact cuts rating sections, keeps the rest, ignores code fences', () => {
  const out = redact('# P\n## About\nok\n## ⭐ Monthly feedback / rating\n### Nov — 🏆\n> secret\n## Notes\nkept\n```\n# rating in code\n```\n');
  assert.ok(!out.includes('secret'));
  assert.ok(out.includes('kept'));
  assert.ok(out.includes('withheld'));
  assert.ok(out.includes('# rating in code'));
});

test('parseTask reads Tasks-plugin emoji', () => {
  assert.deepEqual(parseTask('- [ ] Send report 📅 2026-12-10 ⏫'), { text: 'Send report', done: false, cancelled: false, due: '2026-12-10', doneOn: '', priority: 'high' });
  assert.equal(parseTask('- [x] Done thing ✅ 2026-12-09').done, true);
  assert.equal(parseTask('not a task'), null);
});

test('tools/list: read tools plus propose_capture; writes off hides it', async () => {
  const { app } = await makeApp();
  const t = await connect(app);
  const names = (await rpc(app, t.access_token, 'tools/list')).body.result.tools.map((x) => x.name);
  assert.deepEqual(names, ['search_notes', 'read_note', 'list_notes', 'list_tasks', 'list_proposals', 'propose_capture', 'pc_status', 'pc_list_files', 'pc_read_file', 'propose_pc_file_change']);
  const { app: ro } = await makeApp({ MCP_WRITES: 'off' });
  const t2 = await connect(ro);
  const roNames = (await rpc(ro, t2.access_token, 'tools/list')).body.result.tools.map((x) => x.name);
  assert.ok(!roNames.includes('propose_capture') && !roNames.includes('propose_pc_file_change'));
  const { app: nd } = await makeApp({ MCP_DEVICES: 'off' });
  const t3 = await connect(nd);
  assert.ok(!(await rpc(nd, t3.access_token, 'tools/list')).body.result.tools.some((x) => x.name.startsWith('pc_')));
});

test('search: work side only, no ratings, no templates or dot folders', async () => {
  const { app } = await makeApp();
  const t = await connect(app);
  const r = await call(app, t.access_token, 'search_notes', { query: 'conveyor' });
  const paths = r.structuredContent.results.map((x) => x.path);
  assert.ok(paths.includes('02-Projects/A1562.md'));
  assert.ok(paths.includes('04-People/Rohit G.md'));
  assert.ok(!paths.some((p) => p.startsWith('Personal/') || p.startsWith('90-Templates') || p.startsWith('.obsidian')));
  const all = JSON.stringify(await call(app, t.access_token, 'search_notes', { query: 'secret rating roster' }));
  assert.ok(!/SECRET-RATING-TEXT|SECRET-ROSTER|PERSONAL-SECRET/.test(all));
});

test('read_note: guards paths, sides, symlinks and rating files', async () => {
  const { app, dir } = await makeApp();
  const t = await connect(app);
  const ok = await call(app, t.access_token, 'read_note', { path: '04-People/Rohit G' });
  assert.equal(ok.isError, false);
  assert.ok(ok.structuredContent.content.includes('Likes conveyor work'));
  assert.ok(!ok.structuredContent.content.includes('SECRET-RATING-TEXT'));
  for (const p of ['../etc/passwd', 'Personal/Health.md', '00-Dashboard/Team Ratings.md', '.obsidian/workspace.md', '/etc/hosts', '02-Projects/../../x']) {
    const r = await call(app, t.access_token, 'read_note', { path: p });
    assert.equal(r.isError, true, p);
  }
  await symlink(path.join(dir, 'Personal/Health.md'), path.join(dir, '05-link.md'));
  const viaLink = await call(app, t.access_token, 'read_note', { path: '05-link.md' });
  assert.equal(viaLink.isError, true);
  assert.ok(!JSON.stringify(viaLink).includes('PERSONAL-SECRET'));
});

test('personal profile sees only Personal/', async () => {
  const { app } = await makeApp({ PWIS_PROFILE: 'personal', MCP_PERSONAL_OPT_IN: 'yes' });
  const t = await connect(app);
  const r = await call(app, t.access_token, 'search_notes', { query: 'conveyor' });
  assert.deepEqual(r.structuredContent.results.map((x) => x.path), ['Personal/Health.md']);
  assert.equal((await call(app, t.access_token, 'read_note', { path: '02-Projects/A1562.md' })).isError, true);
});

test('list_tasks: open/overdue/done, skips habits, soonest first', async () => {
  const { app } = await makeApp();
  const t = await connect(app);
  const open = (await call(app, t.access_token, 'list_tasks', {})).structuredContent;
  assert.deepEqual(open.tasks.map((x) => x.text), ['Send FAT report for A1562', 'Close punch item 4', 'Undated backlog thing']);
  assert.equal(open.tasks[1].priority, 'highest');
  const done = (await call(app, t.access_token, 'list_tasks', { status: 'done' })).structuredContent;
  assert.deepEqual(done.tasks.map((x) => x.text), ['Call vendor']);
  const before = (await call(app, t.access_token, 'list_tasks', { due_before: '2026-12-15' })).structuredContent;
  assert.deepEqual(before.tasks.map((x) => x.text), ['Send FAT report for A1562']);
});

test('read-only scope cannot propose', async () => {
  const { app } = await makeApp();
  const t = await connect(app, { scope: 'vault.read' });
  const r = await call(app, t.access_token, 'propose_capture', { kind: 'task', text: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /vault\.propose/);
});

test('buildCapture: tasks always dated, no emoji smuggling, notes keep headings under the entry', () => {
  const a = buildCapture({ kind: 'task', text: 'Call Rohit\nabout FAT', priority: 'high' }, '2026-12-11');
  assert.equal(a.preview, '- [ ] Call Rohit about FAT ⏫ 📅 2026-12-11');
  assert.equal(a.defaultedDue, true);
  assert.throws(() => buildCapture({ kind: 'task', text: 'x 📅 2027-01-01' }), /due/);
  assert.throws(() => buildCapture({ kind: 'task', text: 'x', due: 'tomorrow' }), /YYYY-MM-DD/);
  assert.throws(() => buildCapture({ kind: 'file', text: 'x' }), /kind/);
  const n = buildCapture({ kind: 'note', title: 'Idea', text: '# Big\nbody' });
  assert.match(n.block, /## .* · Idea\n\n## Big\nbody/);
});

test('propose -> nothing written -> approve on the page -> committed and pushed', async () => {
  const { app, dir, remote } = await makeApp({}, { git: true });
  const t = await connect(app, { step: -1 });
  const p = (await call(app, t.access_token, 'propose_capture', { kind: 'task', text: 'Order spare VFD', due: '2026-12-15', request_id: 'r1' })).structuredContent;
  assert.equal(p.status, 'pending');
  const daily = `01-Daily/${todayIST()}.md`;
  assert.equal(p.target, daily, "work captures go to today's daily note, not 08-AI");
  const again = (await call(app, t.access_token, 'propose_capture', { kind: 'task', text: 'something else', request_id: 'r1' })).structuredContent;
  assert.equal(again.id, p.id, 'same request_id returns the first proposal');
  await assert.rejects(readFile(path.join(dir, daily)), 'nothing written before approval');

  // Approvals page needs its own sign-in.
  let r = await req(app, 'GET', '/mcp/approvals');
  assert.match(await r.text(), /Sign in/);
  r = await req(app, 'POST', '/mcp/approvals/decide', { form: { id: p.id, decision: 'approve' } });
  assert.equal(r.status, 401);
  r = await req(app, 'POST', '/mcp/approvals/login', { form: { password: PASSWORD, code: await code(0) } });
  assert.equal(r.status, 303);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.match(r.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
  const pageHtml = await (await req(app, 'GET', '/mcp/approvals', { headers: { cookie } })).text();
  assert.ok(pageHtml.includes('Order spare VFD'));

  r = await req(app, 'POST', '/mcp/approvals/decide', { headers: { cookie, origin: 'https://evil.example.com' }, form: { id: p.id, decision: 'approve' } });
  assert.equal(r.status, 403, 'cross-site approve refused');
  r = await req(app, 'POST', '/mcp/approvals/decide', { headers: { cookie, origin: 'null', 'sec-fetch-site': 'cross-site' }, form: { id: p.id, decision: 'approve' } });
  assert.equal(r.status, 403, 'cross-site approve refused (fetch metadata)');
  // A real browser posting from our own page: Origin null, Sec-Fetch-Site same-origin.
  r = await req(app, 'POST', '/mcp/approvals/decide', { headers: { cookie, origin: 'null', 'sec-fetch-site': 'same-origin' }, form: { id: p.id, decision: 'approve' } });
  assert.equal(r.status, 303);
  assert.match(decodeURIComponent(r.headers.get('location')), /committed and pushed/);

  const inbox = await readFile(path.join(dir, daily), 'utf8');
  assert.match(inbox, /^# template conveyor\n/, 'created from 90-Templates/Daily.md');
  assert.ok(inbox.includes('## 📝 Work Log\n- [ ] Order spare VFD 📅 2026-12-15\n'));
  const log = execFileSync('git', ['log', '--oneline', '-1', 'main'], { cwd: remote }).toString();
  assert.match(log, /pwis-work: task from connector, new daily note/);

  // Approving twice does not append twice.
  await req(app, 'POST', '/mcp/approvals/decide', { headers: { cookie }, form: { id: p.id, decision: 'approve' } });
  const again2 = await readFile(path.join(dir, daily), 'utf8');
  assert.equal(again2.split('Order spare VFD').length, 2);

  const listed = (await call(app, t.access_token, 'list_proposals', { status: 'applied' })).structuredContent.proposals;
  assert.equal(listed[0].id, p.id);
  assert.ok(listed[0].commit);

  // Disconnect from the page ends the connector's access.
  r = await req(app, 'POST', '/mcp/approvals/disconnect', { headers: { cookie }, form: { cid: t.client_id } });
  assert.equal(r.status, 303);
  assert.equal((await rpc(app, t.access_token, 'ping')).status, 401);
});

test('reject writes nothing; inbox outside the profile side is refused at start', async () => {
  const { app, dir } = await makeApp();
  const t = await connect(app, { step: -1 });
  const p = (await call(app, t.access_token, 'propose_capture', { kind: 'note', title: 'x', text: 'y' })).structuredContent;
  await req(app, 'POST', '/mcp/approvals/login', { form: { password: PASSWORD, code: await code(0) } }).then(async (r) => {
    const cookie = r.headers.get('set-cookie').split(';')[0];
    await req(app, 'POST', '/mcp/approvals/decide', { headers: { cookie }, form: { id: p.id, decision: 'reject' } });
  });
  await assert.rejects(readFile(path.join(dir, `01-Daily/${todayIST()}.md`)));
  await assert.rejects(makeApp({ MCP_INBOX_PATH: 'Personal/x.md' }), /not on the work side/);
  await writeFile(path.join(dir, 'unused.md'), '');
});

test('pull fast-forwards the checkout so reads see new edits', async () => {
  const { app, remote } = await makeApp({}, { git: true });
  const { mkdtemp: mk } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const other = await mk(path.join(tmpdir(), 'pwis-clone-'));
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' });
  g(other, 'clone', '-q', remote, '.');
  await writeFile(path.join(other, '08-AI/New idea.md'), '# Gearbox telemetry idea\n');
  g(other, 'add', '-A'); g(other, 'commit', '-q', '-m', 'idea'); g(other, 'push', '-q');
  assert.equal(await app.proposals.pull(), true);
  const t = await connect(app);
  const r = await call(app, t.access_token, 'search_notes', { query: 'gearbox telemetry' });
  assert.equal(r.structuredContent.results[0].path, '08-AI/New idea.md');
});

test('search_notes: uses the search service when set, falls back to keyword when it is down', async () => {
  const http = await import('node:http');
  let seen = null;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen = { auth: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode: 'auto', results: [
        { path: '02-Projects/A1562.md', match: 'meaning', passage: 'FAT punch list is open.' },
        { path: 'Personal/Health.md', match: 'meaning', passage: 'leak' },
      ] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const key = 's'.repeat(40);
    const { app } = await makeApp({ SEARCH_URL: `http://127.0.0.1:${srv.address().port}`, SEARCH_API_KEY: key });
    const t = await connect(app);
    const tools = (await rpc(app, t.access_token, 'tools/list')).body.result.tools;
    assert.ok(tools.find((x) => x.name === 'search_notes').inputSchema.properties.mode);
    const r = await call(app, t.access_token, 'search_notes', { query: 'late vendor' });
    assert.equal(seen.auth, `Bearer ${key}`);
    assert.equal(seen.body.query, 'late vendor');
    assert.equal(r.structuredContent.mode, 'auto');
    assert.deepEqual(r.structuredContent.results.map((x) => x.path), ['02-Projects/A1562.md']);

    const { app: down } = await makeApp({ SEARCH_URL: 'http://127.0.0.1:9', SEARCH_API_KEY: key });
    const t2 = await connect(down);
    const r2 = await call(down, t2.access_token, 'search_notes', { query: 'conveyor' });
    assert.equal(r2.structuredContent.mode, 'keyword');
    assert.match(r2.structuredContent.note, /keyword results only/);
    assert.ok(r2.structuredContent.results.some((x) => x.path === '02-Projects/A1562.md'));
  } finally { srv.close(); }
});

test('daily note: Work Log insert, template tokens, dates', () => {
  const note = '---\ntype: daily\n---\n# Fri\n\n## 📝 Work Log\n- 09:00 — first\n\n## 🎯 Tasks\n- [ ] x\n';
  assert.equal(insertWorkLog(note, ['- 10:00 — second']), '---\ntype: daily\n---\n# Fri\n\n## 📝 Work Log\n- 09:00 — first\n- 10:00 — second\n\n## 🎯 Tasks\n- [ ] x\n');
  assert.equal(insertWorkLog('# A\r\n\r\n## Work Log\r\n', ['- y']), '# A\r\n\r\n## Work Log\r\n- y\r\n');
  assert.equal(insertWorkLog('# A\n', ['- y']), '# A\n\n## 📝 Work Log\n- y\n');
  const t = renderTemplate('date: {{date:YYYY-MM-DD}}\n# {{date:dddd, D MMMM YYYY}}\n[[{{yesterday:YYYY-MM-DD}}]] [[{{date:gggg-[W]ww}}]] <% tp.date.now("YYYY-MM-DD", 1) %> <% tp.user.x() %>', '2026-12-11');
  assert.equal(t, 'date: 2026-12-11\n# Friday, 11 December 2026\n[[2026-12-10]] [[2026-W50]] 2026-12-12 ');
  assert.equal(formatDate(new Date('2027-01-01T12:00:00Z'), 'gggg-[W]ww'), '2026-W53');
});

test('captures: notes near-verbatim in the Work Log, target appends to an existing note, inbox still configurable', async () => {
  const { app, dir } = await makeApp();
  const t = await connect(app, { step: -1 });
  const n = (await call(app, t.access_token, 'propose_capture', { kind: 'note', text: 'Vendor said the VFD ships Monday.\n# not a heading' })).structuredContent;
  assert.match(n.preview, /^- \d\d:\d\d — Vendor said the VFD ships Monday\.\n    \\# not a heading$/);
  const pt = (await call(app, t.access_token, 'propose_capture', { kind: 'task', text: 'Close punch 5', due: '2026-12-20', target: '02-Projects/A1562.md' })).structuredContent;
  assert.equal(pt.target, '02-Projects/A1562.md');
  for (const bad of ['Personal/Health.md', '00-Dashboard/Team Ratings.md', '02-Projects/Nope.md']) {
    assert.ok((await call(app, t.access_token, 'propose_capture', { kind: 'task', text: 'x', target: bad })).isError, bad);
  }
  const cookie = (await req(app, 'POST', '/mcp/approvals/login', { form: { password: PASSWORD, code: await code(0) } })).headers.get('set-cookie').split(';')[0];
  for (const id of [n.id, pt.id]) await req(app, 'POST', '/mcp/approvals/decide', { headers: { cookie }, form: { id, decision: 'approve' } });
  const proj = await readFile(path.join(dir, '02-Projects/A1562.md'), 'utf8');
  assert.ok(proj.endsWith('- [ ] Undated backlog thing\n- [ ] Close punch 5 📅 2026-12-20\n'));
  const day = await readFile(path.join(dir, `01-Daily/${todayIST()}.md`), 'utf8');
  assert.match(day, /## 📝 Work Log\n- \d\d:\d\d — Vendor said the VFD ships Monday\./);
  const { app: inb, dir: d2 } = await makeApp({ MCP_INBOX_PATH: '05-Ideas/Inbox.md' });
  const t2 = await connect(inb, { step: -1 });
  assert.equal((await call(inb, t2.access_token, 'propose_capture', { kind: 'task', text: 'x' })).structuredContent.target, '05-Ideas/Inbox.md');
  await writeFile(path.join(d2, 'unused.md'), '');
});
