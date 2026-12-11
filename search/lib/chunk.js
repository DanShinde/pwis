// Splits one (already redacted) Markdown note into passages for embedding.
// Each passage starts with the note name and its heading trail, so a chunk like
// "punch item 4 closed" still says which project and section it came from.

import { createHash } from 'node:crypto';

const TARGET = 1200;   // characters per passage, ~300 tokens: well under the 4,096-token input cap
const MIN_TAIL = 200;  // a shorter last piece is merged into the previous one

export function stripFrontmatter(text) {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

export function chunkNote(rel, text) {
  const title = rel.replace(/\.md$/i, '');
  const lines = stripFrontmatter(String(text)).replace(/\r/g, '').split('\n');
  const sections = []; // { trail, body }
  const trail = [];
  let body = [];
  let inFence = false;
  const flush = () => {
    const b = body.join('\n').trim();
    if (b) sections.push({ trail: trail.filter(Boolean).join(' > '), body: b });
    body = [];
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = !inFence && /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const level = h[1].length;
      trail.length = level - 1;
      trail[level - 1] = h[2].trim();
      continue;
    }
    body.push(line);
  }
  flush();

  const out = [];
  for (const s of sections) {
    for (const piece of split(s.body)) {
      const head = s.trail ? `${title} — ${s.trail}` : title;
      out.push(`${head}\n\n${piece}`);
    }
  }
  // A note with headings only (or nothing) still gets one passage, so its name is searchable.
  if (!out.length && title) out.push(title + (trail.length ? `\n\n${trail.filter(Boolean).join('\n')}` : ''));
  return out;
}

/** Packs paragraphs into ~TARGET-sized pieces; splits an oversized paragraph on sentence or word breaks. */
function split(body) {
  const paras = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const pieces = [];
  let cur = '';
  const push = () => { if (cur.trim()) pieces.push(cur.trim()); cur = ''; };
  for (let p of paras) {
    while (p.length > TARGET) {
      let cut = p.lastIndexOf('. ', TARGET);
      if (cut < TARGET / 2) cut = p.lastIndexOf('\n', TARGET);
      if (cut < TARGET / 2) cut = p.lastIndexOf(' ', TARGET);
      if (cut < TARGET / 2) cut = TARGET;
      push();
      pieces.push(p.slice(0, cut + 1).trim());
      p = p.slice(cut + 1).trim();
    }
    if (cur && cur.length + p.length + 2 > TARGET) push();
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur.trim()) {
    if (cur.trim().length < MIN_TAIL && pieces.length && pieces[pieces.length - 1].length + cur.length < TARGET * 1.5) {
      pieces[pieces.length - 1] += `\n\n${cur.trim()}`;
    } else push();
  }
  return pieces;
}

/** Content hash per passage, salted with provider + model so a provider switch re-embeds everything. */
export function chunkHash(provider, model, text) {
  return createHash('sha256').update(`${provider}\n${model}\n${text}`).digest('hex');
}
