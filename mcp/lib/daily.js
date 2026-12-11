// Today's daily note, MyVault style (vault CLAUDE.md): `01-Daily/YYYY-MM-DD.md`,
// created flat from `90-Templates/Daily.md` when missing, with captures added
// to the end of its `## 📝 Work Log` section (Hermes does the same, see
// hermes/SOUL.work.md). Times and dates are Asia/Kolkata.

const IST_MS = 5.5 * 3600 * 1000;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A UTC Date whose UTC fields read as the IST calendar day of `ymd` (noon, so offsets never cross a day). */
function dayOf(ymd) { return new Date(`${ymd}T12:00:00Z`); }

function isoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const year = t.getUTCFullYear();
  return { year, week: Math.ceil(((t - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7) };
}

/** Subset of moment.js formatting used by Periodic Notes / Templater templates. */
export function formatDate(d, fmt) {
  const pad = (n) => String(n).padStart(2, '0');
  const ord = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  const w = isoWeek(d);
  const map = {
    YYYY: d.getUTCFullYear(), YY: String(d.getUTCFullYear()).slice(2), gggg: w.year, GGGG: w.year,
    MMMM: MONTHS[d.getUTCMonth()], MMM: MONTHS[d.getUTCMonth()].slice(0, 3), MM: pad(d.getUTCMonth() + 1), M: d.getUTCMonth() + 1,
    dddd: DAYS[d.getUTCDay()], ddd: DAYS[d.getUTCDay()].slice(0, 3), Do: ord(d.getUTCDate()), DD: pad(d.getUTCDate()), D: d.getUTCDate(),
    ww: pad(w.week), WW: pad(w.week), w: w.week, W: w.week,
  };
  return String(fmt).replace(/\[([^\]]*)\]|YYYY|YY|gggg|GGGG|MMMM|MMM|MM|M|dddd|ddd|Do|DD|D|ww|WW|w|W/g, (m, lit) => (lit !== undefined ? lit : String(map[m])));
}

const shift = (d, days) => new Date(d.getTime() + days * 86400000);

/** Resolves Periodic Notes `{{...}}` and simple Templater date tokens for the note's day. */
export function renderTemplate(text, ymd) {
  const d = dayOf(ymd);
  const rel = { date: 0, title: 0, yesterday: -1, tomorrow: 1 };
  let out = String(text).replace(/\{\{\s*(date|title|yesterday|tomorrow|monday|sunday)(?::([^}]+))?\s*\}\}/gi, (_, key, fmt) => {
    const k = key.toLowerCase();
    let day = d;
    if (k in rel) day = shift(d, rel[k]);
    else if (k === 'monday') day = shift(d, -((d.getUTCDay() + 6) % 7));
    else if (k === 'sunday') day = shift(d, 7 - (d.getUTCDay() || 7));
    return formatDate(day, (fmt || 'YYYY-MM-DD').trim());
  });
  out = out.replace(/<%[-_]?\s*tp\.date\.now\(\s*["']([^"']+)["']\s*(?:,\s*(-?\d+))?[^)]*\)\s*[-_]?%>/g, (_, fmt, off) => formatDate(shift(d, Number(off) || 0), fmt));
  out = out.replace(/<%[-_]?\s*tp\.file\.title\s*[-_]?%>/g, ymd);
  // Anything Templater-only that can't be resolved here is dropped rather than left as code.
  out = out.replace(/<%[\s\S]*?%>/g, '');
  return out;
}

export function minimalDaily(ymd) {
  const d = dayOf(ymd);
  return `---\ntype: daily\ndate: ${ymd}\nsource: vault\n---\n\n# ${formatDate(d, 'dddd, D MMMM YYYY')}\n\n## 📝 Work Log\n`;
}

export function timeIST(now = Date.now()) {
  return new Date(now + IST_MS).toISOString().slice(11, 16);
}

/** Inserts lines at the end of the Work Log section, or adds the section at the end. Keeps the file's line endings. */
export function insertWorkLog(text, lines) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const src = text.replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  let level = 0;
  let inFence = false;
  for (let i = 0; i < src.length; i++) {
    if (/^\s*(```|~~~)/.test(src[i])) inFence = !inFence;
    const h = !inFence && /^(#{1,6})\s+(.*)$/.exec(src[i]);
    if (h && /work\s*log/i.test(h[2])) { start = i; level = h[1].length; break; }
  }
  let out;
  if (start < 0) {
    while (src.length && src[src.length - 1].trim() === '') src.pop();
    out = [...src, '', '## 📝 Work Log', ...lines, ''];
  } else {
    let end = src.length;
    inFence = false;
    for (let i = start + 1; i < src.length; i++) {
      if (/^\s*(```|~~~)/.test(src[i])) inFence = !inFence;
      const h = !inFence && /^(#{1,6})\s+/.exec(src[i]);
      if (h && h[1].length <= level) { end = i; break; }
    }
    let at = end;
    while (at > start + 1 && src[at - 1].trim() === '') at--;
    out = [...src.slice(0, at), ...lines, ...src.slice(at)];
    if (end === src.length && out[out.length - 1] !== '') out.push('');
  }
  return out.join(eol);
}
