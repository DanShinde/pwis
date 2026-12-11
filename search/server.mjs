// PWIS vault search: entry point. One process per host, one profile per host.
// Indexes this side of MyVault into the profile's Neon database on a timer, and
// answers meaning + keyword search on :8660 inside the Compose network only.

import { execFile } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { sendResponse, toRequest } from '../mcp/lib/http.js';
import { createVault } from '../mcp/lib/vault.js';
import { createSearchApp } from './lib/app.js';
import { ConfigError, DIMS, loadConfig } from './lib/config.js';
import { createEmbedder } from './lib/embed.js';
import { createIndexer } from './lib/indexer.js';
import { createSearch } from './lib/search.js';
import { createPgStore } from './lib/store.js';

let cfg;
try {
  cfg = loadConfig(process.env);
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`[search] not starting: ${e.message}`);
    process.exit(78);
  }
  throw e;
}

const vault = createVault({ dir: cfg.vaultDir, profile: cfg.profile, exclude: cfg.exclude });
const store = await createPgStore(cfg.databaseUrl);
const column = await store.check().catch((e) => { console.error(`[search] database check failed: ${e.message}`); return ''; });
if (column && column !== `vector(${DIMS})`) {
  console.error(`[search] vault_chunks.embedding is ${column}, expected vector(${DIMS}); run scripts/db-migrate.sh`);
  process.exit(78);
}
const embedder = createEmbedder(cfg);

const run = promisify(execFile);
async function pull() {
  if (!cfg.git) return;
  if (!(await access(path.join(vault.root, '.git')).then(() => true, () => false))) return;
  const args = ['-c', 'credential.helper='];
  try { if ((await stat(cfg.gitCredentials)).size > 0) args.push('-c', `credential.helper=store --file=${cfg.gitCredentials}`); } catch { /* no credentials: public or already fetched */ }
  await run('git', [...args, 'pull', '-q', '--ff-only'], {
    cwd: vault.root, timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', GIT_TERMINAL_PROMPT: '0' },
  }).catch((e) => console.log(`[search] git pull skipped: ${String(e.stderr || e.message).split('\n')[0].slice(0, 160)}`));
}

const indexer = createIndexer({ vault, store, embedder, pull });
const search = createSearch({ vault, store, embedder });
const app = createSearchApp(cfg, { search, indexer, store, embedder });

const server = http.createServer(async (req, res) => {
  try {
    await sendResponse(res, await app.fetch(await toRequest(req, 'http://search.internal')));
  } catch (e) {
    res.writeHead(e?.status === 413 ? 413 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad request' }));
  }
});
server.requestTimeout = 60000;
server.listen(cfg.port, '0.0.0.0', () => {
  console.log(`[search] ${cfg.profile} vault search on :${cfg.port}, ${cfg.provider} ${cfg.model}, index every ${cfg.indexMinutes || 'never (manual)'} min`);
});

indexer.run();
if (cfg.indexMinutes > 0) setInterval(() => indexer.run(), cfg.indexMinutes * 60000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(async () => { await store.close(); process.exit(0); }));
