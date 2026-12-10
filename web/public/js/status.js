// Status view: one profile's health, from /api/health (the Pages Function asks
// this profile's Hermes; nothing about the other profile is fetched).

import { getHealth } from './api.js';
import { escapeHtml } from './markdown.js';

const LABEL = { ok: 'OK', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };
const OVERALL = { ok: 'Online, all checks pass', degraded: 'Online, with warnings', down: 'Hermes is not reachable' };
let onConn = () => {};
let lastAt = 0;
let timer = 0;

export function initStatus(setConn) {
  onConn = setConn;
  document.getElementById('recheck').addEventListener('click', () => refresh());
  window.addEventListener('online', () => refresh());
  window.addEventListener('offline', () => onConn('bad', 'Offline'));
  refresh();
  setInterval(() => { if (document.visibilityState === 'visible') refresh({ quiet: true }); }, 60000);
  setInterval(tick, 5000);
}

function tick() {
  if (!lastAt) return;
  const s = Math.round((Date.now() - lastAt) / 1000);
  document.getElementById('checked-at').textContent = `Checked ${s < 60 ? `${s} s` : `${Math.round(s / 60)} min`} ago`;
}

export async function refresh({ quiet = false } = {}) {
  const btn = document.getElementById('recheck');
  const overall = document.getElementById('overall');
  const list = document.getElementById('checks');
  if (!navigator.onLine) {
    onConn('bad', 'Offline');
    overall.className = 'overall down';
    overall.innerHTML = '<i></i><div><b>You are offline</b><span class="muted small">Status needs a connection.</span></div>';
    return;
  }
  if (!quiet) btn.disabled = true;
  clearTimeout(timer);
  try {
    const h = await getHealth();
    lastAt = Date.now();
    tick();
    const hermes = h.checks.find((c) => c.name === 'Hermes API');
    overall.className = `overall ${h.overall}`;
    overall.innerHTML = `<i></i><div><b>${OVERALL[h.overall] || h.overall}</b><span class="muted small">${escapeHtml(hermes ? `hermes-${h.profile}: ${hermes.detail}` : '')}</span></div>`;
    list.replaceChildren(...h.checks.map((c) => {
      const li = document.createElement('li');
      li.className = `st-${c.state}`;
      li.innerHTML = `<i aria-hidden="true"></i><span class="n"><b>${escapeHtml(c.name)}</b><span>${escapeHtml(c.detail || '')}</span></span><span class="s">${LABEL[c.state] || c.state}</span>`;
      return li;
    }));
    onConn(h.overall === 'ok' ? 'ok' : h.overall === 'down' ? 'bad' : 'warn', h.overall === 'down' ? `hermes-${h.profile} down` : `hermes-${h.profile} online`);
  } catch (err) {
    onConn('bad', err.status === 401 || err.status === 403 ? 'Signed out' : 'No answer');
    overall.className = 'overall down';
    overall.innerHTML = `<i></i><div><b>Could not check status</b><span class="muted small">${escapeHtml(err.message || 'Network error')}</span></div>`;
    timer = setTimeout(() => refresh({ quiet: true }), 15000);
  } finally {
    btn.disabled = false;
  }
}
