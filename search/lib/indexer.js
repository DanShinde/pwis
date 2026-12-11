// Keeps vault_chunks in step with this profile's side of MyVault.
// Incremental: a passage is embedded again only when its text (or the embedding
// provider/model) changed; notes that left the vault or this side are dropped.
// What gets indexed is exactly what the connector may read: the same vault guard
// (side split, skipped folders, Team Ratings) and rating sections already cut.

import { chunkHash, chunkNote } from './chunk.js';

const BATCH = 16;

export function createIndexer({ vault, store, embedder, log = console.log, pull = async () => {} }) {
  const status = { running: false, lastStart: null, lastEnd: null, lastError: null, lastRun: null };

  async function run() {
    if (status.running) return { skipped: 'already running' };
    status.running = true;
    status.lastStart = new Date().toISOString();
    const t0 = Date.now();
    const summary = { notes: 0, embedded: 0, unchanged: 0, removed: 0, skipped: 0 };
    try {
      await pull();
      const files = await vault.listFiles();
      const existing = await store.existing();
      const live = new Set();
      const queue = [];

      const flush = async () => {
        const batch = queue.splice(0, BATCH);
        if (!batch.length) return;
        const vecs = await embedder.embed(batch.map((c) => c.content), 'passage');
        await store.upsert(batch.map((c, i) => ({ ...c, provider: embedder.provider, model: embedder.model, embedding: vecs[i] })));
        summary.embedded += batch.length;
      };

      for (const f of files) {
        let note;
        try { note = await vault.readFull(f.rel); } catch { note = null; }
        if (!note) { summary.skipped += 1; continue; }
        live.add(f.rel);
        summary.notes += 1;
        const chunks = chunkNote(f.rel, note.text);
        const old = existing.get(f.rel) || [];
        if (old.length > chunks.length) await store.trim(f.rel, chunks.length);
        chunks.forEach((content, i) => {
          const sha256 = chunkHash(embedder.provider, embedder.model, content);
          if (old[i]?.sha256 === sha256) { summary.unchanged += 1; return; }
          queue.push({ path: f.rel, chunk_index: i, content, sha256 });
        });
        while (queue.length >= BATCH) await flush();
      }
      while (queue.length) await flush();

      // Anything indexed earlier that is gone, moved, now excluded or on the other side.
      const gone = [...existing.keys()].filter((p) => !live.has(p));
      await store.deletePaths(gone);
      summary.removed = gone.length;

      status.lastError = null;
      status.lastRun = { ...summary, seconds: Math.round((Date.now() - t0) / 1000) };
      log(`[search] index pass: ${summary.notes} notes, ${summary.embedded} passages embedded, ${summary.unchanged} unchanged, ${summary.removed} notes removed (${status.lastRun.seconds}s)`);
      return status.lastRun;
    } catch (e) {
      status.lastError = String(e.message || e).slice(0, 300);
      log(`[search] index pass failed: ${status.lastError}`);
      return { error: status.lastError, ...summary };
    } finally {
      status.running = false;
      status.lastEnd = new Date().toISOString();
    }
  }

  return { run, status };
}
