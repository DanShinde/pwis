import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createSearchApp } from '../lib/app.js';
import { chunkNote } from '../lib/chunk.js';
import { ConfigError, loadConfig } from '../lib/config.js';
import { createEmbedder } from '../lib/embed.js';
import { createIndexer } from '../lib/indexer.js';
import { createSearch } from '../lib/search.js';
import { cleanDatabaseUrl, createMemoryStore } from '../lib/store.js';
import { fakeEmbedder, makeVault, vaultFor } from './helpers.mjs';

const quiet = () => {};

async function setup(profile = 'work', embOpts = {}) {
  const dir = await makeVault();
  const vault = vaultFor(dir, profile);
  const store = createMemoryStore();
  const embedder = fakeEmbedder(embOpts);
  const indexer = createIndexer({ vault, store, embedder, log: quiet });
  const search = createSearch({ vault, store, embedder, log: quiet });
  return { dir, vault, store, embedder, indexer, search };
}

const contents = (store) => [...store.rows.values()].map((r) => r.content).join('\n');

test('chunkNote: heading trail, frontmatter dropped, long text split', () => {
  const c = chunkNote('02-Projects/A1562.md', '---\ntype: x\n---\n# A1562\n\nIntro.\n\n## PLC\nLadder.\n');
  assert.equal(c.length, 2);
  assert.match(c[0], /^02-Projects\/A1562 — A1562\n\nIntro\./);
  assert.match(c[1], /^02-Projects\/A1562 — A1562 > PLC\n\nLadder\./);
  assert.ok(!c.join().includes('type: x'));
  const long = chunkNote('n.md', 'word '.repeat(2000));
  assert.ok(long.length >= 8 && long.every((x) => x.length < 1300));
  assert.deepEqual(chunkNote('Empty.md', ''), ['Empty']);
});

test('work index: work side only, no ratings, no templates', async () => {
  const { store, indexer } = await setup('work');
  const r = await indexer.run();
  assert.ok(r.embedded > 0 && !r.error);
  const paths = new Set([...store.rows.values()].map((x) => x.path));
  assert.ok(paths.has('02-Projects/A1562.md'));
  assert.ok(paths.has('04-People/Rohit G.md'));
  for (const p of paths) assert.ok(!p.startsWith('Personal/') && !p.startsWith('90-Templates/') && !/Team Ratings/.test(p), p);
  const text = contents(store);
  assert.ok(!text.includes('SECRET-RATING-TEXT') && !text.includes('SECRET-ROSTER') && !text.includes('PERSONAL-SECRET'));
});

test('personal index: Personal/ only', async () => {
  const { store, indexer } = await setup('personal');
  await indexer.run();
  const paths = [...new Set([...store.rows.values()].map((x) => x.path))];
  assert.deepEqual(paths, ['Personal/Health.md']);
});

test('incremental: unchanged notes are not embedded again; edits and deletes are picked up', async () => {
  const { dir, store, embedder, indexer } = await setup();
  await indexer.run();
  const first = embedder.calls.length;
  const again = await indexer.run();
  assert.equal(again.embedded, 0);
  assert.equal(embedder.calls.length, first);
  await writeFile(path.join(dir, '03-Meetings/2026-12-01 Vendor sync.md'), '# Vendor sync\n\nGearbox now ships Monday.\n');
  await rm(path.join(dir, '02-Projects/A1562.md'));
  const r = await indexer.run();
  assert.equal(r.embedded, 1);
  assert.equal(r.removed, 1);
  assert.ok(contents(store).includes('ships Monday'));
  assert.ok(![...store.rows.values()].some((x) => x.path === '02-Projects/A1562.md'));
});

test('a provider or model switch re-embeds everything', async () => {
  const { vault, store, indexer } = await setup();
  await indexer.run();
  const n = store.rows.size;
  const other = fakeEmbedder({ model: 'fake-2' });
  const r = await createIndexer({ vault, store, embedder: other, log: quiet }).run();
  assert.equal(r.embedded, n);
  assert.ok([...store.rows.values()].every((x) => x.model === 'fake-2'));
});

test('auto search finds by meaning and by exact code', async () => {
  const { indexer, search } = await setup();
  await indexer.run();
  const byMeaning = await search.search('which supplier delay hit the belt', { mode: 'meaning' });
  assert.equal(byMeaning.results[0].path, '02-Projects/A1562.md');
  const auto = await search.search('A1562');
  assert.equal(auto.mode, 'auto');
  assert.equal(auto.results[0].path, '02-Projects/A1562.md');
  assert.ok(['both', 'keyword', 'meaning'].includes(auto.results[0].match));
  const folder = await search.search('vendor', { folder: '03-Meetings' });
  assert.ok(folder.results.every((x) => x.path.startsWith('03-Meetings/')));
});

test('search never returns ratings or the other side, even if a bad row sneaks into the table', async () => {
  const { store, embedder, indexer, search } = await setup();
  await indexer.run();
  const [v] = await embedder.embed(['conveyor gym routine'], 'passage');
  await store.upsert([{ path: 'Personal/Health.md', chunk_index: 0, content: 'Personal/Health\n\nPERSONAL-SECRET conveyor gym routine', sha256: 'x', provider: 'fake', model: 'fake-1', embedding: v }]);
  const r = await search.search('conveyor gym routine');
  const blob = JSON.stringify(r);
  assert.ok(!blob.includes('PERSONAL-SECRET') && !blob.includes('SECRET-RATING-TEXT'));
  await assert.rejects(search.search('x', { folder: 'Personal' }), /not available/);
});

test('embedding outage: auto falls back to keyword and says so; meaning mode errors', async () => {
  const { search } = await setup('work', { fail: true });
  const r = await search.search('conveyor');
  assert.equal(r.mode, 'keyword');
  assert.match(r.note, /keyword results only/);
  assert.ok(r.results.some((x) => x.path === '02-Projects/A1562.md'));
  await assert.rejects(search.search('conveyor', { mode: 'meaning' }), /unavailable/);
});

test('HTTP: key required, /search and MCP search_vault work, /healthz has counts only', async () => {
  const { store, embedder, indexer, search } = await setup();
  await indexer.run();
  const cfg = { profile: 'work', apiKey: 'k'.repeat(40) };
  const app = createSearchApp(cfg, { search, indexer, store, embedder });
  const H = { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' };
  const post = (p, body, headers = H) => app.fetch(new Request(`http://s${p}`, { method: 'POST', headers, body: JSON.stringify(body) }));

  assert.equal((await post('/search', { query: 'conveyor' }, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await post('/search', { query: 'conveyor' }, { authorization: 'Bearer wrong' })).status, 401);
  const s = await (await post('/search', { query: 'vendor late conveyor' })).json();
  assert.ok(s.results.length > 0);

  const health = await (await app.fetch(new Request('http://s/healthz'))).json();
  assert.ok(health.ok && health.chunks > 0 && health.notes > 0);
  assert.ok(!JSON.stringify(health).includes('conveyor'));

  const init = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const tools = await (await post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(tools.result.tools.map((t) => t.name), ['search_vault']);
  const call = await (await post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_vault', arguments: { query: 'gearbox supplier' } } })).json();
  assert.equal(call.result.isError, false);
  assert.ok(call.result.structuredContent.results.some((x) => x.path.startsWith('03-Meetings/')));
  const bad = await (await post('/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_vault', arguments: { query: 'x', folder: 'Personal' } } })).json();
  assert.equal(bad.result.isError, true);
});

test('config: fail-closed', () => {
  const base = { PWIS_PROFILE: 'work', DATABASE_URL: 'postgres://x', SEARCH_API_KEY: 'k'.repeat(40), NVIDIA_API_KEY: 'n' };
  assert.equal(loadConfig(base).model, 'nvidia/nemotron-3.5-embed-1b');
  assert.throws(() => loadConfig({ ...base, DATABASE_URL: '' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, SEARCH_API_KEY: 'short' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, NVIDIA_API_KEY: '' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, EMBED_PROVIDER: 'cloudflare' }), /CLOUDFLARE_API_TOKEN/);
  assert.equal(cleanDatabaseUrl('postgresql://u:p@h/db?sslmode=require&channel_binding=require'), 'postgresql://u:p@h/db?sslmode=require');
});

test('embedder: NVIDIA request shape, 1024 dims normalised, retries 429', async () => {
  let n = 0;
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    if (n++ === 0) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
    const v = Array.from({ length: 2048 }, (_, i) => (i < 1024 ? 2 : 9));
    return Response.json({ data: [{ index: 0, embedding: v }] });
  };
  const e = createEmbedder({ provider: 'nvidia', model: 'nvidia/nemotron-3.5-embed-1b', embedKey: 'k' }, { fetchImpl, minGapMs: 0 });
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => orig(fn, 0);
  try {
    const [vec] = await e.embed(['hello'], 'query');
    assert.equal(vec.length, 1024);
    assert.ok(Math.abs(Math.hypot(...vec) - 1) < 1e-9);
  } finally { globalThis.setTimeout = orig; }
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, 'https://integrate.api.nvidia.com/v1/embeddings');
  assert.deepEqual({ ...seen[1].body, input: undefined }, { model: 'nvidia/nemotron-3.5-embed-1b', input: undefined, input_type: 'query', dimensions: 1024, encoding_format: 'float', truncate: 'END' });
});
