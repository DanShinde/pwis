// Data API for THIS profile's web app (web/): the Tasks board, Insights (metrics,
// mood, week recap), on-this-day and link suggestions. Obsitant had these as
// Cloud Functions; here they live beside the connector because it already holds
// this profile's vault checkout and the Git credentials to push.
//
// Reached only through Caddy at /webapi/*, and only by the web app's server side
// (Cloudflare Pages), which sends this profile's HERMES_API_KEY as a bearer key.
// A browser can't call it: requests that carry Origin or Fetch Metadata headers
// are refused, and the key never reaches the browser.
//
// Writes are Dan's own taps in his signed-in app (tick, snooze, mood, + link), so
// they are applied directly, each as one small Git commit. They only ever change
// the one line or section they name, after checking it still says what the app
// showed; anything else is a 409.

import { timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { json } from './http.js';
import { parseTask, todayIST, VaultError } from './vault.js';

const DAY = 86400000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MOOD_FACES = ['', '😞', '😕', '😐', '🙂', '😊'];
const MAX_BODY = 16 * 1024;

export class WebApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ------------------------------------------------------------ date helpers (IST)

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function addMonths(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

/** ISO week id (YYYY-Www) of a date. */
export function isoWeek(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Mon = 0
  d.setUTCDate(d.getUTCDate() - dow + 3); // Thursday of this week
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d - jan4) / DAY - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function nowTimeIST(now = Date.now()) {
  return new Date(now + 5.5 * 3600 * 1000).toISOString().slice(11, 16);
}

/** Next due date of a Tasks-plugin 🔁 rule (common subset), or null when it can't be worked out. */
export function nextRecurrence(taskText, fromISO) {
  const m = /🔁\s*every\s+([^📅✅⏳🛫]+)/iu.exec(taskText);
  if (!m) return null;
  const rule = m[1].replace(/when done/i, '').trim().toLowerCase();
  let mm;
  if (/^(day|daily)$/.test(rule)) return addDays(fromISO, 1);
  if (/^(week|weekly)$/.test(rule)) return addDays(fromISO, 7);
  if (/^(month|monthly)$/.test(rule)) return addMonths(fromISO, 1);
  if (/^(year|yearly|annually)$/.test(rule)) return addMonths(fromISO, 12);
  if (rule === 'weekday') {
    for (let i = 1; i <= 3; i++) {
      const d = addDays(fromISO, i);
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (dow !== 0 && dow !== 6) return d;
    }
    return null;
  }
  if ((mm = /^(\d+)\s+days?$/.exec(rule))) return addDays(fromISO, Number(mm[1]));
  if ((mm = /^(\d+)\s+weeks?$/.exec(rule))) return addDays(fromISO, Number(mm[1]) * 7);
  if ((mm = /^(\d+)\s+months?$/.exec(rule))) return addMonths(fromISO, Number(mm[1]));
  if ((mm = /^(\d+)\s+years?$/.exec(rule))) return addMonths(fromISO, Number(mm[1]) * 12);
  if ((mm = /^week on (sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(rule))) {
    const target = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(mm[1]);
    for (let i = 1; i <= 7; i++) {
      const d = addDays(fromISO, i);
      if (new Date(`${d}T00:00:00Z`).getUTCDay() === target) return d;
    }
  }
  return null;
}

/** Appends a line at the end of a `## heading` section, adding the section when it's missing. */
export function appendToSection(md, heading, line) {
  const lines = String(md).split('\n');
  const h = lines.findIndex((l) => l.trim() === heading);
  if (h === -1) return `${String(md).replace(/\s+$/, '')}\n\n${heading}\n\n${line}\n`;
  let end = lines.length;
  for (let i = h + 1; i < lines.length; i++) if (/^#{1,2}\s/.test(lines[i])) { end = i; break; }
  let at = end;
  while (at > h + 1 && lines[at - 1].trim() === '') at--;
  lines.splice(at, 0, line);
  return lines.join('\n');
}

// ------------------------------------------------------------ the API

export function createWebApi(cfg, { vault, proposals, fetchImpl = fetch, now = () => Date.now() }) {
  const key = String(cfg.webApiKey || '');
  const side = cfg.profile === 'personal' ? 'Personal/' : '';
  // Current month flat, closed months in YYYY-MM/ (MyVault CLAUDE.md, "Daily-note foldering").
  const dailyRe = new RegExp(`^${side.replace('/', '\\/')}01-Daily\\/(?:\\d{4}-\\d{2}\\/)?(\\d{4}-\\d{2}-\\d{2})\\.md$`);
  const projectsDir = `${side}02-Projects/`;
  let chain = Promise.resolve();

  /** One write at a time, so two taps never race on the same note. */
  function serial(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  function authorised(request) {
    if (key.length < 16) return false;
    const got = String(request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(got);
    const b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async function body(request) {
    const text = await request.text();
    if (text.length > MAX_BODY) throw new WebApiError(413, 'body too large');
    try { return JSON.parse(text || '{}'); } catch { throw new WebApiError(400, 'expected JSON'); }
  }

  // --- raw note access for edits (rating files and the other side are refused by cleanPath)
  async function readRaw(rel) {
    const clean = vault.cleanPath(rel);
    try {
      return { rel: clean, text: await readFile(path.join(vault.root, clean), 'utf8') };
    } catch {
      throw new WebApiError(404, `note not found: ${clean}`);
    }
  }
  async function writeRaw(rel, text) {
    const abs = path.join(vault.root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text, 'utf8');
  }

  /** Every allowed note with its redacted text, read once per request. */
  async function scan() {
    const files = await vault.listFiles('');
    const out = [];
    for (const f of files) {
      let full = null;
      try { full = await vault.readFull(f.rel); } catch { full = null; }
      if (full && full.text) out.push({ rel: f.rel, text: full.text, date: dailyRe.exec(f.rel)?.[1] || '' });
    }
    return out;
  }

  // ------------------------------------------------------------ tasks

  async function tasks() {
    const today = todayIST(now());
    const { tasks: list, total } = await vault.listTasks({ status: 'open', limit: 300, today });
    const weekEnd = addDays(today, 7);
    const bucket = (t) => !t.due ? 'undated' : t.due < today ? 'overdue' : t.due === today ? 'today' : t.due <= weekEnd ? 'week' : 'later';
    return {
      today,
      total,
      tasks: list.map((t) => ({
        path: t.path, line: t.line, text: t.text, due: t.due, priority: t.priority,
        recurring: /🔁/u.test(t.text), bucket: bucket(t),
        project: t.path.startsWith(projectsDir) ? path.posix.basename(t.path, '.md') : t.path.split('/')[side ? 1 : 0],
      })),
    };
  }

  /** Finds the open task the app showed: same line if unchanged, else the one matching line nearby. */
  function locate(lines, line, text) {
    const want = String(text || '').trim();
    const matches = (i) => {
      const t = parseTask(lines[i] ?? '');
      return t && !t.done && t.text === want;
    };
    const i0 = Number(line) - 1;
    if (Number.isInteger(i0) && i0 >= 0 && matches(i0)) return i0;
    const hits = lines.map((_, i) => i).filter(matches);
    if (hits.length === 1) return hits[0];
    throw new WebApiError(409, 'That task changed since the list was loaded. Refresh and try again.');
  }

  async function taskDone(input) {
    return serial(async () => {
      await proposals.syncForEdit();
      const today = todayIST(now());
      const { rel, text } = await readRaw(input.path);
      const lines = text.split('\n');
      const i = locate(lines, input.line, input.text);
      const body = lines[i].replace(/^\s*[-*]\s+\[ \]\s+/, '');
      let nextDue = '';
      let nextLine = null;
      if (/🔁/u.test(body)) {
        const due = /📅\s*(\d{4}-\d{2}-\d{2})/u.exec(body)?.[1];
        nextDue = nextRecurrence(body, /when done/i.test(body) || !due ? today : due);
        if (!nextDue) throw new WebApiError(422, "That task repeats with a rule I can't work out. Tick it in Obsidian so the next one is made right.");
        const indent = /^\s*/.exec(lines[i])[0];
        nextLine = `${indent}- [ ] ${due ? body.replace(/📅\s*\d{4}-\d{2}-\d{2}/u, `📅 ${nextDue}`) : `${body} 📅 ${nextDue}`}`;
      }
      lines[i] = `${lines[i].replace(/\[ \]/, '[x]').replace(/\s+$/, '')} ✅ ${today}`;
      if (nextLine) lines.splice(i, 0, nextLine); // Tasks-plugin convention: the next one goes above
      await writeRaw(rel, lines.join('\n'));
      const git = await proposals.commitFiles([rel], `pwis-${cfg.profile}: done "${String(input.text).slice(0, 60)}" (web app)`);
      return { ok: true, path: rel, ...(nextDue ? { next: nextDue } : {}), ...git };
    });
  }

  async function taskSnooze(input) {
    const days = Number(input.days);
    if (![1, 3, 7].includes(days)) throw new WebApiError(400, 'days must be 1, 3 or 7');
    return serial(async () => {
      await proposals.syncForEdit();
      const today = todayIST(now());
      const { rel, text } = await readRaw(input.path);
      const lines = text.split('\n');
      const i = locate(lines, input.line, input.text);
      const due = /📅\s*(\d{4}-\d{2}-\d{2})/u.exec(lines[i])?.[1];
      const from = due && due > today ? due : today;
      const next = addDays(from, days);
      lines[i] = due ? lines[i].replace(/📅\s*\d{4}-\d{2}-\d{2}/u, `📅 ${next}`) : `${lines[i].replace(/\s+$/, '')} 📅 ${next}`;
      await writeRaw(rel, lines.join('\n'));
      const git = await proposals.commitFiles([rel], `pwis-${cfg.profile}: snooze "${String(input.text).slice(0, 60)}" to ${next} (web app)`);
      return { ok: true, path: rel, due: next, ...git };
    });
  }

  // ------------------------------------------------------------ daily note + mood

  // Today's note is made in Obsidian (Periodic Notes + the vault's own carry-forward
  // rules for Team Updates), so the web app only adds to it and never creates it.
  async function loadDaily(today) {
    const rel = `${side}01-Daily/${today}.md`;
    try {
      return { rel, text: await readFile(path.join(vault.root, rel), 'utf8') };
    } catch {
      throw new WebApiError(409, "Today's daily note isn't in the vault yet. Open Obsidian (or ask the bot to start your day), then try again.");
    }
  }

  async function mood(input) {
    const score = Number(input.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) throw new WebApiError(400, 'score must be 1 to 5');
    const note = String(input.note || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    return serial(async () => {
      await proposals.syncForEdit();
      const today = todayIST(now());
      const daily = await loadDaily(today);
      const line = `- ${nowTimeIST(now())} ${MOOD_FACES[score]} (mood:: ${score})${note ? ` — ${note}` : ''}`;
      await writeRaw(daily.rel, appendToSection(daily.text, '## 🎭 Mood', line));
      const git = await proposals.commitFiles([daily.rel], `pwis-${cfg.profile}: mood ${score} (web app)`);
      return { ok: true, path: daily.rel, score, ...git };
    });
  }

  // ------------------------------------------------------------ metrics (one scan, no model)

  async function metrics() {
    const today = todayIST(now());
    const notes = await scan();
    const daily = new Map(notes.filter((n) => n.date).map((n) => [n.date, n.text]));
    const projects = notes.filter((n) => n.rel.startsWith(projectsDir)).map((n) => path.posix.basename(n.rel, '.md'));

    let open = 0; let overdue = 0; let dueToday = 0; let undated = 0;
    const closedByWeek = new Map();
    for (const n of notes) {
      for (const line of n.text.split('\n')) {
        const t = parseTask(line);
        if (!t) continue;
        if (t.done && t.doneOn) closedByWeek.set(isoWeek(t.doneOn), (closedByWeek.get(isoWeek(t.doneOn)) || 0) + (/#habit\b/.test(t.text) ? 0 : 1));
        if (t.done || /#habit\b/.test(t.text)) continue;
        open++;
        if (!t.due) undated++;
        else if (t.due < today) overdue++;
        else if (t.due === today) dueToday++;
      }
    }

    // Last 12 ISO weeks, oldest first.
    const weeks = [];
    for (let i = 11; i >= 0; i--) {
      const w = isoWeek(addDays(today, -7 * i));
      if (!weeks.find((x) => x.week === w)) weeks.push({ week: w, closed: closedByWeek.get(w) || 0 });
    }

    // Habit heatmap: 84 days, share of #habit checkboxes ticked in each daily note.
    const habits = [];
    for (let i = 83; i >= 0; i--) {
      const d = addDays(today, -i);
      const text = daily.get(d);
      let total = 0; let done = 0;
      if (text) {
        for (const line of text.split('\n')) {
          const t = parseTask(line);
          if (t && /#habit\b/.test(t.text)) { total++; if (t.done) done++; }
        }
      }
      habits.push({ date: d, total, done, ratio: total ? Math.round((done / total) * 100) / 100 : null });
    }

    // Mood (30 days, the day's last score) and capture cadence (14 days of Work Log lines).
    const mood = [];
    const cadence = [];
    for (let i = 29; i >= 0; i--) {
      const d = addDays(today, -i);
      const text = daily.get(d) || '';
      const scores = [...text.matchAll(/mood::\s*([1-5])/g)].map((m) => Number(m[1]));
      mood.push({ date: d, score: scores.length ? scores[scores.length - 1] : null });
      if (i < 14) {
        const log = section(text, '## 📝 Work Log');
        cadence.push({ date: d, entries: log ? countLog(log) : 0 });
      }
    }

    // Project activity: daily notes in the last 30 days that mention each project.
    const activity = projects.map((name) => {
      const needle = name.toLowerCase();
      let days = 0; let last = '';
      for (const [d, text] of daily) {
        if (d > addDays(today, -30) && d <= today && text.toLowerCase().includes(needle)) { days++; if (d > last) last = d; }
      }
      return { project: name, days, last };
    }).filter((p) => p.days > 0).sort((a, b) => b.days - a.days).slice(0, 10);

    // This week, for the recap story.
    const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    const weekDays = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
    const thisWeek = isoWeek(today);
    const week = {
      week: thisWeek,
      from: monday,
      to: weekDays[6],
      closed: closedByWeek.get(thisWeek) || 0,
      lastWeekClosed: closedByWeek.get(isoWeek(addDays(today, -7))) || 0,
      habits: habits.filter((h) => weekDays.includes(h.date)),
      mood: mood.filter((m) => weekDays.includes(m.date)),
      logEntries: weekDays.reduce((n, d) => {
        const log = section(daily.get(d) || '', '## 📝 Work Log');
        return n + (log ? countLog(log) : 0);
      }, 0),
      projects: projects.map((name) => ({
        project: name,
        days: weekDays.filter((d) => (daily.get(d) || '').toLowerCase().includes(name.toLowerCase())).length,
      })).filter((p) => p.days > 0).sort((a, b) => b.days - a.days).slice(0, 5),
    };

    return {
      today,
      tiles: { open, overdue, dueToday, undated },
      weeks,
      habits,
      mood,
      cadence,
      projects: activity,
      week,
      moodToday: mood[mood.length - 1].score,
    };
  }

  // ------------------------------------------------------------ on this day + link suggestions

  async function searchMeaning(query, limit = 8) {
    if (!cfg.searchUrl || !query.trim()) return [];
    try {
      const res = await fetchImpl(`${cfg.searchUrl}/search`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.searchKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: query.slice(0, 1500), limit, mode: 'meaning' }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json().catch(() => ({}));
      return res.ok && Array.isArray(data.results) ? data.results.filter((r) => vault.allowed(r.path)) : [];
    } catch {
      return [];
    }
  }

  function excerpt(text, max = 220) {
    const body = text.replace(/^---[\s\S]*?\n---\n/, '').split('\n')
      .filter((l) => l.trim() && !/^#{1,6}\s/.test(l) && !/^\s*[-*]\s+\[[ xX]\]\s*$/.test(l)).join(' ');
    const s = body.replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  async function onThisDay() {
    const today = todayIST(now());
    const notes = await scan();
    const md = today.slice(5);
    const years = notes.filter((n) => n.date && n.date.slice(5) === md && n.date < today)
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((n) => ({ path: n.rel, date: n.date, yearsAgo: Number(today.slice(0, 4)) - Number(n.date.slice(0, 4)), excerpt: excerpt(n.text) }));
    const monthAgo = notes.find((n) => n.date === addMonths(today, -1));

    // One older note that speaks to what's been going on lately.
    const recent = notes.filter((n) => n.date && n.date <= today && n.date > addDays(today, -7));
    const recentLog = recent.map((n) => section(n.text, '## 📝 Work Log') || '').join('\n').trim();
    const recentLinks = new Set(recent.flatMap((n) => wikilinks(n.text)).map((l) => l.toLowerCase()));
    let resurfaced = null;
    if (recentLog) {
      for (const r of await searchMeaning(recentLog, 12)) {
        const date = dailyRe.exec(r.path)?.[1];
        if (date && date > addDays(today, -60)) continue;
        if (recentLinks.has(path.posix.basename(r.path, '.md').toLowerCase())) continue;
        const full = notes.find((n) => n.rel === r.path);
        resurfaced = { path: r.path, ...(date ? { date } : {}), excerpt: full ? excerpt(full.text) : '' };
        break;
      }
    }
    return {
      today,
      years,
      ...(monthAgo ? { monthAgo: { path: monthAgo.rel, date: monthAgo.date, excerpt: excerpt(monthAgo.text) } } : {}),
      resurfaced,
    };
  }

  /** Notes you worked on this week, and notes they should probably link to but don't. */
  async function linkSuggestions() {
    const today = todayIST(now());
    const notes = await scan();
    const byBase = new Map(notes.map((n) => [path.posix.basename(n.rel, '.md').toLowerCase(), n]));
    const recent = notes.filter((n) => n.date && n.date <= today && n.date > addDays(today, -7));
    const active = [];
    for (const n of recent) {
      for (const l of wikilinks(n.text)) {
        const hit = byBase.get(l.toLowerCase());
        if (hit && !hit.date && !active.includes(hit)) active.push(hit);
      }
    }
    const out = [];
    for (const n of active.slice(0, 6)) {
      const own = new Set(wikilinks(n.text).map((l) => l.toLowerCase()));
      const base = path.posix.basename(n.rel, '.md');
      const seen = new Set();
      const candidates = [];
      // Named in the note's text but not linked (no model call).
      const lower = n.text.toLowerCase();
      for (const [title, other] of byBase) {
        if (other === n || other.date || title.length < 5 || own.has(title) || seen.has(other.rel)) continue;
        const re = new RegExp(`(^|[^\\p{L}\\p{N}\\[])${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}\\]])`, 'iu');
        if (re.test(lower)) { candidates.push({ path: other.rel, why: 'mentioned, not linked' }); seen.add(other.rel); }
        if (candidates.length >= 3) break;
      }
      // Close in meaning (search service).
      for (const r of await searchMeaning(`${base}\n${excerpt(n.text, 1200)}`, 8)) {
        if (candidates.length >= 4) break;
        if (r.path === n.rel || seen.has(r.path) || dailyRe.test(r.path)) continue;
        if (own.has(path.posix.basename(r.path, '.md').toLowerCase())) continue;
        candidates.push({ path: r.path, why: 'close in meaning' });
        seen.add(r.path);
      }
      if (candidates.length) out.push({ path: n.rel, candidates });
    }
    return { today, notes: out };
  }

  async function addLink(input) {
    return serial(async () => {
      await proposals.syncForEdit();
      const { rel, text } = await readRaw(input.from);
      const target = vault.cleanPath(input.to);
      if (target === rel) throw new WebApiError(400, 'a note cannot link to itself');
      const name = path.posix.basename(target, '.md');
      if (wikilinks(text).some((l) => l.toLowerCase() === name.toLowerCase())) return { ok: true, path: rel, note: 'already linked' };
      await writeRaw(rel, appendToSection(text, '## 🔗 Related', `- [[${name}]]`));
      const git = await proposals.commitFiles([rel], `pwis-${cfg.profile}: link [[${name}]] (web app)`);
      return { ok: true, path: rel, ...git };
    });
  }

  // ------------------------------------------------------------ router

  async function handle(request, url) {
    if (request.headers.get('origin') || request.headers.get('sec-fetch-site')) return json({ error: 'browsers are not allowed here' }, 403);
    if (!authorised(request)) return json({ error: 'unauthorised' }, 401);
    const route = `${request.method} ${url.pathname}`;
    try {
      switch (route) {
        case 'GET /webapi/tasks': return json(await tasks());
        case 'POST /webapi/tasks/done': return json(await taskDone(await body(request)));
        case 'POST /webapi/tasks/snooze': return json(await taskSnooze(await body(request)));
        case 'GET /webapi/metrics': return json(await metrics());
        case 'POST /webapi/mood': return json(await mood(await body(request)));
        case 'GET /webapi/onthisday': return json(await onThisDay());
        case 'GET /webapi/links': return json(await linkSuggestions());
        case 'POST /webapi/links': return json(await addLink(await body(request)));
        default: return json({ error: 'not found' }, 404);
      }
    } catch (e) {
      if (e instanceof WebApiError) return json({ error: e.message }, e.status);
      if (e instanceof VaultError) return json({ error: e.message }, 400);
      throw e;
    }
  }

  return { handle, tasks, metrics, onThisDay, linkSuggestions };
}

// ------------------------------------------------------------ small helpers

/** Work Log entries: bullets that aren't checkboxes or empty placeholders. */
function countLog(log) {
  return log.split('\n').filter((l) => /^\s*[-*]\s+\S/.test(l) && !/^\s*[-*]\s+\[.\]/.test(l) && !/^\s*[-*]\s+\d{1,2}:\d{2}\s*—?\s*$/.test(l)).length;
}

/** Text of a `## heading` section, down to the next `## `; null when absent. */
export function section(md, heading) {
  const i = md.indexOf(heading);
  if (i === -1) return null;
  const rest = md.slice(i + heading.length);
  const next = rest.search(/\n## /);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

export function wikilinks(text) {
  return [...String(text).matchAll(/\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map((m) => path.posix.basename(m[1].trim()).replace(/\.md$/i, ''));
}

export { DATE_RE };
