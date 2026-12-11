// Meaning + keyword search over one profile's notes.
//  - meaning: the query is embedded and matched against vault_chunks (pgvector).
//  - keyword: the connector's word search over the checkout (vault.search).
//  - auto (default): both, merged by reciprocal rank fusion, so an exact code like
//    "A1562" and a vague "the conveyor with the late punch list" both land.
// If embeddings or the database fail, auto falls back to keyword and says so.

import { VaultError } from '../../mcp/lib/vault.js';

const RRF_K = 60;

function passage(content, max = 500) {
  // Drop the "note — heading" line added for embedding; keep the heading as context.
  const [head, ...rest] = content.split('\n\n');
  const body = rest.join('\n\n').trim() || head;
  const section = head.includes(' — ') ? head.split(' — ').slice(1).join(' — ') : '';
  return { section, text: body.length > max ? body.slice(0, max) + '…' : body };
}

export function createSearch({ vault, store, embedder, log = console.log }) {
  async function meaning(query, { limit, folder }) {
    const [vec] = await embedder.embed([query], 'query', { retries: 1 });
    const rows = await store.nearest(vec, { limit: Math.max(40, limit * 5), provider: embedder.provider, model: embedder.model, prefix: folder });
    const byNote = new Map();
    for (const r of rows) {
      // Defence in depth: never return a row this side's vault guard would refuse.
      if (!vault.allowed(r.path) || vault.isRatingFile(r.path)) continue;
      if (!byNote.has(r.path)) byNote.set(r.path, { path: r.path, similarity: Math.round((1 - Number(r.distance)) * 1000) / 1000, ...passage(r.content) });
    }
    return [...byNote.values()];
  }

  async function keyword(query, { limit, folder }) {
    try {
      return await vault.search(query, { limit, folder });
    } catch (e) {
      if (e instanceof VaultError && /query needs/.test(e.message)) return [];
      throw e;
    }
  }

  async function search(query, { limit = 8, folder = '', mode = 'auto' } = {}) {
    const q = String(query || '').trim().slice(0, 500);
    if (!q) throw new VaultError('query is required');
    const n = Math.max(1, Math.min(Number(limit) || 8, 25));
    const dir = folder ? String(folder).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
    if (dir && !vault.allowed(dir)) throw new VaultError('that folder is not available on this profile');

    if (mode === 'keyword') return { mode: 'keyword', results: (await keyword(q, { limit: n, folder: dir })).map((r) => ({ ...r, match: 'keyword' })) };

    let sem = null;
    let fallback = '';
    try {
      sem = await meaning(q, { limit: n, folder: dir });
    } catch (e) {
      if (e instanceof VaultError) throw e;
      fallback = `meaning search unavailable (${String(e.message || e).slice(0, 120)}); keyword results only`;
      log(`[search] ${fallback}`);
      if (mode === 'meaning') throw new VaultError(fallback.replace('; keyword results only', ''));
    }
    if (mode === 'meaning') return { mode: 'meaning', results: sem.slice(0, n).map((r) => ({ ...r, match: 'meaning' })) };

    const kw = await keyword(q, { limit: Math.max(n, 10), folder: dir });
    if (!sem) return { mode: 'keyword', note: fallback, results: kw.slice(0, n).map((r) => ({ ...r, match: 'keyword' })) };

    const merged = new Map();
    sem.slice(0, 20).forEach((r, i) => merged.set(r.path, { path: r.path, rrf: 1 / (RRF_K + i + 1), similarity: r.similarity, section: r.section, passage: r.text, match: 'meaning' }));
    kw.forEach((r, i) => {
      const m = merged.get(r.path);
      if (m) { m.rrf += 1 / (RRF_K + i + 1); m.match = 'both'; m.snippets = r.snippets; m.modified = r.modified; }
      else merged.set(r.path, { path: r.path, rrf: 1 / (RRF_K + i + 1), snippets: r.snippets, modified: r.modified, match: 'keyword' });
    });
    const results = [...merged.values()].sort((a, b) => b.rrf - a.rrf).slice(0, n).map(({ rrf, ...r }) => ({ ...r, score: Math.round(rrf * 10000) / 10000 }));
    return { mode: 'auto', results };
  }

  return { search };
}
