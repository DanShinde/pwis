// Write path: a connector can only PROPOSE a capture. Nothing touches the vault
// until Dan approves it on the approvals page (/mcp/approvals, his own sign-in).
// Where it goes follows the vault's own rules (MyVault CLAUDE.md): on the work
// side, by default the Work Log of that day's daily note (created from the
// template when missing); with `target`, appended to an existing note such as a
// project or meeting note. The personal side keeps its inbox note. Then it is
// committed to MyVault through Git, like Hermes' own writes.

import { execFile } from 'node:child_process';
import { access, appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { insertWorkLog, minimalDaily, renderTemplate, timeIST } from './daily.js';
import { todayIST } from './vault.js';

const run = promisify(execFile);
const MAX_TASK = 500;
const MAX_NOTE = 8000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRIORITY = { highest: '🔺', high: '⏫', medium: '🔼' };

export class ProposalError extends Error {}

function id() {
  return `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Validates and normalises a capture; returns { kind, line or block, preview, defaultedDue }. */
export function buildCapture(input, today = todayIST()) {
  const kind = input.kind === 'note' ? 'note' : input.kind === 'task' ? 'task' : null;
  if (!kind) throw new ProposalError('kind must be "task" or "note"');
  const text = String(input.text || '').replace(/\r/g, '').trim();
  if (!text) throw new ProposalError('text is required');

  if (kind === 'task') {
    const one = text.replace(/\s*\n\s*/g, ' ').replace(/^[-*]\s*\[.\]\s*/, '');
    if (one.length > MAX_TASK) throw new ProposalError(`task text is over ${MAX_TASK} characters`);
    if (/[📅✅⏳🛫]/u.test(one)) throw new ProposalError('give the due date in "due", not inside the text');
    const due = input.due ? String(input.due) : today;
    if (!DATE_RE.test(due)) throw new ProposalError('due must be YYYY-MM-DD');
    const prio = PRIORITY[input.priority] ? ` ${PRIORITY[input.priority]}` : '';
    const line = `- [ ] ${one}${prio} 📅 ${due}`;
    return { kind, block: `${line}\n`, lines: [line], preview: line, defaultedDue: !input.due };
  }

  if (text.length > MAX_NOTE) throw new ProposalError(`note text is over ${MAX_NOTE} characters`);
  const title = String(input.title || '').replace(/[\r\n#]/g, ' ').trim().slice(0, 120) || 'Captured note';
  const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  // Headings inside captured text are pushed down a level so they stay under this entry.
  const body = text.replace(/^(#{1,5})\s/gm, '#$1 ');
  const block = `\n## ${stamp} · ${title}\n\n${body}\n`;
  // Work Log form: one bullet, the text kept near-verbatim, further lines nested under it.
  const given = String(input.title || '').replace(/[\r\n#]/g, ' ').trim().slice(0, 120);
  const [first, ...rest] = text.split('\n');
  const lines = [`- ${timeIST()} — ${given ? `**${given}** ` : ''}${first.replace(/^#+\s*/, '')}`, ...rest.map((l) => (l.trim() ? `    ${l.replace(/^(#{1,6})\s/, '\\$1 ')}` : ''))].filter((l, i, a) => l !== '' || (a[i + 1] !== undefined && a[i + 1] !== ''));
  return { kind, block, lines, preview: lines.join('\n'), inboxPreview: block.trim(), defaultedDue: false };
}

export function createProposals(cfg, store, vault) {
  const daily = cfg.inboxPath === 'daily';
  const inboxRel = daily ? '' : cfg.inboxPath;
  if (inboxRel && !vault.allowed(inboxRel)) throw new Error(`MCP_INBOX_PATH ${inboxRel} is not on the ${cfg.profile} side of the vault`);
  const exists = (rel) => access(path.join(vault.root, rel)).then(() => true, () => false);

  /** Where a capture goes: { target, mode: 'daily' | 'append' }. */
  async function placement(input) {
    if (input.target) {
      const rel = vault.cleanPath(input.target);
      if (!(await exists(rel))) throw new ProposalError(`${rel} does not exist; give an existing note, or leave target empty for today's daily note`);
      return { target: rel, mode: 'append' };
    }
    if (daily) return { target: `01-Daily/${todayIST()}.md`, mode: 'daily' };
    return { target: inboxRel, mode: 'append' };
  }

  async function propose(input, cid) {
    const cap = buildCapture(input);
    const where = await placement(input);
    const requestId = input.request_id ? String(input.request_id).slice(0, 100) : '';
    const block = where.mode === 'daily' ? `${cap.lines.join('\n')}\n` : cap.block;
    const preview = where.mode === 'daily' ? cap.preview : (cap.inboxPreview || cap.preview);
    return store.update((d) => {
      // Idempotent: the same request id, or the same pending task, returns the first proposal.
      const dup = d.proposals.find((p) => (requestId && p.requestId === requestId) || (p.status === 'pending' && cap.kind === 'task' && p.preview === preview && p.target === where.target));
      if (dup) return { ...view(dup), duplicate: true };
      const p = { id: id(), kind: cap.kind, block, preview, defaultedDue: cap.defaultedDue, target: where.target, mode: where.mode, requestId, cid, status: 'pending', created: Date.now() };
      d.proposals.push(p);
      return view(p);
    });
  }

  function list(status = 'pending', limit = 20) {
    const all = store.data.proposals.filter((p) => status === 'all' || p.status === status);
    return all.slice(-Math.max(1, Math.min(Number(limit) || 20, 100))).reverse().map(view);
  }

  async function decide(pid, decision) {
    const p = store.data.proposals.find((x) => x.id === pid);
    if (!p) throw new ProposalError('no such proposal');
    if (p.status !== 'pending') return view(p);
    if (decision === 'reject') {
      await store.update(() => { p.status = 'rejected'; p.decided = Date.now(); });
      return view(p);
    }
    // Mark first so a double click can't append twice.
    await store.update(() => { p.status = 'applying'; });
    try {
      const result = await apply(p);
      await store.update(() => { Object.assign(p, result, { decided: Date.now() }); });
    } catch (e) {
      await store.update(() => { p.status = 'pending'; p.error = String(e.message || e).slice(0, 300); });
    }
    return view(p);
  }

  async function git(args) {
    const cred = cfg.gitCredentials;
    let hasCred = false;
    if (cred) { try { await access(cred); hasCred = (await stat(cred)).size > 0; } catch { hasCred = false; } }
    const base = ['-c', 'user.name=PWIS connector', '-c', `user.email=pwis-${cfg.profile}@users.noreply.github.com`, '-c', 'credential.helper='];
    if (hasCred) base.push('-c', `credential.helper=store --file=${cred}`);
    return run('git', [...base, ...args], {
      cwd: vault.root, timeout: 60000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', GIT_TERMINAL_PROMPT: '0' },
    });
  }

  /** Adds the entry to that day's Work Log; creates the daily note from the template when missing. */
  async function writeDaily(p) {
    const ymd = p.target.slice('01-Daily/'.length, -3);
    // After a month rollover the note sits in 01-Daily/YYYY-MM/; filenames never change.
    const archived = `01-Daily/${ymd.slice(0, 7)}/${ymd}.md`;
    if (!(await exists(p.target)) && await exists(archived)) p.target = archived;
    const abs = path.join(vault.root, p.target);
    let text;
    let created = false;
    if (await exists(p.target)) {
      text = await readFile(abs, 'utf8');
    } else {
      const tpl = await readFile(path.join(vault.root, '90-Templates', 'Daily.md'), 'utf8').catch(() => '');
      text = tpl ? renderTemplate(tpl, ymd) : minimalDaily(ymd);
      created = true;
      await mkdir(path.dirname(abs), { recursive: true });
    }
    await writeFile(abs, insertWorkLog(text, p.block.replace(/\n$/, '').split('\n')), 'utf8');
    return created;
  }

  async function apply(p) {
    const isGit = cfg.git !== false && await access(path.join(vault.root, '.git')).then(() => true, () => false);
    if (isGit) await git(['pull', '-q', '--rebase', '--autostash']).catch(() => {});
    let created = false;
    if (p.mode === 'daily') {
      created = await writeDaily(p);
    } else {
      const abs = path.join(vault.root, p.target);
      await mkdir(path.dirname(abs), { recursive: true });
      const has = await access(abs).then(() => true, () => false);
      const isInbox = p.target === inboxRel;
      if (!has && !isInbox) throw new ProposalError(`${p.target} no longer exists`);
      const header = has ? '' : `---\ntype: idea\nsource: vault\ntags: [pwis-inbox]\n---\n\n# PWIS inbox (${cfg.profile})\n\nCaptures approved from Claude connectors. Move or tick them like any other note.\n\n`;
      let lead = '';
      if (has) { const cur = await readFile(abs, 'utf8'); if (cur && !cur.endsWith('\n')) lead = '\n'; }
      await appendFile(abs, header + lead + p.block, 'utf8');
    }
    if (!isGit) return { status: 'applied', note: 'the vault is not a Git checkout, so nothing was committed' };
    await git(['add', '--', p.target]);
    await git(['commit', '-q', '-m', `pwis-${cfg.profile}: ${p.kind} from connector${created ? ', new daily note' : ''} (${p.id})`, '--', p.target]);
    const sha = (await git(['rev-parse', '--short', 'HEAD'])).stdout.trim();
    try {
      await git(['push', '-q']);
    } catch {
      try {
        await git(['pull', '-q', '--rebase', '--autostash']);
        await git(['push', '-q']);
      } catch (e) {
        return { status: 'applied', commit: sha, note: `committed on the host, push failed (${String(e.stderr || e.message).split('\n')[0].slice(0, 160)}); the next push carries it` };
      }
    }
    return { status: 'applied', commit: sha, note: 'committed and pushed' };
  }

  function view(p) {
    return {
      id: p.id, kind: p.kind, status: p.status, target: p.target, preview: p.preview,
      created: new Date(p.created).toISOString(),
      ...(p.defaultedDue ? { due_defaulted_to_today: true } : {}),
      ...(p.decided ? { decided: new Date(p.decided).toISOString() } : {}),
      ...(p.commit ? { commit: p.commit } : {}),
      ...(p.note ? { note: p.note } : {}),
      ...(p.error ? { error: p.error } : {}),
    };
  }

  /** Fast-forward the checkout so reads see recent edits from Obsidian. Never merges or rebases. */
  async function pull() {
    if (cfg.git === false) return false;
    if (!(await access(path.join(vault.root, '.git')).then(() => true, () => false))) return false;
    try { await git(['pull', '-q', '--ff-only']); return true; } catch { return false; }
  }

  /**
   * Commits files Dan changed himself from the web app (tick, snooze, mood, link)
   * and pushes. Same identity and credentials as approved captures.
   */
  async function commitFiles(files, message) {
    const isGit = cfg.git !== false && await access(path.join(vault.root, '.git')).then(() => true, () => false);
    if (!isGit) return { note: 'the vault is not a Git checkout, so nothing was committed' };
    await git(['add', '--', ...files]);
    await git(['commit', '-q', '-m', message, '--', ...files]);
    const sha = (await git(['rev-parse', '--short', 'HEAD'])).stdout.trim();
    try {
      await git(['push', '-q']);
    } catch {
      try {
        await git(['pull', '-q', '--rebase', '--autostash']);
        await git(['push', '-q']);
      } catch (e) {
        return { commit: sha, note: `saved on the host, push failed (${String(e.stderr || e.message).split('\n')[0].slice(0, 160)}); the next push carries it` };
      }
    }
    return { commit: sha, note: 'saved and pushed' };
  }

  /** Rebase onto the remote before a web-app edit, so the line numbers match the latest note. */
  async function syncForEdit() {
    if (cfg.git === false) return;
    if (!(await access(path.join(vault.root, '.git')).then(() => true, () => false))) return;
    await git(['pull', '-q', '--rebase', '--autostash']).catch(() => {});
  }

  return { propose, list, decide, pull, inboxRel, daily, commitFiles, syncForEdit };
}
