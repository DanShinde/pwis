// Chat view: message list, composer, streaming, approvals and the offline outbox.

import * as store from './store.js';
import { streamChat, approve, getHistory, getHistoryMessages, ApiError } from './api.js';
import { renderMarkdown, escapeHtml } from './markdown.js';

const $ = (id) => document.getElementById(id);
const els = {};
let me = null;
let current = null; // chat id, or null for a fresh, unsaved chat
let active = null; // { chatId, controller }
let flushing = false;
let filter = '';
let liveListener = null; // live voice mode: gets each stream event of turns it started
let syncing = null;
const loading = new Set(); // chat ids whose transcript is being fetched
const SOURCE = { telegram: 'Telegram', cron: 'Scheduled', cli: 'Terminal', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp' };
const SUGGEST = {
  work: ['What did I note yesterday?', 'List my open tasks this week', 'Summarise the latest project notes'],
  personal: ['What do I still need to buy?', 'What is coming up this week?', 'Add a reminder to my list'],
};

const CHOICE_LABEL = { once: 'Allow once', session: 'Allow for this chat', deny: 'Deny' };

export function initChat(profileInfo) {
  me = profileInfo;
  for (const id of ['messages', 'composer', 'composer-input', 'send', 'chat-list', 'new-chat', 'offline', 'i-latency', 'chat-search', 'sync', 'readonly', 'sync-state', 'photo-btn', 'photo-input', 'photo-chip']) els[id] = $(id);
  els.input = els['composer-input'];
  els.input.placeholder = `Message ${me.name.replace('PWIS ', '')} Hermes…`;

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    if (active) return stop();
    send(els.input.value);
  });
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      els.composer.requestSubmit();
    }
  });
  els.input.addEventListener('input', autosize);
  els['photo-btn'].addEventListener('click', () => els['photo-input'].click());
  els['photo-input'].addEventListener('change', async () => {
    const file = els['photo-input'].files && els['photo-input'].files[0];
    els['photo-input'].value = '';
    if (!file) return;
    try {
      pendingPhoto = await shrinkPhoto(file);
      els['photo-chip'].querySelector('img').src = pendingPhoto.thumb;
      els['photo-chip'].hidden = false;
      els.input.focus();
    } catch {
      pendingPhoto = null;
      els['photo-chip'].hidden = true;
      flash('That file could not be read as a photo');
    }
  });
  els['photo-chip'].querySelector('.photo-x').addEventListener('click', clearPhoto);
  els['new-chat'].addEventListener('click', () => { location.hash = '#/chat/new'; });
  els['chat-search'].addEventListener('input', () => { filter = els['chat-search'].value.trim().toLowerCase(); renderList(); });
  els.sync.addEventListener('click', () => syncHistory());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncHistory({ quiet: true }); });

  store.onChange(renderList);
  window.addEventListener('online', () => { setOffline(false); flushOutbox(); });
  window.addEventListener('offline', () => setOffline(true));
  setOffline(!navigator.onLine);
  renderList();
  flushOutbox();
  syncHistory({ quiet: true });
}

export function openChat(id) {
  if (id === 'new') current = null;
  else if (id && store.getChat(id)) current = id;
  else current = (store.allChats()[0] || {}).id || null;
  renderList();
  renderMessages();
  const chat = current && store.getChat(current);
  if (chat && (chat.stub || chat.stale)) loadTranscript(chat.id);
  if (matchMedia('(pointer: fine)').matches && !(chat && !store.isOwnSession(chat.sessionId))) els.input.focus();
}

export const currentChat = () => current;

/** Pull this profile's session list from Hermes and merge it into the local list. */
export function syncHistory({ quiet = false } = {}) {
  if (!navigator.onLine || syncing) return syncing;
  els.sync.classList.add('spin');
  els['sync-state'].textContent = 'Syncing…';
  syncing = getHistory()
    .then(({ sessions }) => {
      store.mergeRemote(sessions);
      els['sync-state'].textContent = `Synced ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      const chat = current && store.getChat(current);
      if (chat && chat.stale) loadTranscript(chat.id);
    })
    .catch((err) => {
      els['sync-state'].textContent = err.status === 404 ? 'History sync not available' : 'Sync failed';
      if (!quiet) els['sync-state'].title = err.message || '';
    })
    .finally(() => { els.sync.classList.remove('spin'); syncing = null; });
  return syncing;
}

async function loadTranscript(chatId) {
  const chat = store.getChat(chatId);
  if (!chat || loading.has(chatId) || !navigator.onLine) return;
  loading.add(chatId);
  if (chatId === current) renderMessages();
  try {
    const { messages } = await getHistoryMessages(chat.sessionId);
    store.setTranscript(chatId, messages);
  } catch {
    // Keep whatever is local; the list still shows the chat.
  } finally {
    loading.delete(chatId);
    if (chatId === current) renderMessages();
  }
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, window.innerHeight * 0.4)}px`;
}

function setOffline(off) {
  els.offline.hidden = !off;
}

/**
 * Live voice mode: send a spoken message in the open chat (or a new one) and
 * hand every stream event of that turn to onEvent, ending with {type:'end'}.
 * Returns false when it can't be sent right now (offline or busy).
 */
export function sendLive(text, onEvent) {
  if (!navigator.onLine || active || flushing) return false;
  if (store.allChats().some((c) => c.messages.some((m) => m.status === 'queued'))) return false;
  liveListener = onEvent;
  pendingLive = true;
  const id = send(text);
  pendingLive = false;
  if (id && location.hash !== `#/chat/${id}`) history.replaceState(null, '', `#/chat/${id}`);
  return Boolean(id);
}
let pendingLive = false;

export function stopTurn() { stop(); }

/** Start a new chat with this message (used by Today), then show it. */
export function startChat(text, title) {
  current = null;
  const id = send(text);
  if (id && title) store.renameChat(id, `${title} · ${new Date().toLocaleDateString([], { day: 'numeric', month: 'short' })}`);
  if (id) location.hash = `#/chat/${id}`;
}

export function insertText(text) {
  const v = els.input.value;
  els.input.value = v ? `${v.replace(/\s+$/, '')} ${text}` : text;
  autosize();
  els.input.focus();
}

// ------------------------------------------------------------------ list

function when(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const diff = (now - d) / 86400000;
  if (diff < 7) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function dayGroup(ts) {
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.floor((today - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'This week';
  if (diff < 31) return 'This month';
  return 'Older';
}

function renderList() {
  const list = els['chat-list'];
  const all = store.allChats();
  const chats = filter
    ? all.filter((c) => c.title.toLowerCase().includes(filter) || c.messages.some((m) => m.content && m.content.toLowerCase().includes(filter)))
    : all;
  list.replaceChildren();
  if (!chats.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = filter ? 'No chats match.' : 'No chats yet.';
    list.append(li);
    return;
  }
  let group = '';
  for (const c of chats) {
    const g = dayGroup(c.updatedAt);
    if (g !== group) {
      group = g;
      const h = document.createElement('li');
      h.className = 'group';
      h.textContent = g;
      list.append(h);
    }
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = `#/chat/${c.id}`;
    if (c.id === current) a.setAttribute('aria-current', 'true');
    const queued = c.messages.some((m) => m.status === 'queued');
    const src = !store.isOwnSession(c.sessionId) ? SOURCE[c.source] || (c.source ? c.source[0].toUpperCase() + c.source.slice(1) : 'Other') : '';
    a.innerHTML = `<span class="t">${escapeHtml(c.title)}</span><span class="w">${src ? `<b class="src">${escapeHtml(src)}</b>` : ''}${queued ? '<b class="q">Waiting to send</b>' : ''}${when(c.updatedAt)}</span>`;
    li.append(a);
    list.append(li);
  }
}

// ------------------------------------------------------------------ messages

function nearBottom() {
  const m = els.messages;
  return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}

function scrollDown(force) {
  if (force || nearBottom()) els.messages.scrollTop = els.messages.scrollHeight;
}

function welcome() {
  const div = document.createElement('div');
  div.className = 'welcome';
  div.innerHTML = `<h1>${escapeHtml(me.name)}</h1><p class="muted">Ask about your ${me.profile === 'work' ? 'work notes, tasks and projects' : 'lists, plans and personal notes'}. Hermes reads the ${me.profile} side of MyVault only.</p><div class="chips"></div>`;
  for (const s of SUGGEST[me.profile] || []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = s;
    b.addEventListener('click', () => send(s));
    div.querySelector('.chips').append(b);
  }
  return div;
}

function renderMessages() {
  const chat = current && store.getChat(current);
  els.messages.replaceChildren();
  const foreign = chat && !store.isOwnSession(chat.sessionId);
  els.readonly.hidden = !foreign;
  if (foreign) {
    els.readonly.querySelector('span').textContent = `Started in ${SOURCE[chat.source] || chat.source || 'another app'}. You can read it here; sending starts a new chat.`;
  }
  if (chat && !chat.messages.length && (chat.stub || loading.has(chat.id))) {
    const sk = document.createElement('div');
    sk.className = 'skeleton';
    sk.setAttribute('aria-label', 'Loading chat');
    sk.innerHTML = navigator.onLine ? '<i></i><i></i><i></i>' : '<p class="muted">This chat lives on Hermes. Open it again when you are online.</p>';
    els.messages.append(sk);
    return;
  }
  if (!chat || !chat.messages.length) {
    els.messages.append(welcome());
    return;
  }
  for (const m of chat.messages) els.messages.append(renderMessage(chat.id, m));
  scrollDown(true);
}

function rerender(chatId, msg) {
  if (chatId !== current) return;
  const old = els.messages.querySelector(`[data-id="${msg.id}"]`);
  const stick = nearBottom();
  const el = renderMessage(chatId, msg);
  if (old) old.replaceWith(el);
  else {
    els.messages.querySelector('.welcome')?.remove();
    els.messages.append(el);
  }
  if (stick) scrollDown(true);
}

function renderMessage(chatId, m) {
  const row = document.createElement('div');
  row.dataset.id = m.id;
  if (m.role === 'user') {
    row.className = `row me${m.status === 'queued' ? ' queued' : ''}`;
    const col = document.createElement('div');
    col.style.maxWidth = '80%';
    const b = document.createElement('div');
    b.className = 'bubble';
    b.style.maxWidth = '100%';
    if (m.thumb) {
      const img = document.createElement('img');
      img.className = 'shot';
      img.alt = 'Photo';
      img.src = m.thumb;
      b.append(img);
    }
    b.append(document.createTextNode(m.content));
    col.append(b);
    if (m.status === 'queued' || m.status === 'error') {
      const st = document.createElement('div');
      st.className = `state${m.status === 'error' ? ' err' : ''}`;
      st.textContent = m.status === 'queued' ? 'Queued, sends when online' : m.error || 'Not sent';
      if (m.status === 'error') {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => retryMessage(chatId, m.id));
        st.append(retry);
      }
      col.append(st);
    }
    row.append(col);
    return row;
  }

  row.className = 'row';
  row.innerHTML = `<span class="bot-av" aria-hidden="true">${me.profile === 'work' ? 'W' : 'P'}</span>`;
  const bot = document.createElement('div');
  bot.className = 'bot';
  if (m.tools && m.tools.length) {
    const tools = document.createElement('div');
    tools.className = 'tools';
    for (const t of m.tools) {
      const chip = document.createElement('span');
      chip.className = `tool${t.done ? ' done' : ''}`;
      chip.innerHTML = `<i aria-hidden="true"></i><span>${escapeHtml(t.label || t.tool)}</span>`;
      chip.title = t.label || t.tool;
      tools.append(chip);
    }
    bot.append(tools);
  }
  if (m.content || m.status === 'streaming' || m.status === 'error') {
    const b = document.createElement('div');
    b.className = `bubble md${m.status === 'error' ? ' err' : ''}`;
    if (m.status === 'error' && !m.content) b.textContent = m.error || 'Something went wrong.';
    else b.innerHTML = renderMarkdown(m.content) || '';
    if (m.status === 'streaming') {
      const caret = document.createElement('span');
      caret.className = 'caret';
      caret.setAttribute('aria-hidden', 'true');
      (b.lastElementChild || b).append(caret);
    }
    if (m.status === 'stopped') {
      const p = document.createElement('p');
      p.className = 'muted small';
      p.textContent = 'Stopped.';
      b.append(p);
    }
    if (m.status === 'error' && m.content) {
      const p = document.createElement('p');
      p.className = 'small';
      p.textContent = m.error || 'The reply was cut off.';
      b.append(p);
    }
    bot.append(b);
  }
  if (m.approval) bot.append(renderApproval(chatId, m));
  row.append(bot);
  return row;
}

function renderApproval(chatId, m) {
  const a = m.approval;
  const card = document.createElement('div');
  card.className = 'approve';
  card.innerHTML = `<div class="what">${escapeHtml(a.description || 'Hermes asks for permission')}</div>${a.command ? `<pre>${escapeHtml(a.command)}</pre>` : ''}`;
  if (a.answer) {
    const d = document.createElement('div');
    d.className = 'done';
    d.textContent = a.answer === 'deny' ? 'You denied this.' : a.answer === 'expired' ? 'This request ended.' : `You chose: ${CHOICE_LABEL[a.answer] || a.answer}.`;
    card.append(d);
    return card;
  }
  const acts = document.createElement('div');
  acts.className = 'acts';
  const choices = (a.choices || ['once', 'deny']).filter((c) => CHOICE_LABEL[c]);
  for (const c of choices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = CHOICE_LABEL[c];
    if (c === 'once') b.className = 'yes';
    b.addEventListener('click', async () => {
      acts.querySelectorAll('button').forEach((x) => { x.disabled = true; });
      let answer = c;
      try {
        await approve(a.runId, c, a.requestId);
      } catch (err) {
        answer = err instanceof ApiError && err.status === 409 ? 'expired' : null;
        if (!answer) {
          acts.querySelectorAll('button').forEach((x) => { x.disabled = false; });
          return;
        }
      }
      const msg = store.updateMessage(chatId, m.id, { approval: { ...a, answer } });
      if (msg) rerender(chatId, msg);
    });
    acts.append(b);
  }
  card.append(acts);
  return card;
}

// ------------------------------------------------------------------ sending

function setBusy(busy) {
  els.send.classList.toggle('stop', busy);
  els.send.setAttribute('aria-label', busy ? 'Stop generating' : 'Send');
}

function stop() {
  if (active) active.controller.abort();
}

// A photo picked for the next message: full image (<= 1600 px JPEG) kept in memory
// only, plus a small thumbnail that is saved with the chat.
let pendingPhoto = null;
const photoData = new Map(); // message id -> full data URL, until the turn has been sent

function clearPhoto() {
  pendingPhoto = null;
  els['photo-chip'].hidden = true;
}

function flash(text) {
  const el = els.offline;
  const span = el && el.querySelector('span');
  if (!span) return;
  const was = span.textContent;
  span.textContent = text;
  el.hidden = false;
  setTimeout(() => { span.textContent = was; el.hidden = navigator.onLine; }, 3500);
}

async function shrinkPhoto(file) {
  if (!/^image\//.test(file.type || '')) throw new Error('not an image');
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const draw = (max, quality) => {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k));
    c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', quality);
  };
  const out = { full: draw(1600, 0.85), thumb: draw(240, 0.7) };
  if (bmp.close) bmp.close();
  return out;
}

function send(text) {
  let message = String(text || '').trim();
  const photo = pendingPhoto;
  if (!message && !photo) return;
  if (photo && !navigator.onLine) {
    flash('Photos need a connection; it stays attached until you are back online');
    return;
  }
  if (!message && photo) message = 'Log this photo.';
  let chat = current && store.getChat(current);
  if (chat && !store.isOwnSession(chat.sessionId)) chat = null;
  if (!chat) {
    chat = store.newChat();
    current = chat.id;
    history.replaceState(null, '', `#/chat/${chat.id}`);
    renderList();
  }
  els.input.value = '';
  autosize();
  const busy = Boolean(active) || flushing || store.allChats().some((c) => c.messages.some((m) => m.status === 'queued'));
  const userMsg = store.addMessage(chat.id, {
    role: 'user', content: message, idem: store.uid('idem'), ...(pendingLive ? { live: true } : {}),
    ...(photo ? { thumb: photo.thumb } : {}),
    status: navigator.onLine && !busy ? 'sending' : 'queued',
  });
  if (photo) {
    photoData.set(userMsg.id, photo.full);
    clearPhoto();
  }
  rerender(chat.id, userMsg);
  if (userMsg.status === 'sending') runTurn(chat.id, userMsg.id);
  return chat.id;
}

function retryMessage(chatId, msgId) {
  const m = store.updateMessage(chatId, msgId, { status: 'queued', error: '' });
  if (m) rerender(chatId, m);
  flushOutbox();
}

async function flushOutbox() {
  if (flushing || active || !navigator.onLine) return;
  flushing = true;
  try {
    for (;;) {
      if (!navigator.onLine) break;
      const next = store.allChats()
        .flatMap((c) => c.messages.filter((m) => m.status === 'queued').map((m) => ({ chatId: c.id, m })))
        .sort((a, b) => a.m.at - b.m.at)[0];
      if (!next) break;
      const ok = await runTurn(next.chatId, next.m.id);
      if (!ok) break;
    }
  } finally {
    flushing = false;
  }
}

async function runTurn(chatId, userMsgId) {
  const chat = store.getChat(chatId);
  const user = chat && chat.messages.find((m) => m.id === userMsgId);
  if (!user) return false;
  const u = store.updateMessage(chatId, userMsgId, { status: 'sending', error: '' });
  rerender(chatId, u);

  const bot = store.addMessage(chatId, { role: 'assistant', content: '', tools: [], status: 'streaming' });
  rerender(chatId, bot);
  const controller = new AbortController();
  active = { chatId, controller };
  setBusy(true);
  const t0 = performance.now();
  let frame = 0;
  const paint = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; rerender(chatId, bot); });
  };

  let ok = true;
  try {
    const listen = user.live ? liveListener : null;
    if (listen) listen({ type: 'start', chatId, stop: () => controller.abort() });
    const image = photoData.get(user.id);
    if (user.thumb && !image) throw new ApiError(400, 'The photo was not kept after a reload; attach it again');
    await streamChat({ sessionId: chat.sessionId, message: user.content, idempotencyKey: user.idem, image, signal: controller.signal }, (ev) => {
      if (listen) listen(ev);
      if (ev.type === 'delta') {
        bot.content += ev.text;
      } else if (ev.type === 'tool') {
        const t = ev.tool || {};
        const id = t.toolCallId || `${t.tool}-${bot.tools.length}`;
        const found = bot.tools.find((x) => x.id === id);
        if (found) { if (t.status === 'completed') found.done = true; }
        else bot.tools.push({ id, tool: String(t.tool || 'tool'), label: String(t.label || t.tool || 'tool'), done: t.status === 'completed' });
      } else if (ev.type === 'approval') {
        const r = ev.req || {};
        bot.approval = {
          runId: String(r.run_id || ''), requestId: r.request_id ? String(r.request_id) : undefined,
          description: String(r.description || ''), command: String(r.command || ''),
          choices: Array.isArray(r.choices) ? r.choices : ['once', 'deny'],
        };
        store.updateMessage(chatId, bot.id, {}, { persist: true });
      }
      paint();
    });
    for (const t of bot.tools) t.done = true;
    store.updateMessage(chatId, bot.id, { status: 'done', tools: bot.tools });
    store.updateMessage(chatId, userMsgId, { status: 'sent' });
    photoData.delete(userMsgId);
    els['i-latency'].textContent = `${((performance.now() - t0) / 1000).toFixed(1)} s`;
  } catch (err) {
    if (controller.signal.aborted) {
      store.updateMessage(chatId, bot.id, { status: 'stopped' });
      store.updateMessage(chatId, userMsgId, { status: 'sent' });
    } else if (!navigator.onLine || (err instanceof TypeError && !bot.content)) {
      // Network dropped before any reply: put it back in the outbox (same idempotency key).
      deleteMessage(chatId, bot.id);
      const q = store.updateMessage(chatId, userMsgId, { status: navigator.onLine ? 'error' : 'queued', error: navigator.onLine ? 'Could not reach Hermes' : '' });
      rerender(chatId, q);
      ok = false;
    } else {
      const msg = err instanceof ApiError ? err.message : 'Could not reach Hermes';
      store.updateMessage(chatId, bot.id, { status: 'error', error: msg });
      if (!bot.content) {
        deleteMessage(chatId, bot.id);
        const e = store.updateMessage(chatId, userMsgId, { status: 'error', error: msg });
        rerender(chatId, e);
      } else {
        store.updateMessage(chatId, userMsgId, { status: 'sent' });
      }
      ok = false;
    }
  } finally {
    if (frame) cancelAnimationFrame(frame);
    active = null;
    setBusy(false);
    const chatNow = store.getChat(chatId);
    const b = chatNow && chatNow.messages.find((m) => m.id === bot.id);
    if (b) rerender(chatId, b);
    rerender(chatId, chatNow.messages.find((m) => m.id === userMsgId));
  }
  if (user.live && liveListener) {
    const b = store.getChat(chatId)?.messages.find((m) => m.id === bot.id);
    liveListener({ type: 'end', ok, text: b ? b.content : '', approval: Boolean(b && b.approval && !b.approval.answer), error: b && b.status === 'error' ? b.error : '' });
  }
  setTimeout(flushOutbox, 0);
  return ok;
}

function deleteMessage(chatId, msgId) {
  store.removeMessage(chatId, msgId);
  els.messages.querySelector(`[data-id="${msgId}"]`)?.remove();
}
