// PWIS connector: entry point. One process per host, one profile per host.
// Listens on :8650 inside the Compose network; Caddy is the only public door.

import http from 'node:http';
import { createApp } from './lib/app.js';
import { ConfigError, loadConfig } from './lib/config.js';
import { sendResponse, toRequest } from './lib/http.js';

let cfg;
try {
  cfg = loadConfig(process.env);
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`[mcp] not starting: ${e.message}`);
    process.exit(78); // EX_CONFIG; Compose restarts, the log says why
  }
  throw e;
}

const app = await createApp(cfg);

const server = http.createServer(async (req, res) => {
  try {
    const response = await app.fetch(await toRequest(req, cfg.base));
    await sendResponse(res, response);
  } catch (e) {
    res.writeHead(e?.status === 413 ? 413 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e?.status === 413 ? 'body too large' : 'bad request' }));
  }
});
server.requestTimeout = 60000;
server.headersTimeout = 15000;
server.listen(cfg.port, '0.0.0.0', () => {
  console.log(`[mcp] ${cfg.title} connector on :${cfg.port}, public ${cfg.resource}, writes=${cfg.writes}`);
});
// Keep reads fresh: fast-forward the vault checkout every few minutes (0 = off).
if (cfg.pullMinutes > 0) {
  app.proposals.pull();
  setInterval(() => app.proposals.pull(), cfg.pullMinutes * 60000).unref();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
