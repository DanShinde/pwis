// Tiny JSON-file store for one single-user server: registered OAuth clients,
// refresh tokens (hashed), write proposals, a short audit trail, and the
// Windows connector's devices (token hashes only) and approved PC file changes.
// Writes are atomic (temp file + rename) and serialised in-process.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const EMPTY = () => ({ version: 1, clients: {}, refresh: {}, proposals: [], audit: [], devices: {}, deviceJobs: [] });
const MAX_CLIENTS = 50;
const MAX_PROPOSALS = 500;
const MAX_AUDIT = 300;
const MAX_DEVICE_JOBS = 300;

export async function openStore(dir) {
  let data = EMPTY();
  let file = null;
  if (dir) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    file = path.join(dir, 'state.json');
    try { data = { ...EMPTY(), ...JSON.parse(await readFile(file, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  let chain = Promise.resolve();

  function prune(now = Date.now()) {
    for (const [k, v] of Object.entries(data.refresh)) if (v.exp < now) delete data.refresh[k];
    const ids = Object.keys(data.clients).sort((a, b) => data.clients[a].created - data.clients[b].created);
    // Drop the oldest clients past the cap, but never one that still has a live refresh token.
    const live = new Set(Object.values(data.refresh).map((r) => r.cid));
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_CLIENTS))) if (!live.has(id)) delete data.clients[id];
    if (data.proposals.length > MAX_PROPOSALS) {
      const pending = data.proposals.filter((p) => p.status === 'pending');
      const rest = data.proposals.filter((p) => p.status !== 'pending').slice(-(MAX_PROPOSALS - pending.length));
      data.proposals = [...rest, ...pending].sort((a, b) => a.created - b.created);
    }
    if (data.deviceJobs.length > MAX_DEVICE_JOBS) {
      const open = data.deviceJobs.filter((j) => ['pending', 'queued', 'sent'].includes(j.status));
      const rest = data.deviceJobs.filter((j) => !open.includes(j)).slice(-(MAX_DEVICE_JOBS - open.length));
      data.deviceJobs = [...rest, ...open].sort((a, b) => a.created - b.created);
    }
    if (data.audit.length > MAX_AUDIT) data.audit = data.audit.slice(-MAX_AUDIT);
  }

  /** Runs fn(data) and saves, one at a time. fn's return value is passed through. */
  function update(fn) {
    const run = chain.then(async () => {
      const result = await fn(data);
      prune();
      if (file) {
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
        await rename(tmp, file);
      }
      return result;
    });
    chain = run.catch(() => {});
    return run;
  }

  return { get data() { return data; }, update };
}
