// Voice notes recorded offline. The audio waits in IndexedDB (this origin
// only, so work and personal never share it), is transcribed when the
// connection is back, and then waits again as text until you choose to use or
// discard it. Nothing is sent to Hermes without you pressing Send.

const DB = 'pwis-voice';
const STORE = 'notes';
const MAX_NOTES = 20;

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(out && 'result' in out ? out.result : undefined); };
    t.onerror = () => { db.close(); reject(t.error); };
  });
}

export const available = () => typeof indexedDB !== 'undefined';

export async function list() {
  const all = (await tx('readonly', (s) => s.getAll())) || [];
  return all.sort((a, b) => a.at - b.at);
}

export async function add(blob, ms) {
  const notes = await list();
  if (notes.length >= MAX_NOTES) throw new Error(`Up to ${MAX_NOTES} voice notes can wait offline.`);
  const note = { id: `v-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, at: Date.now(), ms, blob, type: blob.type, status: 'waiting', text: '' };
  await tx('readwrite', (s) => s.put(note));
  return note;
}

export async function update(id, patch) {
  const notes = await list();
  const n = notes.find((x) => x.id === id);
  if (!n) return null;
  Object.assign(n, patch);
  if (n.status === 'ready') n.blob = null; // audio no longer needed once it is text
  await tx('readwrite', (s) => s.put(n));
  return n;
}

export async function remove(id) {
  await tx('readwrite', (s) => s.delete(id));
}
