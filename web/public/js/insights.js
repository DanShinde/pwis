// Insights: a once-a-day mood check-in, metrics computed straight from the vault
// (no model call), on-this-day, link suggestions with one-tap "+ link", and a
// short animated recap of the week. Everything comes from /api/vault/*.

import { vaultGet, vaultPost } from './api.js';
import { escapeHtml } from './markdown.js';

const $ = (id) => document.getElementById(id);

// The CSP has no 'unsafe-inline' for styles, so markup carries data-css and the
// custom properties are set here through the CSSOM (allowed by the CSP).
function applyCss(root) {
  for (const el of root.querySelectorAll('[data-css]')) {
    for (const decl of el.dataset.css.split(';')) {
      const i = decl.indexOf(':');
      if (i > 0) el.style.setProperty(decl.slice(0, i).trim(), decl.slice(i + 1).trim());
    }
    el.removeAttribute('data-css');
  }
}
const FACES = ['😞', '😕', '😐', '🙂', '😊'];
let metrics = null;
let at = 0;
let busy = null;

export function initInsights() {
  $('ins-refresh').addEventListener('click', () => refreshInsights(true));
  $('mood-faces').innerHTML = FACES.map((f, i) => `<button type="button" data-score="${i + 1}" aria-label="Mood ${i + 1} of 5">${f}</button>`).join('');
  $('mood-faces').addEventListener('click', (e) => {
    const b = e.target.closest('[data-score]');
    if (b) saveMood(Number(b.dataset.score));
  });
  $('ins-links').addEventListener('click', addLink);
  $('recap-play').addEventListener('click', () => metrics && playRecap(metrics.week));
}

export function refreshInsights(force = false) {
  if (busy) return busy;
  if (metrics && !force && Date.now() - at < 120000) return null;
  $('ins-state').textContent = 'Reading the vault…';
  busy = Promise.allSettled([vaultGet('metrics'), vaultGet('onthisday'), vaultGet('links')])
    .then(([m, o, l]) => {
      if (m.status === 'fulfilled') { metrics = m.value; at = Date.now(); renderMetrics(metrics); }
      renderOnThisDay(o.status === 'fulfilled' ? o.value : null, o.reason);
      renderLinks(l.status === 'fulfilled' ? l.value : null, l.reason);
      $('ins-state').textContent = m.status === 'fulfilled' ? '' : (m.reason?.message || 'Could not load insights');
    })
    .finally(() => { busy = null; });
  return busy;
}

async function saveMood(score) {
  const note = $('mood-note').value.trim();
  const btns = [...$('mood-faces').children];
  btns.forEach((b) => { b.disabled = true; b.classList.toggle('on', Number(b.dataset.score) === score); });
  $('mood-state').textContent = 'Saving…';
  try {
    await vaultPost('mood', { score, note });
    $('mood-note').value = '';
    $('mood-state').textContent = `Saved to today's note ${FACES[score - 1]}`;
    refreshInsights(true);
  } catch (err) {
    $('mood-state').textContent = err.message || 'Could not save';
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

function bars(rows, value, label, { max = Math.max(1, ...rows.map(value)), title = () => '' } = {}) {
  return `<div class="bars">${rows.map((r) => {
    const v = value(r);
    return `<div class="bar" title="${escapeHtml(title(r))}"><i data-css="--h:${Math.round((v / max) * 100)}%"></i><span>${escapeHtml(label(r))}</span></div>`;
  }).join('')}</div>`;
}

function renderMetrics(m) {
  const t = m.tiles;
  $('ins-tiles').innerHTML = [
    ['Open', t.open, 'tasks, no habits'], ['Overdue', t.overdue, 'past their 📅'], ['Due today', t.dueToday, ''], ['No date', t.undated, 'open, undated'],
  ].map(([k, v, s]) => `<div class="stat${k === 'Overdue' && v ? ' hot' : ''}"><span class="k">${k}</span><b>${v}</b><span class="s">${s}</span></div>`).join('');

  if (m.moodToday) {
    for (const b of $('mood-faces').children) b.classList.toggle('on', Number(b.dataset.score) === m.moodToday);
    if (!$('mood-state').textContent) $('mood-state').textContent = 'Checked in today. Tap again to add another.';
  }

  // Habit heatmap: 12 weeks, Monday rows on top.
  const first = new Date(`${m.habits[0].date}T00:00:00`);
  const pad = (first.getDay() + 6) % 7;
  const cells = [...Array(pad).fill(null), ...m.habits];
  $('ins-heat').innerHTML = `<div class="heat" data-css="--cols:${Math.ceil(cells.length / 7)}">${cells.map((h) => {
    if (!h) return '<i class="pad"></i>';
    const lvl = h.ratio == null ? 0 : h.ratio === 0 ? 1 : h.ratio < 0.5 ? 2 : h.ratio < 1 ? 3 : 4;
    return `<i class="l${lvl}" title="${h.date}: ${h.total ? `${h.done}/${h.total} habits` : 'no habits logged'}"></i>`;
  }).join('')}</div><p class="legend">Less <i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i> more · each square is a day's #habit boxes</p>`;

  $('ins-weeks').innerHTML = bars(m.weeks, (w) => w.closed, (w) => w.week.slice(-3), { title: (w) => `${w.week}: ${w.closed} closed` });
  $('ins-cadence').innerHTML = bars(m.cadence, (c) => c.entries, (c) => c.date.slice(8), { title: (c) => `${c.date}: ${c.entries} Work Log entries` });

  // Mood line over 30 days.
  const pts = m.mood.map((d, i) => (d.score ? [i, d.score] : null)).filter(Boolean);
  const W = 300; const H = 90;
  const x = (i) => 6 + (i / 29) * (W - 12);
  const y = (s) => H - 8 - ((s - 1) / 4) * (H - 20);
  $('ins-mood').innerHTML = pts.length
    ? `<svg viewBox="0 0 ${W} ${H}" class="moodline" role="img" aria-label="Mood over the last 30 days">
        ${[1, 3, 5].map((s) => `<line x1="0" x2="${W}" y1="${y(s)}" y2="${y(s)}" class="grid"/>`).join('')}
        <polyline points="${pts.map(([i, s]) => `${x(i)},${y(s)}`).join(' ')}" class="ln"/>
        ${pts.map(([i, s]) => `<circle cx="${x(i)}" cy="${y(s)}" r="3.2"><title>${m.mood[i].date}: ${FACES[s - 1]}</title></circle>`).join('')}
      </svg>`
    : '<p class="muted small">No mood check-ins yet. Pick a face above.</p>';

  $('ins-projects').innerHTML = m.projects.length
    ? `<ul class="hbars">${m.projects.map((p) => `<li><span>${escapeHtml(p.project)}</span><i data-css="--w:${Math.round((p.days / m.projects[0].days) * 100)}%"></i><b>${p.days} d</b></li>`).join('')}</ul>`
    : '<p class="muted small">No project named in a daily note in the last 30 days.</p>';
  for (const id of ['ins-heat', 'ins-weeks', 'ins-cadence', 'ins-projects']) applyCss($(id));
  $('recap-play').disabled = false;
  $('recap-sub').textContent = `${m.week.week} · ${m.week.closed} closed · ${m.week.logEntries} log entries`;
}

function noteChip(p) {
  return `<span class="wl" title="${escapeHtml(p)}">${escapeHtml(p.split('/').pop().replace(/\.md$/, ''))}</span>`;
}

function renderOnThisDay(o, err) {
  const el = $('ins-otd');
  if (!o) { el.innerHTML = `<p class="muted small">${escapeHtml(err?.message || 'Not available')}</p>`; return; }
  const items = [
    ...o.years.map((y) => ({ k: `${y.yearsAgo} year${y.yearsAgo > 1 ? 's' : ''} ago`, ...y })),
    ...(o.monthAgo ? [{ k: 'A month ago', ...o.monthAgo }] : []),
    ...(o.resurfaced ? [{ k: 'From further back', ...o.resurfaced }] : []),
  ];
  el.innerHTML = items.length
    ? items.map((i) => `<article class="otd"><p class="eyebrow">${escapeHtml(i.k)}</p>${noteChip(i.path)}<p>${escapeHtml(i.excerpt || '')}</p></article>`).join('')
    : '<p class="muted small">Nothing from this day in earlier years yet.</p>';
}

function renderLinks(l, err) {
  const el = $('ins-links');
  if (!l) { el.innerHTML = `<p class="muted small">${escapeHtml(err?.message || 'Not available')}</p>`; return; }
  el.innerHTML = l.notes.length
    ? l.notes.map((n) => `<div class="lsug"><div class="lhost">${noteChip(n.path)}<span class="muted small">worked on this week</span></div><ul>${n.candidates.map((c) => `<li>${noteChip(c.path)}<span class="why">${escapeHtml(c.why)}</span><button type="button" class="btn-mini" data-from="${escapeHtml(n.path)}" data-to="${escapeHtml(c.path)}">+ link</button></li>`).join('')}</ul></div>`).join('')
    : '<p class="muted small">No loose ends: the notes you touched this week already link what they mention.</p>';
}

async function addLink(e) {
  const b = e.target.closest('[data-from]');
  if (!b) return;
  b.disabled = true;
  b.textContent = 'Linking…';
  try {
    const r = await vaultPost('links', { from: b.dataset.from, to: b.dataset.to });
    b.textContent = r.note === 'already linked' ? 'Linked' : 'Linked ✓';
    b.classList.add('done');
  } catch (err) {
    b.disabled = false;
    b.textContent = '+ link';
    b.title = err.message || 'Could not link';
  }
}

// ------------------------------------------------------------ week recap

function playRecap(w) {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const el = $('recap');
  const stage = $('recap-stage');
  const fmt = (d) => new Date(`${d}T00:00:00`).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const days = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  const delta = w.closed - w.lastWeekClosed;
  const slides = [
    `<p class="eyebrow">Your week</p><h1 class="big">${escapeHtml(w.week)}</h1><p class="sub">${fmt(w.from)} to ${fmt(w.to)}</p>`,
    `<p class="eyebrow">Tasks closed</p><h1 class="big count" data-to="${w.closed}">0</h1><p class="sub">${delta === 0 ? 'Same as last week' : delta > 0 ? `${delta} more than last week` : `${-delta} fewer than last week`}</p>`,
    `<p class="eyebrow">Habits</p><div class="rgrid">${w.habits.map((h, i) => `<div><i class="fill" data-css="--d:${i * 0.18}s;--r:${h.ratio ?? 0}"></i><span>${days[i]}</span></div>`).join('')}</div><p class="sub">${w.habits.filter((h) => h.ratio === 1).length} full days</p>`,
    `<p class="eyebrow">Mood</p><div class="rmood">${w.mood.map((m, i) => `<div><i data-css="--d:${i * 0.15}s;--h:${m.score ? m.score * 20 : 4}%">${m.score ? FACES[m.score - 1] : ''}</i><span>${days[i]}</span></div>`).join('')}</div><p class="sub">${w.mood.some((m) => m.score) ? 'From your daily check-ins' : 'No check-ins this week'}</p>`,
    `<p class="eyebrow">Where the time went</p>${w.projects.length ? `<ul class="rrace">${w.projects.map((p, i) => `<li data-css="--d:${i * 0.2}s;--w:${Math.round((p.days / w.projects[0].days) * 100)}%"><span>${escapeHtml(p.project)}</span><i></i><b>${p.days} d</b></li>`).join('')}</ul>` : '<p class="sub">No project named in this week\'s daily notes</p>'}`,
    `<p class="eyebrow">Logged</p><h1 class="big count" data-to="${w.logEntries}">0</h1><p class="sub">Work Log entries this week. See you next week.</p>`,
  ];
  let i = 0;
  let timer = 0;
  const show = () => {
    stage.innerHTML = `<div class="slide">${slides[i]}</div>`;
    applyCss(stage);
    $('recap-dots').innerHTML = slides.map((_, k) => `<i class="${k < i ? 'done' : k === i ? 'now' : ''}"></i>`).join('');
    for (const c of stage.querySelectorAll('.count')) {
      const to = Number(c.dataset.to);
      if (reduce || !to) { c.textContent = to; continue; }
      const t0 = performance.now();
      const step = (t) => { const k = Math.min(1, (t - t0) / 1200); c.textContent = Math.round(to * (1 - (1 - k) ** 3)); if (k < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    }
    clearTimeout(timer);
    if (i < slides.length - 1) timer = setTimeout(next, 3800);
  };
  const next = () => { if (i < slides.length - 1) { i++; show(); } else close(); };
  const prev = () => { if (i > 0) { i--; show(); } };
  const close = () => { clearTimeout(timer); el.hidden = true; document.removeEventListener('keydown', key); el.onclick = null; };
  const key = (e) => { if (e.key === 'Escape') close(); else if (e.key === 'ArrowRight' || e.key === ' ') next(); else if (e.key === 'ArrowLeft') prev(); };
  el.onclick = (e) => {
    if (e.target.closest('#recap-close')) return close();
    const r = el.getBoundingClientRect();
    if (e.clientX < r.left + r.width / 3) prev(); else next();
  };
  document.addEventListener('keydown', key);
  el.hidden = false;
  show();
}
