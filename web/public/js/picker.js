// "Jump to chat": this profile's chats on a time-rail lens (lens.js). Opens
// from the header button or Ctrl/Cmd+K. Type to filter, drag or scroll to
// move, tap the item in the reticle or press Enter to open.

import * as store from './store.js';
import { createLens } from './lens.js';
import { escapeHtml } from './markdown.js';
import { currentChat } from './chat.js';

const $ = (id) => document.getElementById(id);
const SOURCE = { telegram: 'Telegram', cron: 'Scheduled', cli: 'Terminal' };
let dial = null; // the lens
let lastFocus = null;
let query = '';

function when(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

function marker(c) {
  if (c.isNew) return 'NOW';
  const d = new Date(c.updatedAt);
  const t = new Date();
  t.setHours(0, 0, 0, 0);
  const diff = Math.floor((t - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  if (diff <= 0) return 'TODAY';
  if (diff === 1) return 'YDAY';
  if (diff < 7) return d.toLocaleDateString([], { weekday: 'short' }).toUpperCase();
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' }).toUpperCase();
}

function itemsFor(q) {
  const chats = store.allChats().filter((c) => !q || c.title.toLowerCase().includes(q) || c.messages.some((m) => m.content && m.content.toLowerCase().includes(q)));
  return q ? chats : [{ id: 'new', title: 'New chat', isNew: true }, ...chats];
}

function renderItem(c) {
  const div = document.createElement('div');
  div.className = 'di';
  if (c.isNew) {
    div.innerHTML = '<b class="di-t"><span class="plus">+</span> New chat</b><span class="di-m">Start fresh</span>';
    return div;
  }
  const src = !store.isOwnSession(c.sessionId) ? SOURCE[c.source] || 'Other' : '';
  div.innerHTML = `<b class="di-t">${escapeHtml(c.title)}</b><span class="di-m">${src ? `<i>${escapeHtml(src)}</i>` : ''}${when(c.updatedAt)}</span>`;
  return div;
}

function detail(c) {
  const box = $('picker-detail');
  if (!c) { box.innerHTML = '<p class="muted">No chats match.</p>'; return; }
  if (c.isNew) {
    box.innerHTML = '<span class="pd-k">New</span><h3>Start a new chat</h3><p class="muted">An empty chat with this profile\'s Hermes.</p>';
    return;
  }
  const last = [...c.messages].reverse().find((m) => m.content);
  const src = !store.isOwnSession(c.sessionId) ? SOURCE[c.source] || c.source || 'another app' : 'Web';
  const n = c.messages.length || c.count || 0;
  box.innerHTML = `<span class="pd-k">${escapeHtml(src)} · ${escapeHtml(when(c.updatedAt))}${n ? ` · ${n} messages` : ''}</span><h3>${escapeHtml(c.title)}</h3>${
    last ? `<p class="pd-last"><b>${last.role === 'user' ? 'You' : 'Hermes'}:</b> ${escapeHtml(last.content.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').slice(0, 260))}</p>` : `<p class="muted">${c.messages.length ? 'No reply text yet.' : 'Transcript loads from Hermes when opened.'}</p>`}`;
}

function pick(c) {
  if (!c) return;
  close();
  location.hash = c.isNew ? '#/chat/new' : `#/chat/${c.id}`;
}

function refresh(keep = true) {
  const list = itemsFor(query);
  dial.setItems(list, keep);
  $('picker-count').textContent = `${list.filter((c) => !c.isNew).length} chats`;
  if (!list.length) detail(null);
}

export function initPicker() {
  dial = createLens($('picker-dial'), { render: renderItem, marker, onPick: pick, onFocus: detail, label: 'Chats' });
  $('open-dial').addEventListener('click', open);
  $('picker-close').addEventListener('click', close);
  $('picker-open').addEventListener('click', () => pick(itemsFor(query)[dial.index()]));
  $('picker').addEventListener('click', (e) => { if (e.target.id === 'picker') close(); });
  const input = $('picker-filter');
  input.addEventListener('input', () => { query = input.value.trim().toLowerCase(); refresh(false); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); dial.go(dial.index() + (e.key === 'ArrowDown' ? 1 : -1)); }
    if (e.key === 'Enter') { e.preventDefault(); pick(itemsFor(query)[dial.index()]); }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('picker').hidden ? open() : close(); }
    else if (e.key === 'Escape' && !$('picker').hidden) close();
  });
  store.onChange(() => { if (!$('picker').hidden) refresh(); });
}

export function open() {
  const p = $('picker');
  if (!p.hidden) return;
  lastFocus = document.activeElement;
  query = '';
  $('picker-filter').value = '';
  p.hidden = false;
  document.body.classList.add('picker-open');
  refresh(false);
  // start on the chat that is open now, if any
  const cur = currentChat();
  const idx = itemsFor('').findIndex((c) => c.id === cur);
  if (idx > 0) dial.go(idx);
  if (matchMedia('(pointer: fine)').matches) $('picker-filter').focus();
  else dial.focus();
}

export function close() {
  const p = $('picker');
  if (p.hidden) return;
  p.hidden = true;
  document.body.classList.remove('picker-open');
  lastFocus?.focus?.();
}
