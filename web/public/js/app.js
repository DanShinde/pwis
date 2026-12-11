// PWIS web app entry. One build serves either profile; the server says which
// (/api/me), and each profile runs on its own origin with its own sign-in.

import { getMe } from './api.js';
import { initChat, openChat, insertText } from './chat.js';
import { initStatus, refresh } from './status.js';
import { initVoice } from './voice.js';
import { initToday, refreshToday } from './today.js';
import { initPicker } from './picker.js';
import { initLive } from './live.js';
import { initTasks, refreshTasks } from './tasks.js';
import { initInsights, refreshInsights } from './insights.js';

const $ = (id) => document.getElementById(id);

function setConn(state, text) {
  const c = $('conn');
  c.className = `conn ${state}`;
  c.querySelector('span').textContent = text;
  c.title = text;
}

function fatal(title, detail) {
  document.body.innerHTML = '';
  const main = document.createElement('main');
  main.style.cssText = 'margin:auto;padding:24px;text-align:center;max-width:420px';
  const h = document.createElement('h1');
  h.style.cssText = 'font:600 24px var(--head);margin:0 0 8px';
  h.textContent = title;
  const p = document.createElement('p');
  p.className = 'muted';
  p.textContent = detail;
  const a = document.createElement('a');
  a.className = 'btn';
  a.href = '/';
  a.style.marginTop = '16px';
  a.textContent = 'Try again';
  main.append(h, p, a);
  document.body.append(main);
}

function route() {
  const [, view = 'chat', id] = location.hash.split('/');
  const views = ['chat', 'status', 'history', 'tasks', 'insights'];
  if (document.documentElement.dataset.profile === 'work') views.push('today');
  const v = views.includes(view) ? view : 'chat';
  document.body.dataset.view = v;
  $('view-chat').hidden = !(v === 'chat' || v === 'history');
  $('view-status').hidden = v !== 'status';
  $('view-today').hidden = v !== 'today';
  $('view-tasks').hidden = v !== 'tasks';
  $('view-insights').hidden = v !== 'insights';
  for (const a of document.querySelectorAll('[data-view]')) {
    if (a.dataset.view === v || (v === 'history' && a.dataset.view === 'history')) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (v === 'chat') openChat(id);
  if (v === 'status') refresh();
  if (v === 'today') refreshToday();
  if (v === 'tasks') refreshTasks();
  if (v === 'insights') refreshInsights();
}

// Something shared from another app (manifest share_target): title, text and/or a
// link as query parameters. Returns the composer text, or '' when nothing came in.
function takeShare() {
  const q = new URLSearchParams(location.search);
  if (!['share_title', 'share_text', 'share_url'].some((k) => q.has(k))) return '';
  const title = (q.get('share_title') || '').trim();
  let text = (q.get('share_text') || '').trim();
  let url = (q.get('share_url') || '').trim();
  // Many Android apps put the link inside the text instead of the url field.
  if (!url) { const m = /https?:\/\/\S+/.exec(text); if (m) { url = m[0]; text = text.replace(url, '').trim(); } }
  const parts = [title && title !== text ? title : '', text, url].filter(Boolean);
  if (!parts.length) return '';
  return url ? `Save this link: ${parts.join('\n')}` : parts.join('\n');
}

async function boot() {
  let me;
  try {
    me = await getMe();
    localStorage.setItem('pwis.me', JSON.stringify(me));
  } catch (err) {
    if (err.status === 401) { location.replace('/login'); return; }
    if (err.status === 503) return fatal('Not set up yet', err.message);
    // No answer at all (offline): start from the last known profile so queued messages still work.
    try { me = JSON.parse(localStorage.getItem('pwis.me') || 'null'); } catch { me = null; }
    if (!me) return fatal('Can’t reach PWIS', navigator.onLine ? err.message || 'The server did not answer.' : 'You are offline. Open the app again when you have a connection.');
  }

  document.documentElement.dataset.profile = me.profile;
  document.title = me.name;
  $('touch-icon').href = `/icons/${me.profile}-192.png`;
  for (const el of document.querySelectorAll('.p-short')) el.textContent = me.profile === 'work' ? 'Work' : 'Personal';
  $('avatar').textContent = me.profile === 'work' ? 'W' : 'P';
  $('avatar').title = 'Signed in';
  $('i-agent').textContent = `hermes-${me.profile}`;
  $('i-model').textContent = me.model;
  if (me.sessionExpires) $('i-email').textContent = `until ${new Date(me.sessionExpires).toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
  for (const b of document.querySelectorAll('.signout')) {
    b.addEventListener('click', async () => {
      await fetch('/api/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
      localStorage.removeItem('pwis.me');
      location.replace('/login');
    });
  }
  $('model-line').textContent = `${me.model} · replies stream live${me.voice ? ' · voice notes transcribed on the server' : ''}`;

  for (const p of ['work', 'personal']) {
    const a = $(`sw-${p}`);
    if (p === me.profile) {
      a.setAttribute('aria-current', 'true');
      a.href = '#/chat';
    } else if (me.otherProfileUrl) {
      a.href = me.otherProfileUrl;
      a.title = `Open PWIS ${p === 'work' ? 'Work' : 'Personal'} (separate sign-in)`;
    } else {
      a.setAttribute('aria-disabled', 'true');
      a.title = 'The other profile is not linked yet';
    }
  }

  if (!me.hermesConfigured) setConn('warn', 'Hermes not set up');
  initChat(me);
  initToday(me);
  initTasks();
  initInsights();
  initPicker();
  initStatus(setConn);
  initVoice(me.voice, insertText, (msg) => setConn('warn', msg));
  initLive(me.voice, (msg) => setConn('warn', msg));
  window.addEventListener('hashchange', route);
  const shared = takeShare();
  if (shared) history.replaceState(null, '', '/#/chat/new');
  route();
  if (shared) insertText(shared);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

boot();
