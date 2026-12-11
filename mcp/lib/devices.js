// Windows connector (devices) for ONE profile: Dan's PC dials OUT to this host
// with a per-device token, sends heartbeats, long-polls for jobs and posts
// voice transcripts. Nothing connects in to the PC.
//
//   POST /device/heartbeat           agent version, whisper state, allowlist
//   GET  /device/jobs?wait=25        long-poll: file jobs for this device
//   POST /device/jobs/<id>           result of one job
//   POST /device/transcripts         local whisper.cpp transcript -> capture proposal
//
// File jobs on the PC:
//   reads  (list, read)                 queued at once, answered while Claude waits
//   writes (create, append, replace, move)  held until Dan approves them on
//                                        /mcp/approvals, then queued for the PC
// Both this server and the agent check every path: this profile's side of the
// vault only, never ratings, dot folders or templates, .md/.txt files only. The
// agent also enforces its own read/write allowlist and refuses symlinks/junctions.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { json } from './http.js';
import { redact } from './vault.js';

export const READ_OPS = ['list', 'read'];
export const WRITE_OPS = ['create', 'append', 'replace', 'move'];
const ONLINE_MS = 3 * 60 * 1000;
const READ_WAIT_MS = 20000;
const READ_EXPIRE_MS = 60000;
const WRITE_EXPIRE_MS = 7 * 86400000;
const MAX_TEXT = 200 * 1024;
const MAX_DEVICES = 10;
const FILE_EXT = /\.(md|txt)$/i;

export class DeviceError extends Error {}

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const jobId = () => `j_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;

export function createDevices(cfg, store, vault, proposals, audit) {
  const bus = new EventEmitter();
  bus.setMaxListeners(50);
  const reads = new Map(); // in memory only: read jobs and their results never hit disk

  /** Server-side path guard (the agent repeats it). Vault-relative, forward slashes. */
  function cleanRel(input, { file = true, allowRoot = false } = {}) {
    let p = String(input ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!p) {
      if (allowRoot) return '';
      throw new DeviceError('path is required');
    }
    if (p.length > 240) throw new DeviceError('path too long');
    if (/[:*?"<>|\0]/.test(p)) throw new DeviceError('path has characters Windows paths cannot use here');
    if (p.split('/').some((s) => s === '..' || s === '.' || s === '' || /[. ]$/.test(s))) throw new DeviceError('path must stay inside the vault');
    if (!vault.allowed(p) || vault.isRatingFile(p)) throw new DeviceError('that path is not available on this profile');
    if (file && !FILE_EXT.test(p)) throw new DeviceError('only .md and .txt files');
    return path.posix.normalize(p);
  }

  // ------------------------------------------------------------ device records

  async function addDevice(name) {
    const label = String(name || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40) || 'Windows PC';
    if (Object.keys(store.data.devices).length >= MAX_DEVICES) throw new DeviceError(`at most ${MAX_DEVICES} devices`);
    const id = `d${randomBytes(5).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    await store.update((d) => { d.devices[id] = { name: label, hash: sha(secret), created: Date.now(), lastSeen: 0, info: {} }; });
    await audit('device-add', '', { client: label });
    // Shown once. Profile in the token so a work token pasted into the personal config fails loudly.
    return { id, name: label, token: `pwisd_${cfg.profile}_${id}_${secret}` };
  }

  async function removeDevice(id) {
    const dev = store.data.devices[id];
    if (!dev) return false;
    await store.update((d) => {
      delete d.devices[id];
      for (const j of d.deviceJobs) if (j.device === id && ['pending', 'queued', 'sent'].includes(j.status)) Object.assign(j, { status: 'cancelled', finished: Date.now() });
    });
    for (const [k, j] of reads) if (j.device === id) reads.delete(k);
    await audit('device-remove', '', { client: dev.name });
    return true;
  }

  /** Bearer pwisd_<profile>_<id>_<secret> -> device id, or null. */
  function authDevice(request) {
    const m = /^Bearer pwisd_([a-z]+)_(d[0-9a-f]{10})_([A-Za-z0-9_-]{30,60})$/.exec(request.headers.get('authorization') || '');
    if (!m || m[1] !== cfg.profile) return null;
    const dev = store.data.devices[m[2]];
    if (!dev) return null;
    const a = Buffer.from(dev.hash, 'hex');
    const b = Buffer.from(sha(m[3]), 'hex');
    return a.length === b.length && timingSafeEqual(a, b) ? m[2] : null;
  }

  function online(dev) { return dev.lastSeen && Date.now() - dev.lastSeen < ONLINE_MS; }

  /** The device jobs go to: the most recently seen one that is online. */
  function target() {
    const list = Object.entries(store.data.devices).filter(([, d]) => online(d)).sort((a, b) => b[1].lastSeen - a[1].lastSeen);
    if (!list.length) throw new DeviceError('No PC is online. Start the PWIS agent on the PC (it runs at sign-in) and try again.');
    return list[0][0];
  }

  function status() {
    const devices = Object.entries(store.data.devices).map(([id, d]) => ({
      id, name: d.name, online: !!online(d),
      last_seen: d.lastSeen ? new Date(d.lastSeen).toISOString() : null,
      agent_version: d.info.version || null,
      whisper: d.info.whisper || null,
      allowlist: { read: d.info.read || [], write: d.info.write || [] },
    }));
    const recent = store.data.deviceJobs.slice(-15).reverse().map(view);
    return { devices, recent_changes: recent };
  }

  // ------------------------------------------------------------ jobs

  function view(j) {
    return {
      id: j.id, op: j.op, path: j.path, ...(j.to ? { to: j.to } : {}), status: j.status,
      created: new Date(j.created).toISOString(),
      ...(j.finished ? { finished: new Date(j.finished).toISOString() } : {}),
      ...(j.error ? { error: j.error } : {}),
      ...(j.result?.note ? { note: j.result.note } : {}),
    };
  }

  function expire() {
    const now = Date.now();
    for (const [k, j] of reads) if (now - j.created > READ_EXPIRE_MS) reads.delete(k);
    const stale = store.data.deviceJobs.filter((j) => ['pending', 'queued'].includes(j.status) && now - j.created > WRITE_EXPIRE_MS);
    if (stale.length) store.update(() => { for (const j of stale) Object.assign(j, { status: 'expired', finished: now }); });
  }

  /** Read on the PC while the caller waits (Claude's tool call). */
  async function read(op, args) {
    if (!READ_OPS.includes(op)) throw new DeviceError('unknown read');
    const rel = op === 'list' ? cleanRel(args.path, { file: false, allowRoot: true }) : cleanRel(args.path);
    const j = { id: jobId(), op, path: rel, args: { max_chars: Math.min(Math.max(Number(args.max_chars) || 20000, 500), 100000) }, device: target(), status: 'queued', created: Date.now() };
    reads.set(j.id, j);
    bus.emit(`jobs:${j.device}`);
    const done = await new Promise((resolve) => {
      const t = setTimeout(() => { bus.off(`done:${j.id}`, resolve); resolve(null); }, cfg.deviceReadWaitMs ?? READ_WAIT_MS);
      bus.once(`done:${j.id}`, (r) => { clearTimeout(t); resolve(r); });
    });
    reads.delete(j.id);
    if (!done) throw new DeviceError('The PC did not answer in time. It may be asleep or offline.');
    if (!done.ok) throw new DeviceError(`PC refused: ${done.error || 'unknown error'}`);
    const r = done.result || {};
    if (op === 'read') {
      // Defence in depth: the agent redacts too.
      return { path: rel, text: redact(String(r.text || '')).slice(0, j.args.max_chars), truncated: !!r.truncated, modified: r.modified || null };
    }
    const entries = (Array.isArray(r.entries) ? r.entries : [])
      .filter((e) => e && typeof e.name === 'string' && !e.name.includes('/'))
      .filter((e) => vault.allowed(rel ? `${rel}/${e.name}` : e.name) && !vault.isRatingFile(rel ? `${rel}/${e.name}` : e.name))
      .slice(0, 500)
      .map((e) => ({ name: e.name, type: e.type === 'dir' ? 'dir' : 'file', ...(e.size != null ? { size: e.size } : {}), ...(e.modified ? { modified: e.modified } : {}) }));
    return { path: rel, entries };
  }

  /** A write on the PC: held until Dan approves it. */
  async function proposeWrite(args, cid) {
    const op = String(args.op || '');
    if (!WRITE_OPS.includes(op)) throw new DeviceError(`op must be one of ${WRITE_OPS.join(', ')}`);
    const rel = cleanRel(args.path);
    const to = op === 'move' ? cleanRel(args.to) : '';
    const text = op === 'move' ? '' : String(args.text ?? '').replace(/\r\n/g, '\n');
    if (op !== 'move' && !text.trim()) throw new DeviceError('text is required');
    if (Buffer.byteLength(text) > MAX_TEXT) throw new DeviceError('text is over 200 KB');
    if (Object.keys(store.data.devices).length === 0) throw new DeviceError('No PC is registered. Add one on the approvals page first.');
    const requestId = args.request_id ? String(args.request_id).slice(0, 100) : '';
    return store.update((d) => {
      const dup = requestId && d.deviceJobs.find((j) => j.requestId === requestId);
      if (dup) return { ...view(dup), duplicate: true };
      const j = { id: jobId(), op, path: rel, to, text, requestId, cid, status: 'pending', created: Date.now() };
      d.deviceJobs.push(j);
      return view(j);
    });
  }

  function pendingWrites() { return store.data.deviceJobs.filter((j) => j.status === 'pending'); }

  async function decideWrite(id, decision) {
    const j = store.data.deviceJobs.find((x) => x.id === id);
    if (!j) throw new DeviceError('no such change');
    if (j.status !== 'pending') return view(j);
    if (decision !== 'approve') {
      await store.update(() => Object.assign(j, { status: 'rejected', finished: Date.now(), text: '' }));
      return view(j);
    }
    const dev = target(); // the PC must be online to take it; otherwise it stays pending
    await store.update(() => Object.assign(j, { status: 'queued', device: dev, approved: Date.now() }));
    bus.emit(`jobs:${dev}`);
    return view(j);
  }

  function wire(j) {
    const base = { id: j.id, op: j.op, path: j.path };
    if (j.op === 'move') return { ...base, to: j.to };
    if (READ_OPS.includes(j.op)) return { ...base, max_chars: j.args.max_chars };
    return { ...base, text: j.text };
  }

  function queuedFor(dev) {
    const out = [];
    for (const j of reads.values()) if (j.device === dev && j.status === 'queued') out.push(j);
    for (const j of store.data.deviceJobs) if (j.device === dev && j.status === 'queued') out.push(j);
    return out.slice(0, 10);
  }

  // ------------------------------------------------------------ HTTP (agent side)

  async function handle(request, url) {
    const dev = authDevice(request);
    if (!dev) {
      await new Promise((r) => setTimeout(r, cfg.slowFail === false ? 0 : 400));
      return json({ error: 'unknown or revoked device token' }, 401, { 'www-authenticate': 'Bearer' });
    }
    const p = url.pathname;
    expire();

    if (p === '/device/heartbeat' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const list = (v) => (Array.isArray(v) ? v.map((s) => String(s).slice(0, 120)).slice(0, 30) : []);
      const info = {
        version: String(b.version || '').slice(0, 20),
        host: String(b.host || '').slice(0, 60),
        whisper: b.whisper && typeof b.whisper === 'object' ? { ready: !!b.whisper.ready, model: String(b.whisper.model || '').slice(0, 60) } : null,
        read: list(b.read), write: list(b.write),
      };
      const first = !store.data.devices[dev].lastSeen;
      await store.update((d) => { Object.assign(d.devices[dev], { lastSeen: Date.now(), info }); });
      if (first) await audit('device-online', '', { client: store.data.devices[dev].name });
      return json({ ok: true, profile: cfg.profile, device: dev, server_time: new Date().toISOString() });
    }

    if (p === '/device/jobs' && request.method === 'GET') {
      await store.update((d) => { d.devices[dev].lastSeen = Date.now(); });
      const waitMs = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), 25) * 1000;
      let jobs = queuedFor(dev);
      if (!jobs.length && waitMs) {
        await new Promise((resolve) => {
          const t = setTimeout(done, waitMs);
          function done() { clearTimeout(t); bus.off(`jobs:${dev}`, done); resolve(); }
          bus.on(`jobs:${dev}`, done);
        });
        jobs = queuedFor(dev);
      }
      const persisted = jobs.filter((j) => !reads.has(j.id));
      for (const j of jobs) if (reads.has(j.id)) j.status = 'sent';
      if (persisted.length) await store.update(() => { for (const j of persisted) Object.assign(j, { status: 'sent', sent: Date.now() }); });
      return json({ jobs: jobs.map(wire) });
    }

    const m = /^\/device\/jobs\/(j_[a-z0-9]+)$/.exec(p);
    if (m && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const r = { ok: b.ok === true, error: b.ok === true ? '' : String(b.error || 'failed').slice(0, 300), result: b.result && typeof b.result === 'object' ? b.result : {} };
      const rj = reads.get(m[1]);
      if (rj && rj.device === dev) { bus.emit(`done:${rj.id}`, r); return json({ ok: true }); }
      const j = store.data.deviceJobs.find((x) => x.id === m[1] && x.device === dev);
      if (!j) return json({ error: 'no such job' }, 404);
      if (['done', 'failed'].includes(j.status)) return json({ ok: true, duplicate: true });
      await store.update(() => Object.assign(j, {
        status: r.ok ? 'done' : 'failed', error: r.error || undefined, finished: Date.now(),
        result: { note: String(r.result.note || '').slice(0, 200) }, text: '',
      }));
      await audit('pc-change', '', { tool: `${j.op} ${j.path}`, ok: r.ok });
      return json({ ok: true });
    }

    if (p === '/device/transcripts' && request.method === 'POST') {
      if (cfg.writes === 'off') return json({ error: 'captures are off on this host (MCP_WRITES=off)' }, 403);
      const b = await request.json().catch(() => ({}));
      const text = String(b.text || '').trim();
      if (!text) return json({ error: 'text is required' }, 400);
      const title = `Voice note${b.source ? ` (${String(b.source).replace(/[\r\n#]/g, ' ').slice(0, 60)})` : ''}`;
      try {
        // Audio never leaves the PC; only the text, and only as a proposal Dan approves.
        const prop = await proposals.propose({ kind: 'note', title, text, request_id: b.request_id ? `voice:${String(b.request_id).slice(0, 80)}` : '' }, `device:${dev}`);
        await audit('voice-transcript', '', { client: store.data.devices[dev].name });
        return json({ ok: true, proposal: prop.id, status: prop.status, duplicate: !!prop.duplicate });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }
    return json({ error: 'not found' }, 404);
  }

  return { handle, addDevice, removeDevice, status, read, proposeWrite, pendingWrites, decideWrite, cleanRel };
}
