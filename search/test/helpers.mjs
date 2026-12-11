import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createVault } from '../../mcp/lib/vault.js';
import { DIMS } from '../lib/config.js';

export async function makeVault(extra = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pwis-search-'));
  const files = {
    '02-Projects/A1562.md': '---\ntype: project\n---\n# A1562 Conveyor\n\nFAT punch list is open. The conveyor belt delivery slipped two weeks because the motor vendor was late.\n\n## PLC\nSequencing reviewed with Rohit.\n',
    '03-Meetings/2026-12-01 Vendor sync.md': '# Vendor sync\n\nAgreed the gearbox supplier ships by Friday. Penalty clause discussed.\n',
    '04-People/Rohit G.md': '# Rohit G\n\n## About\nControls engineer.\n\n## ⭐ Monthly feedback / rating\n\n> SECRET-RATING-TEXT outstanding\n\n## Notes\nLikes conveyor work.\n',
    '00-Dashboard/Team Ratings.md': '# Team Ratings\nSECRET-ROSTER\n',
    'Personal/Health.md': '# Health\nPERSONAL-SECRET gym routine and conveyor joke\n',
    '90-Templates/Daily.md': '# template\n',
    ...extra,
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
  return dir;
}

export function vaultFor(dir, profile = 'work') {
  return createVault({ dir, profile });
}

// Deterministic stand-in for an embedding model: hashed bag of words, with a few
// synonyms folded together so "late supplier" can find "vendor was late".
const SYN = { supplier: 'vendor', delay: 'late', slipped: 'late', delayed: 'late', belt: 'conveyor' };
export function fakeEmbedder({ fail = false, provider = 'fake', model = 'fake-1' } = {}) {
  const calls = [];
  return {
    provider, model, calls,
    async embed(texts, kind) {
      calls.push({ n: texts.length, kind });
      if (fail) throw new Error('HTTP 503 from fake');
      return texts.map((t) => {
        const v = new Array(DIMS).fill(0);
        for (let w of t.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 2)) {
          w = SYN[w] || w;
          let h = 0;
          for (const c of w) h = (h * 31 + c.charCodeAt(0)) % DIMS;
          v[h] += 1;
        }
        const n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      });
    },
  };
}
