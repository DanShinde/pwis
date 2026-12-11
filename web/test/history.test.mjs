import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../lib/app.js';
import { normaliseJobs, normaliseMessages, normaliseSessions, toMs } from '../lib/hermes-data.js';

const env = { PWIS_PROFILE: 'work', HERMES_URL: 'https://hermes-work.example.com', HERMES_API_KEY: 'k-work' };
const staticOk = async () => new Response('shell');
const call = (path, { e = env, fetchImpl } = {}) =>
  handleRequest(new Request('https://work.example.com' + path), e, staticOk, { devUser: true, fetchImpl });

test('toMs accepts seconds, ms and ISO', () => {
  assert.equal(toMs(1700000000), 1700000000000);
  assert.equal(toMs(1700000000123), 1700000000123);
  assert.equal(toMs('2026-12-11T00:00:00Z'), Date.parse('2026-12-11T00:00:00Z'));
  assert.equal(toMs('nonsense'), 0);
  assert.equal(toMs(null), 0);
});

test('sessions: common shapes, bad ids dropped', () => {
  const out = normaliseSessions({ sessions: [
    { id: 'pwis-web-abc123', title: '  Hello\nthere ', source: 'api_server', created_at: 1, updated_at: 2, message_count: 4 },
    { session_id: 'tg-1234', name: 'From TG', platform: 'Telegram' },
    { id: '../../etc', title: 'x' },
    null,
  ] });
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { id: 'pwis-web-abc123', title: 'Hello there', source: 'api_server', createdAt: 1000, updatedAt: 2000, count: 4 });
  assert.equal(out[1].source, 'telegram');
  assert.deepEqual(normaliseSessions([{ id: 'abcd1234' }]).map((s) => s.id), ['abcd1234']);
});

test('messages: only user/assistant text, parts flattened', () => {
  const out = normaliseMessages({ messages: [
    { role: 'system', content: 'SOUL secret' },
    { role: 'user', content: 'hi', created_at: 5 },
    { role: 'tool', content: 'raw tool output' },
    { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'image_url' }] },
    { role: 'assistant', content: '' },
  ] });
  assert.deepEqual(out, [{ role: 'user', content: 'hi', at: 5000 }, { role: 'assistant', content: 'hello', at: 0 }]);
});

test('jobs: schedule display and paused state', () => {
  const [a, b] = normaliseJobs({ jobs: [
    { id: 'j1', name: 'Brief', schedule: { display: 'every day at 9' }, next_run_at: 10, enabled: true },
    { id: 'j2', prompt: 'Sweep', schedule: '0 */2 * * *', state: 'paused' },
  ] });
  assert.equal(a.schedule, 'every day at 9');
  assert.equal(a.nextRun, 10000);
  assert.equal(b.name, 'Sweep');
  assert.equal(b.schedule, '0 */2 * * *');
  assert.equal(b.enabled, false);
});

test('history proxies to this profile\'s Hermes with its key, GET only', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization, method: init.method });
    if (url.includes('/messages')) return new Response(JSON.stringify({ messages: [{ role: 'user', content: 'q' }] }));
    return new Response(JSON.stringify({ sessions: [{ id: 'pwis-web-1234', title: 't' }] }));
  };
  const list = await (await call('/api/history', { fetchImpl })).json();
  assert.equal(list.sessions[0].id, 'pwis-web-1234');
  const msgs = await (await call('/api/history/pwis-web-1234', { fetchImpl })).json();
  assert.deepEqual(msgs.messages, [{ role: 'user', content: 'q', at: 0 }]);
  assert.equal(seen[0].url, 'https://hermes-work.example.com/api/sessions?limit=60');
  assert.equal(seen[1].url, 'https://hermes-work.example.com/api/sessions/pwis-web-1234/messages');
  assert.ok(seen.every((s) => s.auth === 'Bearer k-work' && !s.method));
  assert.equal((await call('/api/history/bad%2Fid', { fetchImpl })).status, 400);
});

test('history reports Hermes failures without leaking details', async () => {
  assert.equal((await call('/api/history', { fetchImpl: async () => new Response('nope', { status: 404 }) })).status, 404);
  assert.equal((await call('/api/history', { fetchImpl: async () => new Response('boom', { status: 500 }) })).status, 502);
  assert.equal((await call('/api/history', { fetchImpl: async () => { throw new TypeError('x'); } })).status, 502);
  assert.equal((await call('/api/history', { e: { PWIS_PROFILE: 'work' } })).status, 503);
});

test('today: work only; jobs and sessions fail independently', async () => {
  const fetchImpl = async (url) => url.includes('/api/jobs')
    ? new Response('no', { status: 404 })
    : new Response(JSON.stringify({ sessions: [{ id: 'pwis-web-1234', title: 't', updated_at: 1 }] }));
  const t = await (await call('/api/today', { fetchImpl })).json();
  assert.equal(t.jobs, null);
  assert.equal(t.jobsError, 'Hermes has no jobs API');
  assert.equal(t.sessions.length, 1);
  assert.equal((await call('/api/today', { e: { ...env, PWIS_PROFILE: 'personal' }, fetchImpl })).status, 404);
});
