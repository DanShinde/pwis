// MCP over Streamable HTTP, stateless: every POST /mcp carries one JSON-RPC
// message and gets one JSON answer (no SSE, no session id). That is enough for
// tools, works behind Caddy and keeps the 1 GB host's memory flat.

import { DeviceError, WRITE_OPS } from './devices.js';
import { ProposalError } from './proposals.js';
import { VaultError } from './vault.js';
import { json } from './http.js';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const VERSION = '0.1.0';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function toolDefs(cfg) {
  const side = cfg.profile === 'work' ? 'work side of MyVault (everything except Personal/)' : 'personal side of MyVault (Personal/ only)';
  const defs = [
    {
      name: 'search_notes',
      title: 'Search notes',
      description: cfg.searchUrl
        ? `Searches the ${side} by meaning and by keyword together, so vague questions ("what did we decide about the conveyor delay") and exact codes ("A1562") both work. Returns the best notes with a matching passage or lines. Use read_note to open one. People-rating sections are never returned.`
        : `Keyword search over the ${side}. Returns the best-matching notes with matching lines. Use read_note to open one. People-rating sections are never returned.`,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words to look for, e.g. "A1562 FAT punch list"' },
          folder: { type: 'string', description: 'Optional folder to search in, e.g. "02-Projects" or "03-Meetings"' },
          limit: { type: 'integer', minimum: 1, maximum: 25, default: 8 },
          ...(cfg.searchUrl ? { mode: { type: 'string', enum: ['auto', 'meaning', 'keyword'], default: 'auto', description: 'auto = meaning + keyword (default)' } } : {}),
        },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { title: 'Search notes', ...READ },
      scope: 'vault.read',
    },
    {
      name: 'read_note',
      title: 'Read a note',
      description: 'Returns one Markdown note by its vault path (as given by search_notes or list_notes).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Vault-relative path, e.g. "01-Daily/2026-12-10.md"' },
          max_chars: { type: 'integer', minimum: 500, maximum: 100000, default: 20000 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { title: 'Read a note', ...READ },
      scope: 'vault.read',
    },
    {
      name: 'list_notes',
      title: 'List recent notes',
      description: 'Lists notes, most recently changed first, optionally in one folder (e.g. "01-Daily", "02-Projects", "07-Weekly").',
      inputSchema: {
        type: 'object',
        properties: {
          folder: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 30 },
        },
        additionalProperties: false,
      },
      annotations: { title: 'List recent notes', ...READ },
      scope: 'vault.read',
    },
    {
      name: 'list_tasks',
      title: 'List tasks',
      description: 'Lists Obsidian Tasks checkboxes (📅 due, ✅ done, 🔺⏫🔼 priority) across the vault, soonest due first. status: open (default), overdue, done or all. Habit checkboxes are skipped.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'overdue', 'done', 'all'], default: 'open' },
          due_before: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
          due_after: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
          folder: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 300, default: 50 },
        },
        additionalProperties: false,
      },
      annotations: { title: 'List tasks', ...READ },
      scope: 'vault.read',
    },
    {
      name: 'list_proposals',
      title: 'List proposed captures',
      description: 'Shows captures proposed through this connector and whether Dan approved them.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'applied', 'rejected', 'all'], default: 'pending' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
        additionalProperties: false,
      },
      annotations: { title: 'List proposed captures', ...READ },
      scope: 'vault.read',
    },
  ];
  if (cfg.writes === 'propose') {
    defs.push({
      name: 'propose_capture',
      title: 'Propose a task or note',
      description: `Proposes adding a task or a note. ${cfg.inboxPath === 'daily' ? "By default it goes to the Work Log of today's daily note (01-Daily/YYYY-MM-DD.md, created from the template if missing), kept near-verbatim; with target it is appended to an existing note instead, e.g. a project-scoped task to its 02-Projects note or a meeting action to its 03-Meetings note. Don't put Dan's captures in 08-AI (that folder is for AI research and generated content)." : `It goes to ${cfg.inboxPath}, or with target to an existing note.`} Nothing is written until Dan approves it at ${cfg.base}/mcp/approvals; tell him to approve it there. Tasks always get a 📅 due date (today when none is given; say so). Use request_id to make retries safe.`,
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['task', 'note'] },
          text: { type: 'string', description: 'Task text (one line) or note body (Markdown)' },
          title: { type: 'string', description: 'Note title (notes only)' },
          due: { type: 'string', description: 'YYYY-MM-DD (tasks only; default today)' },
          priority: { type: 'string', enum: ['highest', 'high', 'medium'] },
          target: { type: 'string', description: "Optional existing note to append to, e.g. \"02-Projects/A1562.md\". Empty = today's daily note" },
          request_id: { type: 'string', description: 'Any unique id; a retry with the same id returns the first proposal' },
        },
        required: ['kind', 'text'],
        additionalProperties: false,
      },
      annotations: { title: 'Propose a task or note', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scope: 'vault.propose',
    });
  }
  if (cfg.devices) {
    const pathProp = { type: 'string', description: 'Vault-relative path on the PC, e.g. "08-AI/Plan.md"' };
    defs.push(
      {
        name: 'pc_status',
        title: "PC connector status",
        description: "Shows whether Dan's Windows PC agent is online (heartbeat), its local whisper.cpp state, the folders it allows, and recent PC file changes with their state.",
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { title: 'PC connector status', ...READ },
        scope: 'vault.read',
      },
      {
        name: 'pc_list_files',
        title: "List files on Dan's PC",
        description: `Lists a folder of the ${side} as it is right now on Dan's PC (E:\\Vault), including edits not yet synced. Only folders the PC agent allows. Needs the PC online.`,
        inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Vault-relative folder, "" for the top' } }, additionalProperties: false },
        annotations: { title: "List files on Dan's PC", ...READ },
        scope: 'vault.read',
      },
      {
        name: 'pc_read_file',
        title: "Read a file on Dan's PC",
        description: "Reads one .md or .txt file from Dan's PC vault as it is right now. People-rating sections are cut. Needs the PC online.",
        inputSchema: { type: 'object', properties: { path: pathProp, max_chars: { type: 'integer', minimum: 500, maximum: 100000, default: 20000 } }, required: ['path'], additionalProperties: false },
        annotations: { title: "Read a file on Dan's PC", ...READ },
        scope: 'vault.read',
      },
    );
    if (cfg.writes === 'propose') {
      defs.push({
        name: 'propose_pc_file_change',
        title: "Propose a file change on Dan's PC",
        description: `Proposes a change to a .md/.txt file in Dan's PC vault: create (new file), append, replace (whole file; the PC keeps a backup) or move. Follow the vault's CLAUDE.md: Dan's own words go near-verbatim into 01-Daily/02-Projects/03-Meetings/04-People/05-Ideas/07-Weekly; 08-AI is only for AI research, SOPs and generated content; never 06-Tasks. Nothing changes until Dan approves it at ${cfg.base}/mcp/approvals; the PC then applies it, only inside its allowed write folders. Prefer propose_capture for simple tasks and notes. Use request_id to make retries safe.`,
        inputSchema: {
          type: 'object',
          properties: {
            op: { type: 'string', enum: WRITE_OPS },
            path: pathProp,
            text: { type: 'string', description: 'File content (create/replace) or text to add (append). Not for move.' },
            to: { type: 'string', description: 'New vault-relative path (move only)' },
            request_id: { type: 'string' },
          },
          required: ['op', 'path'],
          additionalProperties: false,
        },
        annotations: { title: "Propose a file change on Dan's PC", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        scope: 'vault.propose',
      });
    }
  }
  return defs;
}

function rpcResult(id, result) { return json({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message, status = 200) { return json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status); }

export function createMcp(cfg, { vault, proposals, devices, audit, fetchImpl = fetch }) {
  const defs = toolDefs(cfg);
  const byName = new Map(defs.map((d) => [d.name, d]));

  const handlers = {
    search_notes: (a) => searchNotes(a),
    read_note: (a) => vault.readNote(a.path, a.max_chars),
    list_notes: (a) => vault.listNotes({ folder: a.folder, limit: a.limit }),
    list_tasks: (a) => vault.listTasks({ status: a.status || 'open', dueBefore: a.due_before || '', dueAfter: a.due_after || '', folder: a.folder, limit: a.limit }),
    list_proposals: (a) => ({ proposals: proposals.list(a.status || 'pending', a.limit) }),
    propose_capture: async (a, auth) => {
      const p = await proposals.propose(a, auth.cid);
      return { ...p, approve_at: `${cfg.base}/mcp/approvals`, message: 'Proposed. Nothing is written until Dan approves it.' };
    },
    pc_status: () => devices.status(),
    pc_list_files: (a) => devices.read('list', a),
    pc_read_file: (a) => devices.read('read', a),
    propose_pc_file_change: async (a, auth) => {
      const j = await devices.proposeWrite(a, auth.cid);
      return { ...j, approve_at: `${cfg.base}/mcp/approvals`, message: 'Proposed. Nothing changes on the PC until Dan approves it.' };
    },
  };

  // Meaning + keyword through the search service when it is configured; its own
  // keyword search when not, or when the service can't be reached.
  async function searchNotes(a) {
    if (cfg.searchUrl && a.mode !== 'keyword') {
      try {
        const res = await fetchImpl(`${cfg.searchUrl}/search`, {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.searchKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ query: a.query, limit: a.limit, folder: a.folder, mode: a.mode || 'auto' }),
          signal: AbortSignal.timeout(25000),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 400 && data.error) throw new VaultError(data.error);
        if (res.ok && Array.isArray(data.results)) {
          // Defence in depth: the service runs the same guard, check again here.
          const results = data.results.filter((r) => vault.allowed(r.path));
          return { mode: data.mode, ...(data.note ? { note: data.note } : {}), results };
        }
        console.error(`[mcp] search service answered HTTP ${res.status}; using keyword search`);
      } catch (e) {
        if (e instanceof VaultError) throw e;
        console.error(`[mcp] search service unreachable (${e.message}); using keyword search`);
      }
      const results = await vault.search(a.query, { limit: a.limit, folder: a.folder });
      return { mode: 'keyword', note: 'meaning search unavailable right now; keyword results only', results };
    }
    return { mode: 'keyword', results: await vault.search(a.query, { limit: a.limit, folder: a.folder }) };
  }

  async function callTool(params, auth) {
    const def = byName.get(params?.name);
    if (!def) return { error: [-32602, `Unknown tool: ${params?.name}`] };
    if (!auth.scopes.includes(def.scope)) {
      return { result: { content: [{ type: 'text', text: `This connection was not granted ${def.scope}. Reconnect and allow it.` }], isError: true } };
    }
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const t0 = Date.now();
    try {
      const data = await handlers[def.name](args, auth);
      // structuredContent must be a JSON object (MCP spec); every handler returns one.
      await audit('tool', auth.cid, { tool: def.name, ok: true, ms: Date.now() - t0 });
      return { result: { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }], structuredContent: data, isError: false } };
    } catch (e) {
      const known = e instanceof VaultError || e instanceof ProposalError || e instanceof DeviceError;
      await audit('tool', auth.cid, { tool: def.name, ok: false, ms: Date.now() - t0 });
      if (!known) console.error(`[mcp] ${def.name} failed:`, e);
      return { result: { content: [{ type: 'text', text: known ? e.message : 'Internal error; see the server log.' }], isError: true } };
    }
  }

  /** POST /mcp body (already authenticated). */
  async function handle(request, auth) {
    const pv = request.headers.get('mcp-protocol-version');
    if (pv && !PROTOCOL_VERSIONS.includes(pv)) return rpcError(null, -32600, `Unsupported MCP-Protocol-Version ${pv}`, 400);
    let msg;
    try { msg = await request.json(); } catch { return rpcError(null, -32700, 'Parse error', 400); }
    if (Array.isArray(msg)) return rpcError(null, -32600, 'Batches are not supported', 400);
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      // A response or junk; responses from the client need no answer.
      if (msg && msg.jsonrpc === '2.0' && ('result' in msg || 'error' in msg)) return new Response(null, { status: 202 });
      return rpcError(msg?.id, -32600, 'Invalid request', 400);
    }
    const isNotification = !('id' in msg);
    if (isNotification) return new Response(null, { status: 202 });

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return rpcResult(msg.id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: `pwis-${cfg.profile}`, title: cfg.title, version: VERSION },
          instructions: [
            `${cfg.title}: Dan's ${cfg.profile} notes from MyVault (Obsidian, Git).`,
            'Folders: 01-Daily (YYYY-MM-DD.md), 02-Projects, 03-Meetings, 04-People, 05-Ideas, 07-Weekly, 08-AI.',
            'Read freely. Writes are proposals only: Dan approves them on the approvals page. Never ask for or repeat people ratings.',
            'Dates are Asia/Kolkata.',
          ].join(' '),
        });
      }
      case 'ping':
        return rpcResult(msg.id, {});
      case 'tools/list':
        return rpcResult(msg.id, { tools: defs.map(({ scope, ...d }) => d) });
      case 'tools/call': {
        const r = await callTool(msg.params, auth);
        return r.error ? rpcError(msg.id, r.error[0], r.error[1]) : rpcResult(msg.id, r.result);
      }
      case 'resources/list':
        return rpcResult(msg.id, { resources: [] });
      case 'prompts/list':
        return rpcResult(msg.id, { prompts: [] });
      default:
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  return { handle, defs };
}
