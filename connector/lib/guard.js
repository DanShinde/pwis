// The only way the agent touches files: every path is checked here first.
//
// A path is allowed only when ALL of these hold:
//   - vault-relative, no "..", ".", empty, dot-prefixed or trailing-dot/space
//     segments, no drive letters, ":" (alternate data streams), wildcards or
//     reserved device names (CON, NUL, COM1 ...)
//   - on this link's side of the vault: work = everything except Personal/,
//     personal = Personal/ only (case-insensitive on Windows)
//   - inside one of this link's allowlisted roots (read or write list)
//   - not a machine/template folder, not the Team Ratings file; .md/.txt files only
//   - no symlink or junction anywhere on the way, and the real path stays
//     under the real vault root
// Reads cut people-rating sections. Replaces keep a backup of the old file.

import { appendFile, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redact } from './redact.js';

const ALWAYS_SKIP = ['.git', '.obsidian', '.trash', '.claude', '.okf', '.github', 'Capacities_data', '99-Attachments', '90-Templates'];
const RATING_FILES = [/^00-Dashboard\/Team Ratings\.md$/i];
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;
const FILE_EXT = /\.(md|txt)$/i;
const MAX_READ_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 200 * 1024;

export class GuardError extends Error {}

export function createGuard({ root, profile, read: readList = [], write: writeList = [], backupDir = '', caseInsensitive = process.platform === 'win32' }) {
  if (!['work', 'personal'].includes(profile)) throw new GuardError('profile must be work or personal');
  if (!root || !path.isAbsolute(root)) throw new GuardError('vault root must be an absolute path');
  const fold = (s) => (caseInsensitive ? s.toLowerCase() : s);
  const cleanRoots = (list) => list.map((r) => String(r).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter((r) => r === '*' || (r && !r.split('/').some((s) => s === '..' || s === '.' || s === '')));
  const readRoots = cleanRoots(readList);
  const writeRoots = cleanRoots(writeList);

  /** Pure string checks; returns the clean vault-relative path. */
  function check(input, { mode = 'read', file = true, allowRoot = false } = {}) {
    let rel = String(input ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!rel) {
      if (allowRoot && mode === 'read') return '';
      throw new GuardError('path is required');
    }
    if (rel.length > 240) throw new GuardError('path too long');
    if (/[:*?"<>|\0-\x1f]/.test(rel)) throw new GuardError('path has characters that are not allowed');
    const segs = rel.split('/');
    for (const s of segs) {
      if (!s || s === '.' || s === '..' || s.startsWith('.') || /[. ]$/.test(s)) throw new GuardError('path must stay inside the vault');
      if (RESERVED.test(s)) throw new GuardError('reserved Windows name');
    }
    const f = fold(rel);
    const inPersonal = f === fold('Personal') || f.startsWith(fold('Personal/'));
    if (profile === 'work' && inPersonal) throw new GuardError('Personal/ is not on the work side');
    if (profile === 'personal' && !inPersonal) throw new GuardError('only Personal/ is on the personal side');
    for (const s of ALWAYS_SKIP) if (f === fold(s) || f.startsWith(fold(s) + '/')) throw new GuardError('that folder is never served');
    if (RATING_FILES.some((re) => re.test(rel))) throw new GuardError('that file is never served');
    if (file && !FILE_EXT.test(rel)) throw new GuardError('only .md and .txt files');
    const roots = mode === 'write' ? writeRoots : readRoots;
    const inRoot = roots.some((r) => r === '*' || f === fold(r) || f.startsWith(fold(r) + '/'));
    if (!inRoot) throw new GuardError(`${rel} is outside this PC's ${mode} allowlist`);
    return rel;
  }

  let realRoot = null;
  async function rootReal() {
    if (!realRoot) realRoot = await realpath(root);
    return realRoot;
  }

  /** Filesystem checks: no symlink/junction on the way, real path under the root. Returns the absolute path. */
  async function resolve(rel) {
    const base = await rootReal();
    let cur = base;
    for (const seg of rel ? rel.split('/') : []) {
      cur = path.join(cur, seg);
      let st;
      try { st = await lstat(cur); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
      if (st.isSymbolicLink()) throw new GuardError('links and junctions are not followed');
    }
    const abs = rel ? path.join(base, ...rel.split('/')) : base;
    // Find the deepest existing ancestor and make sure its real path is under the root.
    let probe = abs;
    for (;;) {
      try {
        const real = await realpath(probe);
        const r = fold(real);
        const b = fold(base);
        if (r !== b && !r.startsWith(b.endsWith(path.sep) ? b : b + path.sep)) throw new GuardError('path leaves the vault');
        break;
      } catch (e) {
        if (e instanceof GuardError) throw e;
        if (e.code !== 'ENOENT') throw e;
        const up = path.dirname(probe);
        if (up === probe) throw new GuardError('vault root is missing');
        probe = up;
      }
    }
    return abs;
  }

  const visibleEntry = (rel, name) => {
    try { check(rel ? `${rel}/${name}` : name, { file: false }); return true; } catch { return false; }
  };

  async function list(input) {
    const rel = check(input, { mode: 'read', file: false, allowRoot: true });
    // The top folder itself is not in any root: list only its allowed children.
    const abs = await resolve(rel);
    const items = await readdir(abs, { withFileTypes: true });
    const entries = [];
    for (const d of items) {
      if (d.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        // Show a folder when it is inside a root, or leads to one.
        const f = fold(childRel);
        const leads = readRoots.some((r) => r === '*' || fold(r).startsWith(f + '/') || fold(r) === f || f.startsWith(fold(r) + '/'));
        if (leads && visibleEntry(rel, d.name)) entries.push({ name: d.name, type: 'dir' });
      } else if (d.isFile() && FILE_EXT.test(d.name)) {
        try { check(childRel, { mode: 'read' }); } catch { continue; }
        const st = await stat(path.join(abs, d.name));
        entries.push({ name: d.name, type: 'file', size: st.size, modified: st.mtime.toISOString() });
      }
      if (entries.length >= 500) break;
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { path: rel, entries };
  }

  async function readText(input, maxChars = 20000) {
    const rel = check(input, { mode: 'read' });
    const abs = await resolve(rel);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new GuardError('no such file');
    if (st.size > MAX_READ_BYTES) throw new GuardError('file is over 1 MB');
    const text = redact(await readFile(abs, 'utf8'));
    const max = Math.min(Math.max(Number(maxChars) || 20000, 500), 100000);
    return { path: rel, text: text.slice(0, max), truncated: text.length > max, modified: st.mtime.toISOString() };
  }

  async function ensureDir(rel) {
    const dirRel = rel.split('/').slice(0, -1).join('/');
    if (!dirRel) return;
    await resolve(dirRel);
    await mkdir(path.join(await rootReal(), ...dirRel.split('/')), { recursive: true });
    await resolve(dirRel); // again, after creating
  }

  function sizeOk(text) {
    if (typeof text !== 'string' || !text.length) throw new GuardError('text is required');
    if (Buffer.byteLength(text) > MAX_WRITE_BYTES) throw new GuardError('text is over 200 KB');
  }

  // Obsidian on Windows is happy with \n; keep what the file already uses.
  async function eolFor(abs) {
    try { return (await readFile(abs, 'utf8')).includes('\r\n') ? '\r\n' : '\n'; } catch { return '\n'; }
  }

  async function write(job) {
    if (!['create', 'append', 'replace', 'move'].includes(job.op)) throw new GuardError(`unknown op ${job.op}`);
    const rel = check(job.path, { mode: 'write' });
    if (job.op === 'move') {
      const to = check(job.to, { mode: 'write' });
      const from = await resolve(rel);
      const dest = await resolve(to);
      if (!(await stat(from).catch(() => null))?.isFile()) throw new GuardError('no such file');
      if (await stat(dest).catch(() => null)) throw new GuardError('target already exists');
      await ensureDir(to);
      await rename(from, dest);
      return { note: `moved to ${to}` };
    }
    sizeOk(job.text);
    const abs = await resolve(rel);
    if (job.op === 'create') {
      await ensureDir(rel);
      try {
        await writeFile(abs, job.text, { encoding: 'utf8', flag: 'wx' });
      } catch (e) {
        if (e.code === 'EEXIST') throw new GuardError('file already exists (use append or replace)');
        throw e;
      }
      return { note: 'created' };
    }
    const st = await stat(abs).catch(() => null);
    if (job.op === 'append') {
      if (st && !st.isFile()) throw new GuardError('not a file');
      await ensureDir(rel);
      const eol = await eolFor(abs);
      const text = job.text.replace(/\r?\n/g, eol);
      let lead = '';
      if (st && st.size) {
        const cur = await readFile(abs, 'utf8');
        if (!cur.endsWith('\n')) lead = eol;
      }
      await appendFile(abs, lead + text, 'utf8');
      return { note: st ? 'appended' : 'created by append' };
    }
    if (job.op === 'replace') {
      if (!st?.isFile()) throw new GuardError('no such file (use create)');
      let note = 'replaced';
      if (backupDir) {
        await mkdir(backupDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const name = `${stamp}__${rel.replace(/\//g, '__')}`;
        await copyFile(abs, path.join(backupDir, name));
        note = `replaced; old copy in backups\\${name}`;
      }
      const eol = await eolFor(abs);
      const tmp = `${abs}.pwis-tmp`;
      await writeFile(tmp, job.text.replace(/\r?\n/g, eol), 'utf8');
      await rename(tmp, abs);
      return { note };
    }
    throw new GuardError(`unknown op ${job.op}`);
  }

  return { check, resolve, list, readText, write, readRoots, writeRoots };
}
