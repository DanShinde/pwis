// Runs against a real Postgres + pgvector when PG_TEST_URL is set (CI service
// container); skipped otherwise. Applies the repo's migrations first.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createIndexer } from '../lib/indexer.js';
import { createSearch } from '../lib/search.js';
import { createPgStore } from '../lib/store.js';
import { fakeEmbedder, makeVault, vaultFor } from './helpers.mjs';

const url = process.env.PG_TEST_URL;
const migrations = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../db/migrations');

test('Postgres + pgvector: migrations, index, search, trim', { skip: !url && 'PG_TEST_URL not set' }, async () => {
  const pg = (await import('postgres')).default;
  const admin = pg(url, { max: 1, onnotice: () => {} });
  try {
    for (let round = 0; round < 2; round++) { // twice: migrations must be idempotent
      for (const f of (await readdir(migrations)).filter((x) => x.endsWith('.sql')).sort()) {
        await admin.unsafe(await readFile(path.join(migrations, f), 'utf8'));
      }
    }
  } finally { await admin.end(); }

  const store = await createPgStore(url + (url.includes('?') ? '&' : '?') + 'channel_binding=disable');
  try {
    assert.equal(await store.check(), 'vector(1024)');
    const vault = vaultFor(await makeVault(), 'work');
    const embedder = fakeEmbedder();
    const r = await createIndexer({ vault, store, embedder, log: () => {} }).run();
    assert.ok(!r.error, r.error);
    assert.ok(r.embedded > 0);
    const again = await createIndexer({ vault, store, embedder, log: () => {} }).run();
    assert.equal(again.embedded, 0);

    const search = createSearch({ vault, store, embedder, log: () => {} });
    const s = await search.search('supplier delay on the belt', { mode: 'meaning' });
    assert.equal(s.results[0].path, '02-Projects/A1562.md');
    const f = await search.search('vendor', { folder: '03-Meetings', mode: 'meaning' });
    assert.ok(f.results.length && f.results.every((x) => x.path.startsWith('03-Meetings/')));

    await store.trim('02-Projects/A1562.md', 0);
    const st = await store.stats({ provider: 'fake', model: 'fake-1' });
    assert.equal(st.stale, 0);
    assert.ok(st.notes >= 2);
  } finally { await store.close(); }
});
