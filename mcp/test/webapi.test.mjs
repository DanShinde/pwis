// Web app data API (/webapi/*): key-only, server-to-server; tasks board writes
// (tick, snooze, recurring), mood, metrics, on-this-day and link suggestions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../lib/app.js';
import { loadConfig } from '../lib/config.js';
import { appendToSection, isoWeek, nextRecurrence, wikilinks } from '../lib/webapi.js';
import { hashPassword } from '../../web/public/js/otp.js';
import { BASE, PASSWORD, TOTP, makeVault } from './helpers.mjs';

const KEY = 'web-api-key-0123456789abcdef';
const NOW = Date.parse('2026-12-11T06:00:00Z'); // 11:30 IST

async function setup({ git = true, extra = {}, fetchImpl } = {}) {
  const { dir, remote } = await makeVault({ git });
  for (const [rel, text] of Object.entries(extra)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
  if (git && Object.keys(extra).length) {
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'extra'], { cwd: dir });
    execFileSync('git', ['push', '-q'], { cwd: dir });
  }
  const cfg = loadConfig({
    PWIS_PROFILE: 'work', MCP_PUBLIC_URL: BASE,
    MCP_PASSWORD_HASH: await hashPassword(PASSWORD, new Uint8Array(16), 10000),
    MCP_TOTP_SECRET: TOTP, MCP_TOKEN_SECRET: 'x'.repeat(40),
    VAULT_DIR: dir, MCP_DATA_DIR: await mkdtemp(path.join(tmpdir(), 'pwis-data-')),
    MCP_GIT: git ? 'on' : 'off', WEB_API_KEY: KEY,
    ...(fetchImpl ? { SEARCH_URL: 'http://search:8660', SEARCH_API_KEY: 'sk' } : {}),
  });
  const app = await createApp(cfg, { now: () => NOW, ...(fetchImpl ? { fetchImpl } : {}) });
  return { app, dir, remote };
}

function call(app, method, p, { json, headers = {}, key = KEY } = {}) {
  const h = new Headers(headers);
  if (key) h.set('authorization', `Bearer ${key}`);
  if (json !== undefined) h.set('content-type', 'application/json');
  return app.fetch(new Request(BASE + p, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json) }));
}

const lastCommit = (dir) => execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir }).toString().trim();
const remoteHead = (dir, remote) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: remote }).toString() === execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString();

test('key only, never from a browser', async () => {
  const { app } = await setup({ git: false });
  assert.equal((await call(app, 'GET', '/webapi/tasks', { key: '' })).status, 401);
  assert.equal((await call(app, 'GET', '/webapi/tasks', { key: `${KEY}x` })).status, 401);
  assert.equal((await call(app, 'GET', '/webapi/tasks', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(app, 'GET', '/webapi/tasks', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 403);
  assert.equal((await call(app, 'GET', '/webapi/nope')).status, 404);
});

test('tasks board: buckets, no habits, no personal side, no ratings', async () => {
  const { app } = await setup({ git: false });
  const r = await (await call(app, 'GET', '/webapi/tasks')).json();
  assert.equal(r.today, '2026-12-11');
  const byText = Object.fromEntries(r.tasks.map((t) => [t.text, t]));
  assert.equal(byText['Send FAT report for A1562'].bucket, 'overdue');
  assert.equal(byText['Close punch item 4'].bucket, 'later');
  assert.equal(byText['Close punch item 4'].project, 'A1562');
  assert.equal(byText['Undated backlog thing'].bucket, 'undated');
  assert.ok(!r.tasks.some((t) => /habit|water/i.test(t.text)));
  assert.ok(!JSON.stringify(r).includes('Personal'));
});

test('tick: line becomes done with today, committed and pushed; stale line is a 409', async () => {
  const { app, dir, remote } = await setup();
  const list = (await (await call(app, 'GET', '/webapi/tasks')).json()).tasks;
  const t = list.find((x) => x.text === 'Send FAT report for A1562');
  const r = await call(app, 'POST', '/webapi/tasks/done', { json: { path: t.path, line: t.line, text: t.text } });
  assert.equal(r.status, 200, await r.clone().text());
  const note = await readFile(path.join(dir, t.path), 'utf8');
  assert.match(note, /- \[x\] Send FAT report for A1562 📅 2026-12-10 ⏫ ✅ 2026-12-11/u);
  assert.match(lastCommit(dir), /^pwis-work: done "Send FAT report/);
  assert.ok(remoteHead(dir, remote), 'pushed');
  // Same tap again: the line is no longer open.
  assert.equal((await call(app, 'POST', '/webapi/tasks/done', { json: { path: t.path, line: t.line, text: t.text } })).status, 409);
  // Can't reach the other side or rating files.
  assert.equal((await call(app, 'POST', '/webapi/tasks/done', { json: { path: 'Personal/Health.md', line: 1, text: 'x' } })).status, 400);
  assert.equal((await call(app, 'POST', '/webapi/tasks/done', { json: { path: '00-Dashboard/Team Ratings.md', line: 1, text: 'x' } })).status, 400);
});

test('tick a recurring task makes the next one above it', async () => {
  const { app, dir } = await setup({ extra: { '02-Projects/Weekly.md': '# Weekly\n\n- [ ] Send status 🔁 every week 📅 2026-12-11\n' } });
  const r = await call(app, 'POST', '/webapi/tasks/done', { json: { path: '02-Projects/Weekly.md', line: 3, text: 'Send status 🔁 every week' } });
  const j = await r.json();
  assert.equal(j.next, '2026-12-18');
  const note = await readFile(path.join(dir, '02-Projects/Weekly.md'), 'utf8');
  assert.match(note, /- \[ \] Send status 🔁 every week 📅 2026-12-18\n- \[x\] Send status 🔁 every week 📅 2026-12-11 ✅ 2026-12-11/u);
});

test('snooze rewrites or adds the due date; only 1, 3 or 7 days', async () => {
  const { app, dir } = await setup();
  const overdue = await call(app, 'POST', '/webapi/tasks/snooze', { json: { path: '01-Daily/2026-12-10.md', line: 7, text: 'Send FAT report for A1562', days: 3 } });
  assert.equal((await overdue.json()).due, '2026-12-14'); // from today, since it was overdue
  const future = await call(app, 'POST', '/webapi/tasks/snooze', { json: { path: '02-Projects/A1562.md', line: 7, text: 'Close punch item 4', days: 7 } });
  assert.equal((await future.json()).due, '2026-12-27'); // from its own due date
  const undated = await call(app, 'POST', '/webapi/tasks/snooze', { json: { path: '02-Projects/A1562.md', line: 8, text: 'Undated backlog thing', days: 1 } });
  assert.equal((await undated.json()).due, '2026-12-12');
  const note = await readFile(path.join(dir, '02-Projects/A1562.md'), 'utf8');
  assert.match(note, /Close punch item 4 📅 2026-12-27 🔺/u);
  assert.match(note, /Undated backlog thing 📅 2026-12-12/u);
  assert.equal((await call(app, 'POST', '/webapi/tasks/snooze', { json: { path: '02-Projects/A1562.md', line: 8, text: 'Undated backlog thing', days: 30 } })).status, 400);
});

test('mood goes into today\'s note, never creates it, and shows in metrics', async () => {
  const { app, dir } = await setup();
  assert.equal((await call(app, 'POST', '/webapi/mood', { json: { score: 4 } })).status, 409);
  await writeFile(path.join(dir, '01-Daily/2026-12-11.md'), '---\ntype: daily\n---\n# Fri\n\n## 📝 Work Log\n- 09:00 — x\n\n## 🎭 Mood\n\n## ✅ Tasks\n');
  const r = await call(app, 'POST', '/webapi/mood', { json: { score: 4, note: 'good FAT\nday' } });
  assert.equal(r.status, 200);
  const note = await readFile(path.join(dir, '01-Daily/2026-12-11.md'), 'utf8');
  assert.match(note, /## 🎭 Mood\n- 11:30 🙂 \(mood:: 4\) — good FAT day\n\n## ✅ Tasks/u);
  assert.equal((await call(app, 'POST', '/webapi/mood', { json: { score: 9 } })).status, 400);
  const m = await (await call(app, 'GET', '/webapi/metrics')).json();
  assert.equal(m.moodToday, 4);
});

test('metrics: tiles, closed per week, habits, projects', async () => {
  const { app } = await setup({ git: false, extra: { '01-Daily/2026-12-09.md': '# Wed\n\n## 📝 Work Log\n- 09:00 — A1562 FAT prep\n- 10:00 — call\n\n- [x] Stretch #habit\n- [ ] Read #habit\n- [x] Fix HMI ✅ 2026-12-09\n' } });
  const m = await (await call(app, 'GET', '/webapi/metrics')).json();
  assert.deepEqual(m.tiles, { open: 3, overdue: 1, dueToday: 0, undated: 1 });
  assert.equal(m.weeks.length, 12);
  assert.equal(m.weeks.at(-1).week, '2026-W50');
  assert.equal(m.weeks.at(-1).closed, 2); // Call vendor (12-09) + Fix HMI
  assert.equal(m.habits.at(-3).date, '2026-12-09');
  assert.equal(m.habits.at(-3).ratio, 0.5);
  assert.equal(m.cadence.find((c) => c.date === '2026-12-09').entries, 2);
  assert.equal(m.projects[0].project, 'A1562');
  assert.equal(m.week.week, '2026-W50');
  assert.ok(!JSON.stringify(m).includes('SECRET'));
});

test('on this day and link suggestions (search service mocked)', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'http://search:8660/search');
    assert.equal(init.headers.authorization, 'Bearer sk');
    return new Response(JSON.stringify({ results: [{ path: '01-Daily/2026-12-10.md' }, { path: 'Personal/Health.md' }, { path: '05-Ideas/Old idea.md' }] }));
  };
  const { app, dir } = await setup({
    fetchImpl,
    extra: {
      '01-Daily/2025-12/2025-12-11.md': '# Last year\n\n## 📝 Work Log\n- 09:00 — First conveyor sketch\n',
      '01-Daily/2026-12-08.md': '# Mon\n\n## 📝 Work Log\n- 09:00 — worked on [[A1562]]\n',
      '05-Ideas/Old idea.md': '# Old idea\n\nConveyor buffer zones.\n',
      '05-Ideas/Punch list method.md': '# Punch list method\n',
    },
  });
  const otd = await (await call(app, 'GET', '/webapi/onthisday')).json();
  assert.equal(otd.years[0].date, '2025-12-11');
  assert.equal(otd.years[0].path, '01-Daily/2025-12/2025-12-11.md');
  assert.equal(otd.years[0].yearsAgo, 1);
  assert.equal(otd.resurfaced.path, '05-Ideas/Old idea.md'); // recent daily and personal skipped
  // A1562 was worked on this week; it mentions "punch list" style text? It names nothing,
  // so its suggestions come from meaning search.
  const links = await (await call(app, 'GET', '/webapi/links')).json();
  const a = links.notes.find((n) => n.path === '02-Projects/A1562.md');
  assert.ok(a.candidates.some((c) => c.path === '05-Ideas/Old idea.md' && c.why === 'close in meaning'));
  assert.ok(!a.candidates.some((c) => c.path.startsWith('Personal/')));
  const add = await call(app, 'POST', '/webapi/links', { json: { from: '02-Projects/A1562.md', to: '05-Ideas/Old idea.md' } });
  assert.equal(add.status, 200);
  assert.match(await readFile(path.join(dir, '02-Projects/A1562.md'), 'utf8'), /## 🔗 Related\n\n- \[\[Old idea\]\]\n$/);
  assert.equal((await (await call(app, 'POST', '/webapi/links', { json: { from: '02-Projects/A1562.md', to: '05-Ideas/Old idea.md' } })).json()).note, 'already linked');
});

test('helpers', () => {
  assert.equal(isoWeek('2026-12-11'), '2026-W50');
  assert.equal(isoWeek('2027-01-01'), '2026-W53');
  assert.equal(nextRecurrence('x 🔁 every 2 weeks', '2026-12-11'), '2026-12-25');
  assert.equal(nextRecurrence('x 🔁 every month', '2027-01-31'), '2027-02-28');
  assert.equal(nextRecurrence('x 🔁 every weekday', '2026-12-11'), '2026-12-14');
  assert.equal(nextRecurrence('x 🔁 every full moon', '2026-12-11'), null);
  assert.equal(appendToSection('# A\n\n## Log\n- a\n\n## Next\nz\n', '## Log', '- b'), '# A\n\n## Log\n- a\n- b\n\n## Next\nz\n');
  assert.equal(appendToSection('# A\n', '## Log', '- b'), '# A\n\n## Log\n\n- b\n');
  assert.deepEqual(wikilinks('[[A1562]] [[02-Projects/B|b]] [[C#h]]'), ['A1562', 'B', 'C']);
});
