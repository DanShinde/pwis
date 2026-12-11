// HTTP surface of the search service. Only reachable inside the host's Compose
// network (no published port, not routed by Caddy), and still behind a bearer key.
//   GET  /healthz           liveness + index counts (no note content)
//   POST /search            { query, limit?, folder?, mode? } -> results  (connector)
//   POST /mcp               minimal MCP server with one tool, search_vault  (Hermes)
//   POST /reindex           starts an index pass now

import { timingSafeEqual } from 'node:crypto';
import { VaultError } from '../../mcp/lib/vault.js';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

export function searchTool(profile) {
  const side = profile === 'work' ? 'work side of MyVault (everything except Personal/)' : 'personal side of MyVault (Personal/ only)';
  return {
    name: 'search_vault',
    title: 'Search the vault by meaning',
    description: `Finds notes in the ${side} by meaning and by keyword together, so it works for vague questions ("what did we decide about the conveyor delay") and exact codes ("A1562"). Returns note paths with the best passage. Open a note with your file tools (vault at /opt/data/vault) for the full text. People-rating sections are never indexed.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A question or words to look for' },
        folder: { type: 'string', description: 'Optional folder, e.g. "02-Projects" or "03-Meetings"' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 8 },
        mode: { type: 'string', enum: ['auto', 'meaning', 'keyword'], default: 'auto', description: 'auto = meaning + keyword (default)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { title: 'Search the vault', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
}

export function createSearchApp(cfg, { search, indexer, store, embedder }) {
  const want = Buffer.from(`Bearer ${cfg.apiKey}`);
  const authed = (req) => {
    const got = Buffer.from(req.headers.get('authorization') || '');
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const tool = searchTool(cfg.profile);

  async function runSearch(args) {
    return search.search(args.query, { limit: args.limit, folder: args.folder, mode: args.mode || 'auto' });
  }

  async function mcp(request) {
    let msg;
    try { msg = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return new Response(null, { status: 202 });
    if (!('id' in msg)) return new Response(null, { status: 202 });
    const ok = (result) => json({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: `pwis-vault-${cfg.profile}`, version: '0.1.0' },
          instructions: 'Use search_vault first when a question may be answered by Dan\'s notes.',
        });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: [tool] });
      case 'tools/call': {
        if (msg.params?.name !== tool.name) return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${msg.params?.name}` } });
        try {
          const data = await runSearch(msg.params.arguments || {});
          return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 1) }], structuredContent: data, isError: false });
        } catch (e) {
          const known = e instanceof VaultError;
          if (!known) console.error('[search] search_vault failed:', e);
          return ok({ content: [{ type: 'text', text: known ? e.message : 'Search failed; see the search service log.' }], isError: true });
        }
      }
      default: return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }

  async function fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/healthz' && request.method === 'GET') {
      let stats = null;
      try { stats = await store.stats({ provider: embedder.provider, model: embedder.model }); } catch (e) { stats = { error: 'database unreachable' }; }
      return json({ ok: !stats.error, profile: cfg.profile, provider: embedder.provider, model: embedder.model, ...stats, index: indexer.status });
    }
    if (!authed(request)) return json({ error: 'unauthorized' }, 401);
    if (pathname === '/mcp') {
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
      return mcp(request);
    }
    if (pathname === '/search' && request.method === 'POST') {
      let args;
      try { args = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      try {
        return json(await runSearch(args || {}));
      } catch (e) {
        if (e instanceof VaultError) return json({ error: e.message }, 400);
        console.error('[search] /search failed:', e);
        return json({ error: 'search failed' }, 500);
      }
    }
    if (pathname === '/reindex' && request.method === 'POST') {
      if (indexer.status.running) return json({ started: false, reason: 'already running' }, 202);
      indexer.run();
      return json({ started: true }, 202);
    }
    return json({ error: 'not found' }, 404);
  }

  return { fetch };
}
