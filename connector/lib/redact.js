// Same rule as the host (mcp/lib/vault.js redact): people-rating sections never
// leave the PC. A heading that names a rating cuts everything down to the next
// heading of the same or higher level. Kept identical by connector/test.

const RATING_HEADING = /\b(rating|ratings|appraisal|feedback\s*\/\s*rating|performance review|parameters?)\b/i;

export function redact(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let cutLevel = 0;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = !inFence && /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      if (cutLevel && level <= cutLevel) cutLevel = 0;
      if (!cutLevel && RATING_HEADING.test(h[2])) {
        cutLevel = level;
        out.push(line, '*(section withheld: people ratings stay out of model context)*');
        continue;
      }
    }
    if (!cutLevel) out.push(line);
  }
  return out.join('\n');
}
