// Chats kept in this browser, for this origin only. Each profile is its own
// origin (its own Pages project), so the work and personal stores never meet.
// Hermes keeps the real history per session; this is the local transcript.

const KEY = 'pwis.chats.v1';
const MAX_CHATS = 60;

export const uid = (prefix) =>
  `${prefix}-${(crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`).replace(/[^A-Za-z0-9-]/g, '')}`;

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

let chats = load();
const listeners = new Set();

function save() {
  chats.sort((a, b) => b.updatedAt - a.updatedAt);
  if (chats.length > MAX_CHATS) chats = chats.slice(0, MAX_CHATS);
  try {
    localStorage.setItem(KEY, JSON.stringify(chats));
  } catch {
    // Storage full: drop the oldest half and try once more.
    chats = chats.slice(0, Math.ceil(chats.length / 2));
    try { localStorage.setItem(KEY, JSON.stringify(chats)); } catch { /* give up quietly */ }
  }
  for (const fn of listeners) fn();
}

window.addEventListener('storage', (e) => {
  if (e.key === KEY) { chats = load(); for (const fn of listeners) fn(); }
});

export const onChange = (fn) => listeners.add(fn);
export const allChats = () => chats;
export const getChat = (id) => chats.find((c) => c.id === id) || null;

export function newChat() {
  const now = Date.now();
  const chat = { id: uid('c'), sessionId: uid('pwis-web'), title: 'New chat', createdAt: now, updatedAt: now, messages: [] };
  chats.unshift(chat);
  save();
  return chat;
}

export function addMessage(chatId, msg) {
  const chat = getChat(chatId);
  if (!chat) return null;
  const m = { id: uid('m'), at: Date.now(), ...msg };
  chat.messages.push(m);
  if (chat.title === 'New chat' && m.role === 'user') chat.title = m.content.replace(/\s+/g, ' ').slice(0, 60);
  chat.updatedAt = Date.now();
  save();
  return m;
}

export function updateMessage(chatId, msgId, patch, { persist = true } = {}) {
  const chat = getChat(chatId);
  const m = chat && chat.messages.find((x) => x.id === msgId);
  if (!m) return null;
  Object.assign(m, patch);
  if (persist) { chat.updatedAt = Date.now(); save(); }
  return m;
}

export function removeMessage(chatId, msgId) {
  const chat = getChat(chatId);
  if (!chat) return;
  chat.messages = chat.messages.filter((m) => m.id !== msgId);
  save();
}

// Chats this app started have session ids beginning "pwis-web". Sessions from
// Telegram, cron or other surfaces can be read here but not continued: Hermes
// ties a session to the surface that made it.
export const isOwnSession = (sessionId) => String(sessionId || '').startsWith('pwis-web');

export const bySession = (sessionId) => chats.find((c) => c.sessionId === sessionId) || null;

/**
 * Merge Hermes' session list into the local one. New sessions become stub chats
 * (no messages yet; the transcript loads when opened). Local chats keep their
 * own transcript, and gain the server title if they still say "New chat".
 */
export function mergeRemote(sessions) {
  let changed = false;
  for (const s of sessions) {
    const local = bySession(s.id);
    if (local) {
      local.remote = true;
      local.source = s.source || local.source;
      if (local.title === 'New chat' && s.title) { local.title = s.title; changed = true; }
      if (s.updatedAt > local.updatedAt + 120000 && !local.messages.some((m) => m.status === 'queued' || m.status === 'sending')) {
        local.stale = true; // Hermes has newer turns (e.g. from another device): reload on open
        local.updatedAt = s.updatedAt;
        changed = true;
      }
      continue;
    }
    chats.push({
      id: uid('c'), sessionId: s.id, title: s.title || 'Untitled chat', source: s.source || '',
      createdAt: s.createdAt || s.updatedAt || Date.now(), updatedAt: s.updatedAt || s.createdAt || Date.now(),
      messages: [], remote: true, stub: true, count: s.count,
    });
    changed = true;
  }
  if (changed) save();
  return changed;
}

/** Replace a chat's transcript with the one Hermes holds. */
export function setTranscript(chatId, messages) {
  const chat = getChat(chatId);
  if (!chat) return null;
  const pending = chat.messages.filter((m) => m.status === 'queued' || m.status === 'error');
  chat.messages = [
    ...messages.map((m) => ({ id: uid('m'), at: m.at || chat.createdAt, role: m.role, content: m.content, status: m.role === 'user' ? 'sent' : 'done', synced: true })),
    ...pending,
  ];
  chat.stub = false;
  chat.stale = false;
  save();
  return chat;
}

export function renameChat(id, title) {
  const chat = getChat(id);
  if (!chat) return;
  chat.title = String(title).slice(0, 80);
  save();
}

export function deleteChat(id) {
  chats = chats.filter((c) => c.id !== id);
  save();
}
