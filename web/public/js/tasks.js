// Tasks board: every open checkbox on this profile's side of the vault, grouped
// overdue / today / this week / later / no date. Tick marks it done in the vault
// (✅ today; a 🔁 task gets its next one), snooze moves its 📅 by 1, 3 or 7 days.
// Each tap is one small commit on the host. #habit items are left out.

import { vaultGet, vaultPost } from './api.js';
import { escapeHtml } from './markdown.js';

const $ = (id) => document.getElementById(id);
const GROUPS = [
  ['overdue', 'Overdue'], ['today', 'Due today'], ['week', 'This week'], ['later', 'Later'], ['undated', 'No date'],
];
const PRIO = { highest: '🔺', high: '⏫', medium: '🔼', low: '🔽' };
let data = null;
let loading = null;
let project = '';
let showUndated = false;

export function initTasks() {
  $('tasks-refresh').addEventListener('click', () => refreshTasks(true));
  $('tasks-project').addEventListener('change', (e) => { project = e.target.value; render(); });
  $('tasks-undated').addEventListener('change', (e) => { showUndated = e.target.checked; render(); });
  $('tasks-list').addEventListener('click', onClick);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.snooze')) for (const m of document.querySelectorAll('.snooze-menu')) m.hidden = true;
  });
}

export function refreshTasks(force = false) {
  if (loading) return loading;
  if (data && !force && Date.now() - data.at < 60000) return render();
  $('tasks-state').textContent = data ? 'Refreshing…' : 'Loading tasks…';
  loading = vaultGet('tasks')
    .then((d) => { data = { ...d, at: Date.now() }; $('tasks-state').textContent = ''; render(); })
    .catch((err) => { $('tasks-state').textContent = err.message || 'Could not load tasks'; })
    .finally(() => { loading = null; });
  return loading;
}

function fmtDue(due, today) {
  if (!due) return '';
  const d = new Date(`${due}T00:00:00`);
  const t = new Date(`${today}T00:00:00`);
  const days = Math.round((d - t) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  if (days < 0) return `${-days} d late`;
  if (days < 7) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function taskHtml(text) {
  return escapeHtml(text.replace(/🔁[^📅]*$/u, '').trim())
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => `<span class="wl">${alias || target.split('/').pop()}</span>`)
    .replace(/(^|\s)(#[\w/-]+)/g, '$1<span class="tag">$2</span>');
}

function render() {
  if (!data) return;
  const projects = [...new Set(data.tasks.map((t) => t.project).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const sel = $('tasks-project');
  const want = ['', ...projects].join('\n');
  if (sel.dataset.opts !== want) {
    sel.innerHTML = `<option value="">All notes</option>${projects.map((p) => `<option>${escapeHtml(p)}</option>`).join('')}`;
    sel.dataset.opts = want;
    sel.value = projects.includes(project) ? project : '';
  }
  const list = data.tasks.filter((t) => !project || t.project === project);
  const count = (b) => list.filter((t) => t.bucket === b).length;
  $('tasks-counts').innerHTML = [
    ['overdue', 'overdue'], ['today', 'due today'], ['week', 'this week'],
  ].map(([b, label]) => `<span class="pill ${b}"><b>${count(b)}</b> ${label}</span>`).join('') +
    `<span class="pill"><b>${list.length}</b> open</span>`;

  const out = [];
  for (const [b, label] of GROUPS) {
    if (b === 'undated' && !showUndated) continue;
    const rows = list.filter((t) => t.bucket === b);
    if (!rows.length) continue;
    out.push(`<section class="tgroup ${b}"><h2>${label}<span>${rows.length}</span></h2><ul>`);
    for (const t of rows) {
      const key = `${t.path}#${t.line}`;
      out.push(`<li class="task" data-key="${escapeHtml(key)}">
        <button class="tick" type="button" aria-label="Mark done: ${escapeHtml(t.text)}"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3 7.5l2.6 2.6L11 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        <div class="tbody">
          <div class="ttext">${t.priority ? `<span class="prio" title="${t.priority} priority">${PRIO[t.priority]}</span> ` : ''}${taskHtml(t.text)}</div>
          <div class="tmeta">${t.due ? `<span class="due ${b}">📅 ${fmtDue(t.due, data.today)}</span>` : ''}${t.recurring ? '<span title="Repeats">🔁</span>' : ''}<span class="where" title="${escapeHtml(t.path)}">${escapeHtml(t.project || t.path)}</span></div>
        </div>
        <div class="snooze">
          <button class="snooze-btn" type="button" aria-haspopup="true" aria-label="Snooze">⏰</button>
          <div class="snooze-menu" role="menu" hidden>
            <button type="button" role="menuitem" data-days="1">+1 day</button>
            <button type="button" role="menuitem" data-days="3">+3 days</button>
            <button type="button" role="menuitem" data-days="7">+1 week</button>
          </div>
        </div>
      </li>`);
    }
    out.push('</ul></section>');
  }
  const hidden = !showUndated ? count('undated') : 0;
  $('tasks-list').innerHTML = out.join('') || `<p class="empty-big">Nothing open${project ? ` in ${escapeHtml(project)}` : ''}${hidden ? ` with a date (${hidden} undated)` : ''}. ✨</p>`;
}

function find(li) {
  const key = li.dataset.key;
  return data.tasks.find((t) => `${t.path}#${t.line}` === key);
}

function toast(text, bad = false) {
  const el = $('tasks-toast');
  el.textContent = text;
  el.className = `toast${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 4000);
}

async function onClick(e) {
  const li = e.target.closest('.task');
  if (!li) return;
  const t = find(li);
  if (!t) return;
  if (e.target.closest('.tick')) {
    li.classList.add('leaving');
    try {
      const r = await vaultPost('tasks/done', { path: t.path, line: t.line, text: t.text });
      data.tasks = data.tasks.filter((x) => x !== t);
      toast(r.next ? `Done. Next one is due ${r.next}.` : 'Done ✓');
      render();
      if (r.next) refreshTasks(true);
    } catch (err) {
      li.classList.remove('leaving');
      toast(err.message || 'Could not mark it done', true);
      if (err.status === 409) refreshTasks(true);
    }
    return;
  }
  if (e.target.closest('.snooze-btn')) {
    const menu = li.querySelector('.snooze-menu');
    const open = menu.hidden;
    for (const m of document.querySelectorAll('.snooze-menu')) m.hidden = true;
    menu.hidden = !open;
    return;
  }
  const opt = e.target.closest('[data-days]');
  if (opt) {
    li.querySelector('.snooze-menu').hidden = true;
    li.classList.add('busy');
    try {
      const r = await vaultPost('tasks/snooze', { path: t.path, line: t.line, text: t.text, days: Number(opt.dataset.days) });
      toast(`Moved to ${r.due}`);
      await refreshTasks(true);
    } catch (err) {
      toast(err.message || 'Could not snooze it', true);
      if (err.status === 409) refreshTasks(true);
    } finally {
      li.classList.remove('busy');
    }
  }
}
