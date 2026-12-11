import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { redact as hostRedact } from '../../mcp/lib/vault.js';
import { createGuard } from '../lib/guard.js';
import { redact } from '../lib/redact.js';

async function vault() {
  const root = await mkdtemp(path.join(tmpdir(), 'pwis-agent-vault-'));
  const files = {
    '01-Daily/2026-12-11.md': '# Friday\n- [ ] thing 📅 2026-12-11\n',
    '08-AI/Plan.md': '# Plan\r\nline one\r\n',
    '04-People/Rohit G.md': '# Rohit\n\n## ⭐ Monthly feedback / rating\nSECRET-RATING\n\n## 📝 Notes\nok\n',
    '00-Dashboard/Team Ratings.md': 'SECRET-ROSTER\n',
    'Personal/Health.md': 'PERSONAL-SECRET\n',
    '90-Templates/Daily.md': 'tpl\n',
    '.obsidian/app.json': '{}',
    '08-AI/image.png': 'x',
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const outside = await mkdtemp(path.join(tmpdir(), 'pwis-outside-'));
  await writeFile(path.join(outside, 'secret.md'), 'OUTSIDE-SECRET\n');
  return { root, outside };
}

test('redact matches the host rule', () => {
  const t = '# A\n## Rating\nx\n### sub\ny\n## Notes\nz\n```\n# rating in code\n```\n';
  assert.equal(redact(t), hostRedact(t));
});

test('check: traversal, odd names, sides, skips, ratings, allowlist', async () => {
  const { root } = await vault();
  const g = createGuard({ root, profile: 'work', read: ['*'], write: ['08-AI'] });
  for (const bad of ['../x.md', '08-AI/../../x.md', 'C:/x.md', '08-AI/a.md:stream', '08-AI/CON.md', '08-AI/nul', '08-AI/x.md.', '.obsidian/a.md', '08-AI/*.md', '', '08-AI//a.md']) {
    assert.throws(() => g.check(bad), undefined, bad);
  }
  assert.throws(() => g.check('Personal/Health.md'), /work side/);
  assert.throws(() => g.check('90-Templates/Daily.md'), /never served/);
  assert.throws(() => g.check('00-Dashboard/Team Ratings.md'), /never served/);
  assert.throws(() => g.check('08-AI/image.png'), /only .md/);
  assert.equal(g.check('\\08-AI\\Plan.md'), '08-AI/Plan.md');
  assert.equal(g.check('08-AI/Plan.md', { mode: 'write' }), '08-AI/Plan.md');
  assert.throws(() => g.check('01-Daily/2026-12-11.md', { mode: 'write' }), /write allowlist/);
  const ci = createGuard({ root, profile: 'work', read: ['*'], write: ['08-AI'], caseInsensitive: true });
  assert.throws(() => ci.check('personal/Health.md'), /work side/, 'case trick refused on Windows');
  const p = createGuard({ root, profile: 'personal', read: ['Personal'], write: ['Personal'] });
  assert.throws(() => p.check('08-AI/Plan.md'), /personal side/);
  assert.equal(p.check('Personal/Health.md'), 'Personal/Health.md');
  const narrow = createGuard({ root, profile: 'work', read: ['08-AI'], write: [] });
  assert.throws(() => narrow.check('01-Daily/2026-12-11.md'), /read allowlist/);
  assert.throws(() => narrow.check('08-AI/Plan.md', { mode: 'write' }), /write allowlist/);
});

test('list and read: allowed entries only, ratings cut', async () => {
  const { root } = await vault();
  const g = createGuard({ root, profile: 'work', read: ['*'], write: ['08-AI'] });
  const top = (await g.list('')).entries.map((e) => e.name);
  assert.deepEqual(top.sort(), ['00-Dashboard', '01-Daily', '04-People', '08-AI']);
  const ai = (await g.list('08-AI')).entries.map((e) => e.name);
  assert.deepEqual(ai, ['Plan.md']);
  const r = await g.readText('04-People/Rohit G.md');
  assert.ok(!r.text.includes('SECRET-RATING') && r.text.includes('ok'));
  const narrow = createGuard({ root, profile: 'work', read: ['08-AI'], write: [] });
  assert.deepEqual((await narrow.list('')).entries.map((e) => e.name), ['08-AI']);
  await assert.rejects(narrow.list('01-Daily'), /read allowlist/);
});

test('symlinks and junctions out of the vault are refused', async () => {
  const { root, outside } = await vault();
  const g = createGuard({ root, profile: 'work', read: ['*'], write: ['08-AI'] });
  try {
    await symlink(outside, path.join(root, '08-AI', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e.code === 'EPERM') return; // no symlink rights on this runner
    throw e;
  }
  await assert.rejects(g.readText('08-AI/link/secret.md'), /links and junctions/);
  await assert.rejects(g.write({ op: 'create', path: '08-AI/link/new.md', text: 'x' }), /links and junctions/);
  assert.ok(!(await g.list('08-AI')).entries.some((e) => e.name === 'link'));
});

test('writes: create, append keeps line endings, replace backs up, move', async () => {
  const { root } = await vault();
  const backupDir = path.join(root, '..', `bk-${path.basename(root)}`);
  const g = createGuard({ root, profile: 'work', read: ['*'], write: ['08-AI'], backupDir });
  assert.equal((await g.write({ op: 'create', path: '08-AI/New/Idea.md', text: '# Idea\n' })).note, 'created');
  await assert.rejects(g.write({ op: 'create', path: '08-AI/New/Idea.md', text: 'again' }), /already exists/);
  await g.write({ op: 'append', path: '08-AI/Plan.md', text: 'line two\nline three' });
  assert.equal(await readFile(path.join(root, '08-AI/Plan.md'), 'utf8'), '# Plan\r\nline one\r\nline two\r\nline three');
  const r = await g.write({ op: 'replace', path: '08-AI/Plan.md', text: 'fresh\n' });
  assert.match(r.note, /old copy/);
  assert.equal((await readdir(backupDir)).length, 1);
  await assert.rejects(g.write({ op: 'replace', path: '08-AI/Missing.md', text: 'x' }), /no such file/);
  await g.write({ op: 'move', path: '08-AI/New/Idea.md', to: '08-AI/Archive/Idea.md' });
  assert.equal(await readFile(path.join(root, '08-AI/Archive/Idea.md'), 'utf8'), '# Idea\n');
  await assert.rejects(g.write({ op: 'move', path: '08-AI/Archive/Idea.md', to: '01-Daily/Idea.md' }), /write allowlist/);
  await assert.rejects(g.write({ op: 'append', path: '01-Daily/2026-12-11.md', text: 'x' }), /write allowlist/);
  await assert.rejects(g.write({ op: 'delete', path: '08-AI/Plan.md' }), /unknown op/);
});
