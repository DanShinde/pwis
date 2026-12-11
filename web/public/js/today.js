// Today panel (work profile only): what Hermes has scheduled, which chats moved
// today, what is waiting on you, and one-tap briefs. Read-only: the only thing
// that reaches Hermes' model is a brief you tap, sent as a normal chat.

import { getToday } from './api.js';
import * as store from './store.js';
import * as vq from './voicequeue.js';
import { startChat } from './chat.js';
import { escapeHtml } from './markdown.js';

const BRIEFS = [
  { title: 'Brief me on today', sub: 'Daily note, due tasks, blockers', prompt: 'Give me a short brief for today from my daily note and open tasks: what is due, what is blocked, and what I should do next. Keep it under 10 lines.' },
  { title: 'Still open from yesterday', sub: 'Carry-overs and loose ends', prompt: 'What did I leave open yesterday? List unfinished tasks and follow-ups from yesterday\'s daily note and project notes.' },
  { title: 'Plan the rest of my day', sub: 'Ordered, with time blocks', prompt: 'Using my open tasks and today\'s notes, suggest a plan for the rest of today in time blocks, most important first.' },
];

const $ = (id) => document.getElementById(id);
let data = null;
let lastFetch = 0;
let clock = 0;

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
const hm = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function rel(ts) {
  const diff = ts - Date.now();
  const abs = Math.abs(diff);
  const m = Math.round(abs / 60000);
  const text = m < 1 ? 'now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim() : `${Math.round(m / 1440)} d`;
  if (text === 'now') return text;
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

function compact(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.round(m / 1440)}d`;
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

export function initToday(me) {
  const tab = document.querySelectorAll('[data-view="today"]');
  if (me.profile !== 'work') { tab.forEach((a) => a.remove()); return; }
  const list = $('briefs');
  for (const b of BRIEFS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'brief';
    btn.innerHTML = `<b>${escapeHtml(b.title)}</b><span>${escapeHtml(b.sub)}</span><svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M3 9h11M10 4l5 5-5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    btn.addEventListener('click', () => startChat(b.prompt, b.title));
    list.append(btn);
  }
  $('today-refresh').addEventListener('click', () => refreshToday({ force: true }));
  store.onChange(() => { if (document.body.dataset.view === 'today') render(); });
}

export async function refreshToday({ force = false } = {}) {
  clearInterval(clock);
  clock = setInterval(() => { if (document.body.dataset.view === 'today') tickClock(); else clearInterval(clock); }, 1000);
  tickClock();
  render();
  if (!navigator.onLine || (!force && Date.now() - lastFetch < 60000)) return;
  const btn = $('today-refresh');
  btn.classList.add('spin');
  try {
    data = await getToday();
    lastFetch = Date.now();
    if (data.sessions) store.mergeRemote(data.sessions);
  } catch (err) {
    data = { error: err.message || 'Could not load Today' };
  } finally {
    btn.classList.remove('spin');
    render();
  }
}

function tickClock() {
  const now = new Date();
  $('today-clock').textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('today-hello').textContent = greeting();
  $('today-date').textContent = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
}

async function render() {
  const t0 = startOfToday();
  const chats = store.allChats();
  const todayChats = chats.filter((c) => c.updatedAt >= t0);

  // Waiting on you: unanswered approvals, unsent messages, voice notes.
  const waiting = [];
  for (const c of chats) {
    for (const m of c.messages) {
      if (m.approval && !m.approval.answer) waiting.push({ kind: 'approval', text: m.approval.description || 'Hermes asks for permission', href: `#/chat/${c.id}`, at: m.at });
      if (m.role === 'user' && (m.status === 'queued' || m.status === 'error')) waiting.push({ kind: m.status === 'queued' ? 'queued' : 'error', text: m.content, href: `#/chat/${c.id}`, at: m.at });
    }
  }
  try {
    for (const n of await vq.list()) waiting.push({ kind: 'voice', text: n.status === 'ready' ? n.text : 'Voice note waiting to be transcribed', href: '#/chat', at: n.at });
  } catch { /* no IndexedDB */ }

  const jobs = (data && data.jobs) || [];
  const upcoming = jobs.filter((j) => j.enabled && j.nextRun).sort((a, b) => a.nextRun - b.nextRun);
  const next = upcoming.find((j) => j.nextRun >= Date.now());

  $('stat-chats').textContent = String(todayChats.length);
  $('stat-wait').textContent = String(waiting.length);
  $('stat-wait').closest('.stat').classList.toggle('hot', waiting.length > 0);
  $('stat-next').textContent = next ? compact(next.nextRun - Date.now()) : '–';
  $('stat-next-sub').textContent = next ? next.name : data && data.jobs ? 'Nothing scheduled' : 'Jobs not loaded';

  // Waiting list
  const wl = $('today-waiting');
  const LBL = { approval: 'Needs your OK', queued: 'Waiting to send', error: 'Not sent', voice: 'Voice note' };
  wl.replaceChildren(...(waiting.length ? waiting.sort((a, b) => b.at - a.at).slice(0, 8).map((w) => {
    const li = document.createElement('li');
    li.className = `w-${w.kind}`;
    li.innerHTML = `<a href="${w.href}"><i aria-hidden="true"></i><span><b>${LBL[w.kind]}</b><span>${escapeHtml(w.text.slice(0, 140))}</span></span></a>`;
    return li;
  }) : [emptyLi('Nothing is waiting on you.')]));

  // Jobs timeline
  const jl = $('today-jobs');
  if (data && data.error) jl.replaceChildren(emptyLi(data.error));
  else if (!data) jl.replaceChildren(emptyLi(navigator.onLine ? 'Loading…' : 'Scheduled jobs need a connection.'));
  else if (!data.jobs) jl.replaceChildren(emptyLi(data.jobsError || 'Could not load jobs.'));
  else if (!jobs.length) jl.replaceChildren(emptyLi('Hermes has no scheduled jobs. Ask it to "remind me every weekday at 9" to add one.'));
  else {
    jl.replaceChildren(...[...upcoming, ...jobs.filter((j) => !j.enabled || !j.nextRun)].slice(0, 8).map((j) => {
      const li = document.createElement('li');
      const isToday = j.nextRun && j.nextRun < t0 + 86400000;
      li.className = `job${j.enabled ? '' : ' off'}${isToday ? ' today' : ''}${j.lastStatus && !['ok', 'success', 'completed'].includes(j.lastStatus) ? ' bad' : ''}`;
      const when = !j.enabled ? 'Paused' : j.nextRun ? `${isToday ? hm(j.nextRun) : new Date(j.nextRun).toLocaleDateString([], { weekday: 'short', day: 'numeric' })}` : '–';
      li.innerHTML = `<span class="jt mono">${escapeHtml(when)}</span><span class="jn"><b>${escapeHtml(j.name)}</b><span>${escapeHtml([j.schedule, j.nextRun && j.enabled ? rel(j.nextRun) : '', j.lastRun ? `last ran ${rel(j.lastRun)}` : ''].filter(Boolean).join(' · '))}</span></span>`;
      return li;
    }));
  }

  // Today's chats
  const cl = $('today-chats');
  cl.replaceChildren(...(todayChats.length ? todayChats.slice(0, 8).map((c) => {
    const li = document.createElement('li');
    li.innerHTML = `<a href="#/chat/${c.id}"><span class="mono">${hm(c.updatedAt)}</span><b>${escapeHtml(c.title)}</b></a>`;
    return li;
  }) : [emptyLi('No chats yet today.')]));
}

function emptyLi(text) {
  const li = document.createElement('li');
  li.className = 'empty';
  li.textContent = text;
  return li;
}
