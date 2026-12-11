// Read-only view of ONE profile's MyVault checkout.
//
// Guards, in order: paths stay inside the vault (no "..", no symlinks out), only
// Markdown, never the other profile's side, never machine/archive folders, and
// people-rating content is cut before anything leaves this module (DECISIONS:
// "Exclude rating sections from indexes and model context").

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 20000;

// Folders never served. Templates are noise; Capacities_data is a raw export.
const ALWAYS_SKIP = ['.git', '.obsidian', '.trash', '.claude', '.okf', '.github', 'Capacities_data', '99-Attachments', '90-Templates'];

// Whole files that are about rating people.
const RATING_FILES = [/^00-Dashboard\/Team Ratings\.md$/i];
// Headings whose section (down to the next heading of the same or higher level) is cut.
const RATING_HEADING = /\b(rating|ratings|appraisal|feedback\s*\/\s*rating|performance review|parameters?)\b/i;

export class VaultError extends Error {
  constructor(message) { super(message); this.name = 'VaultError'; }
}

export function createVault({ dir, profile, exclude = [] }) {
  if (!dir) throw new Error('vault dir missing');
  const root = path.resolve(dir);
  const skip = [...ALWAYS_SKIP, ...exclude].map((s) => s.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  const cache = new Map(); // rel -> { mtimeMs, size, text }

  /** Is this vault-relative path on this profile's side and not excluded? */
  function allowed(rel) {
    const r = rel.replace(/\\/g, '/');
    if (r.split('/').some((seg) => seg === '..' || seg === '')) return false;
    const inPersonal = r === 'Personal' || r.startsWith('Personal/');
    if (profile === 'work' && inPersonal) return false;
    if (profile === 'personal' && !inPersonal) return false;
    for (const s of skip) {
      if (r === s || r.startsWith(s + '/')) return false;
    }
    if (r.split('/').some((seg) => seg.startsWith('.'))) return false;
    return true;
  }

  function isRatingFile(rel) {
    return RATING_FILES.some((re) => re.test(rel));
  }

  /** Normalises user input to a safe vault-relative .md path, or throws. */
  function cleanPath(input) {
    let p = String(input || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!p) throw new VaultError('path is required');
    if (p.length > 400) throw new VaultError('path too long');
    if (!p.toLowerCase().endsWith('.md')) p += '.md';
    const norm = path.posix.normalize(p);
    if (norm.startsWith('../') || norm === '..' || path.posix.isAbsolute(norm)) throw new VaultError('path must stay inside the vault');
    if (!allowed(norm) || isRatingFile(norm)) throw new VaultError('that note is not available on this profile');
    return norm;
  }

  async function resolveInside(rel) {
    const abs = path.join(root, rel);
    let real;
    try { real = await realpath(abs); } catch { throw new VaultError(`note not found: ${rel}`); }
    const realRoot = await realpath(root);
    // A symlink that points elsewhere (even elsewhere inside the vault) is refused,
    // so the side and rating checks on `rel` always describe the file served.
    if (real !== path.join(realRoot, rel)) throw new VaultError('path must stay inside the vault');
    return real;
  }

  async function loadText(rel, abs) {
    const st = await stat(abs);
    if (!st.isFile()) throw new VaultError(`not a note: ${rel}`);
    if (st.size > MAX_FILE_BYTES) return { text: '', mtimeMs: st.mtimeMs, size: st.size, tooBig: true };
    const hit = cache.get(rel);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
    const text = redact(await readFile(abs, 'utf8'));
    const entry = { text, mtimeMs: st.mtimeMs, size: st.size };
    cache.set(rel, entry);
    return entry;
  }

  /** Every allowed .md file: [{ rel, abs, mtimeMs, size }]. Symlinks are skipped. */
  async function listFiles(folder = '') {
    const start = folder ? path.posix.normalize(String(folder).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')) : '';
    if (start && (start.startsWith('..') || !allowed(start))) throw new VaultError('that folder is not available on this profile');
    const out = [];
    const walk = async (relDir) => {
      let entries;
      try { entries = await readdir(path.join(root, relDir), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= MAX_FILES) return;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (!allowed(rel)) continue;
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) await walk(rel);
        else if (e.isFile() && e.name.toLowerCase().endsWith('.md') && !isRatingFile(rel)) {
          const abs = path.join(root, rel);
          const st = await lstat(abs);
          out.push({ rel, abs, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
    };
    await walk(start);
    return out;
  }

  async function readNote(input, maxChars = 20000) {
    const rel = cleanPath(input);
    const abs = await resolveInside(rel);
    const { text, tooBig, mtimeMs } = await loadText(rel, abs);
    if (tooBig) throw new VaultError(`note is larger than ${MAX_FILE_BYTES / 1024} KB`);
    const limit = Math.max(500, Math.min(Number(maxChars) || 20000, 100000));
    return {
      path: rel,
      modified: new Date(mtimeMs).toISOString(),
      truncated: text.length > limit,
      content: text.slice(0, limit),
    };
  }

  /** Whole redacted text of one allowed note, for the search indexer. Null when too big. */
  async function readFull(input) {
    const rel = cleanPath(input);
    const abs = await resolveInside(rel);
    const { text, tooBig, mtimeMs } = await loadText(rel, abs);
    return tooBig ? null : { path: rel, text, mtimeMs };
  }

  async function search(query, { limit = 8, folder = '' } = {}) {
    const terms = tokenize(query);
    if (!terms.length) throw new VaultError('query needs at least one word of 2+ characters');
    const files = await listFiles(folder);
    const scored = [];
    for (const f of files) {
      const { text, tooBig } = await loadText(f.rel, f.abs);
      if (tooBig || !text) continue;
      const lower = text.toLowerCase();
      const name = f.rel.toLowerCase();
      let score = 0;
      let matched = 0;
      for (const t of terms) {
        const n = countOf(lower, t);
        if (n) matched += 1;
        score += Math.min(n, 10) + (name.includes(t) ? 8 : 0);
      }
      if (!matched) continue;
      score *= matched / terms.length; // reward notes that hold every word
      scored.push({ f, score, text });
    }
    scored.sort((a, b) => b.score - a.score || b.f.mtimeMs - a.f.mtimeMs);
    const n = Math.max(1, Math.min(Number(limit) || 8, 25));
    return scored.slice(0, n).map(({ f, score, text }) => ({
      path: f.rel,
      score: Math.round(score * 10) / 10,
      modified: new Date(f.mtimeMs).toISOString(),
      snippets: snippets(text, terms),
    }));
  }

  async function listNotes({ folder = '', limit = 30 } = {}) {
    const files = await listFiles(folder);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const n = Math.max(1, Math.min(Number(limit) || 30, 200));
    return { total: files.length, notes: files.slice(0, n).map((f) => ({ path: f.rel, modified: new Date(f.mtimeMs).toISOString() })) };
  }

  async function listTasks({ status = 'open', dueBefore = '', dueAfter = '', folder = '', limit = 50, today = todayIST() } = {}) {
    const files = await listFiles(folder);
    const out = [];
    for (const f of files) {
      const { text, tooBig } = await loadText(f.rel, f.abs);
      if (tooBig || !text) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const t = parseTask(lines[i]);
        if (!t) continue;
        if (/#habit\b/.test(t.text)) continue;
        if (status === 'open' && t.done) continue;
        if (status === 'done' && !t.done) continue;
        if (status === 'overdue' && (t.done || !t.due || t.due >= today)) continue;
        if (dueBefore && (!t.due || t.due > dueBefore)) continue;
        if (dueAfter && (!t.due || t.due < dueAfter)) continue;
        out.push({ ...t, path: f.rel, line: i + 1 });
      }
    }
    // Dated first (soonest first), then undated; priority breaks ties.
    const prio = { highest: 0, high: 1, medium: 2, low: 4 };
    out.sort((a, b) => (a.due || '9999') .localeCompare(b.due || '9999') || (prio[a.priority] ?? 3) - (prio[b.priority] ?? 3));
    const n = Math.max(1, Math.min(Number(limit) || 50, 300));
    return { total: out.length, today, tasks: out.slice(0, n) };
  }

  return { root, allowed, cleanPath, isRatingFile, listFiles, readNote, readFull, search, listNotes, listTasks };
}

// ------------------------------------------------------------ helpers (exported for tests)

/** Cuts people-rating sections: any heading that names a rating, down to the next heading of the same or higher level. */
export function redact(text) {
  const lines = String(text).split('\n');
  const out = [];
  let cutLevel = 0;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = !inFence && /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      if (cutLevel && level <= cutLevel) cutLevel = 0;
      if (!cutLevel && RATING_HEADING.test(h[2])) {
        cutLevel = level;
        out.push(line, '*(section withheld: people ratings stay out of model context)*');
        continue;
      }
    }
    if (!cutLevel) out.push(line);
  }
  return out.join('\n');
}

const TASK_RE = /^\s*[-*]\s+\[([ xX/-])\]\s+(.*)$/;
export function parseTask(line) {
  const m = TASK_RE.exec(line);
  if (!m) return null;
  const raw = m[2].trim();
  if (!raw) return null;
  const due = /📅\s*(\d{4}-\d{2}-\d{2})/u.exec(raw)?.[1] || '';
  const doneOn = /✅\s*(\d{4}-\d{2}-\d{2})/u.exec(raw)?.[1] || '';
  const priority = raw.includes('🔺') ? 'highest' : raw.includes('⏫') ? 'high' : raw.includes('🔼') ? 'medium' : raw.includes('🔽') ? 'low' : '';
  const text = raw.replace(/\s*(📅|✅|⏳|🛫|➕)\s*\d{4}-\d{2}-\d{2}/gu, '').replace(/[🔺⏫🔼🔽]/gu, '').replace(/\s{2,}/g, ' ').trim();
  return { text, done: m[1].toLowerCase() === 'x' || m[1] === '-', cancelled: m[1] === '-', due, doneOn, priority };
}

export function tokenize(q) {
  return [...new Set(String(q || '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((t) => t.length >= 2))].slice(0, 12);
}

function countOf(hay, needle) {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1 && n < 50; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

function snippets(text, terms, max = 3) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const l = lines[i].toLowerCase();
    if (terms.some((t) => l.includes(t))) {
      const s = lines[i].trim();
      if (s) out.push({ line: i + 1, text: s.length > 240 ? s.slice(0, 240) + '…' : s });
    }
  }
  return out;
}

export function todayIST(now = Date.now()) {
  return new Date(now + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}
