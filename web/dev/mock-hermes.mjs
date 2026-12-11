// A stand-in for one profile's Hermes API server, for local work before the VMs
// are live. Speaks the same wire format the web app relies on:
//   GET  /health, /health/detailed, /v1/models
//   POST /v1/chat/completions (stream, X-Hermes-Session-Id, hermes.tool.progress,
//        approval.request), POST /v1/runs/{id}/approval
//   GET  /api/sessions, /api/sessions/{id}/messages, /api/jobs (history + Today)
//   POST /openai/v1/audio/transcriptions (stand-in for Groq Whisper)
//
//   node dev/mock-hermes.mjs --port 8642 --key dev-work-key --profile work
//
// Try messages containing "add" (asks for approval), "slow", or "fail".

import http from 'node:http';
import { randomUUID } from 'node:crypto';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const PORT = Number(args.port || 8642);
const KEY = args.key || 'dev-work-key';
const PROFILE = args.profile || 'work';
const GROQ_KEY = args['groq-key'] || 'dev-groq-key';

const sessions = new Map(); // session id -> turn count
const transcripts = new Map(); // session id -> { title, source, created, updated, messages[] }
const now = () => Date.now() / 1000;

function record(sessionId, role, content, source = 'api_server') {
  let t = transcripts.get(sessionId);
  if (!t) {
    t = { title: role === 'user' ? content.slice(0, 60) : 'Chat', source, created: now(), updated: now(), messages: [] };
    transcripts.set(sessionId, t);
  }
  t.messages.push({ id: `msg_${t.messages.length + 1}`, role, content, created_at: now() });
  t.updated = now();
}

// Seed history so the History list and Today panel have something to show.
(function seed() {
  const h = 3600;
  const seeds = PROFILE === 'work'
    ? [
        ['tg-7781203', 'telegram', 26 * h, 'Line 4 changeover notes', 'What happened in the Line 4 changeover?', 'It ran 40 minutes over plan; the servo on station 3 needed a parameter reload.'],
        ['pwis-web-seeded-0001', 'api_server', 2 * h, 'Draft FAT checklist for Line 6', 'Draft a FAT checklist for Line 6', '1. Safety circuits\n2. Recipe download\n3. Alarm list review'],
        ['cron-brief-0001', 'cron', 5 * h, 'Morning brief', 'Morning brief', '3 open tasks, 1 review booked at 16:00.'],
      ]
    : [
        ['tg-9917', 'telegram', 30 * h, 'Weekend plans', 'What is on this weekend?', 'Car service reminder on Saturday, groceries list has 4 items.'],
      ];
  for (const [id, source, ago, title, q, a] of seeds) {
    transcripts.set(id, {
      title, source, created: now() - ago, updated: now() - ago + 60,
      messages: [
        { id: 'msg_1', role: 'user', content: q, created_at: now() - ago },
        { id: 'msg_2', role: 'assistant', content: a, created_at: now() - ago + 30 },
      ],
    });
  }
})();

const JOBS = PROFILE === 'work'
  ? [
      { id: 'job_brief', name: 'Morning brief from the daily note', schedule: { display: 'every weekday at 08:30' }, offset: -5, last_status: 'ok' },
      { id: 'job_inbox', name: 'Sweep the Inbox folder into tasks', schedule: { display: 'every 2h' }, offset: 1.5, last_status: 'ok' },
      { id: 'job_review', name: 'Weekly project review', schedule: { display: 'Fridays at 17:00' }, offset: 4, last_status: '' },
    ]
  : [];
const idem = new Map(); // idempotency key -> answer text
const approvals = new Map(); // run id -> resolve(choice)

const SAMPLE = {
  work: {
    tools: [
      { tool: 'search_vault', label: 'search_vault "Line 4 changeover"' },
      { tool: 'read_file', label: 'read_file Daily/2026-12-09.md' },
    ],
    answer: (n) =>
      `Here's what I found in your notes (turn ${n} of this chat):\n\n` +
      '- **Line 4 changeover** ran 40 minutes over plan.\n' +
      '- Servo drive on station 3 needed a parameter reload.\n' +
      '- Recipe change for SKU B is tested but **not signed off**.\n\n' +
      'Open tasks:\n\n1. Sign-off with QA\n2. Update the HMI alarm text\n3. Book the follow-up review\n\n' +
      'Sources: `Daily/2026-12-09.md`, `Projects/Line4.md`',
    file: 'Daily/2026-12-10.md',
  },
  personal: {
    tools: [
      { tool: 'search_vault', label: 'search_vault "groceries"' },
      { tool: 'read_file', label: 'read_file Personal/Lists/Groceries.md' },
    ],
    answer: (n) =>
      `From your lists this week (turn ${n} of this chat):\n\n` +
      '- Still to buy: rice, coffee beans, dish soap, batteries\n' +
      '- Pharmacy pickup is ready since Tuesday\n' +
      '- Car service is due on **18 Dec**; no booking yet\n\n' +
      'Sources: `Personal/Lists/Groceries.md`, `Personal/Car.md`',
    file: 'Personal/Lists/Groceries.md',
  },
}[PROFILE] || null;

if (!SAMPLE) {
  console.error('--profile must be work or personal');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function authed(req) {
  return req.headers.authorization === `Bearer ${KEY}`;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

function frame(data, event) {
  return (event ? `event: ${event}\n` : '') + `data: ${JSON.stringify(data)}\n\n`;
}

function chunk(id, content, finish = null) {
  return frame({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'hermes-agent',
    choices: [{ index: 0, delta: content == null ? {} : { content }, finish_reason: finish }],
  });
}

async function streamText(res, id, text, delay) {
  for (const piece of text.match(/\S+\s*|\s+/g) || []) {
    if (res.destroyed) return false;
    res.write(chunk(id, piece));
    await sleep(delay);
  }
  return true;
}

async function chatCompletions(req, res) {
  const sessionId = String(req.headers['x-hermes-session-id'] || '');
  if (!sessionId) return send(res, 400, { error: { message: 'mock expects X-Hermes-Session-Id' } });
  const body = JSON.parse((await readBody(req)).toString() || '{}');
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const raw = (msgs.filter((m) => m.role === 'user').pop() || {}).content || '';
  // A photo turn arrives as parts: text + image_url (data URL).
  const user = Array.isArray(raw)
    ? raw.map((p) => (p.type === 'text' ? p.text : p.type === 'image_url' ? '[photo]' : '')).filter(Boolean).join(' ')
    : String(raw);
  const key = req.headers['idempotency-key'];

  const n = (sessions.get(sessionId) || 0) + 1;
  sessions.set(sessionId, n);
  if (!(key && idem.has(key))) record(sessionId, 'user', user);
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const delay = /slow/i.test(user) ? 120 : 25;

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'x-hermes-session-id': sessionId,
  });
  res.write(chunk(id, null));

  if (key && idem.has(key)) {
    await streamText(res, id, idem.get(key), 5);
    res.write(chunk(id, null, 'stop'));
    res.end('data: [DONE]\n\n');
    return;
  }

  // Tool progress, as Hermes sends it.
  for (const [i, t] of SAMPLE.tools.entries()) {
    const toolCallId = `call_${i}_${id.slice(-6)}`;
    res.write(frame({ ...t, emoji: '', toolCallId, status: 'running' }, 'hermes.tool.progress'));
    await sleep(350);
    res.write(frame({ tool: t.tool, toolCallId, status: 'completed' }, 'hermes.tool.progress'));
  }
  res.write(': keepalive\n\n');

  if (/fail/i.test(user)) {
    res.write(chunk(id, 'Starting… '));
    await sleep(200);
    res.destroy(); // simulate a dropped connection mid-stream
    return;
  }

  let text;
  if (/\badd\b|\bwrite\b/i.test(user)) {
    const item = user.replace(/.*?\b(add|write)\b/i, '').replace(/\bto my.*$/i, '').trim() || 'the item';
    const requestId = `req_${randomUUID().slice(0, 8)}`;
    res.write(
      frame(
        {
          command: `append to ${SAMPLE.file}: - [ ] ${item}`,
          description: `Write to ${SAMPLE.file}`,
          event: 'approval.request',
          run_id: id,
          timestamp: Date.now() / 1000,
          session_id: sessionId,
          request_id: requestId,
          choices: ['once', 'session', 'deny'],
        },
        'approval.request'
      )
    );
    const choice = await new Promise((resolve) => {
      approvals.set(id, resolve);
      const t = setTimeout(() => resolve('timeout'), 120000);
      res.on('close', () => { clearTimeout(t); resolve('closed'); });
    });
    approvals.delete(id);
    if (choice === 'closed') return;
    text = choice === 'deny' || choice === 'timeout'
      ? `OK, I left \`${SAMPLE.file}\` unchanged.`
      : `Done. Added **${item}** to \`${SAMPLE.file}\` and committed it to MyVault.`;
  } else {
    text = SAMPLE.answer(n) + (/slow/i.test(user) ? '\n\n(This one streamed slowly on purpose.)' : '');
  }

  if (key) idem.set(key, text);
  record(sessionId, 'assistant', text);
  if (!(await streamText(res, id, text, delay))) return;
  res.write(chunk(id, null, 'stop'));
  res.end('data: [DONE]\n\n');
}

// ---- mock of the host's vault data API (/webapi/*: tasks board, insights)
const isoDay = (n) => new Date(Date.now() + 5.5 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
let mockTasks = [
  { path: '01-Daily/' + isoDay(-2) + '.md', line: 9, text: 'Send FAT report for [[A1562]]', due: isoDay(-2), priority: 'high', bucket: 'overdue', project: '01-Daily', recurring: false },
  { path: '02-Projects/A1562.md', line: 14, text: 'Close punch item 4 with QA', due: isoDay(0), priority: 'highest', bucket: 'today', project: 'A1562', recurring: false },
  { path: '02-Projects/Line 4.md', line: 22, text: 'Update the HMI alarm text #hmi', due: isoDay(2), priority: '', bucket: 'week', project: 'Line 4', recurring: false },
  { path: '02-Projects/Line 4.md', line: 23, text: 'Weekly status to the customer 🔁 every week', due: isoDay(4), priority: 'medium', bucket: 'week', project: 'Line 4', recurring: true },
  { path: '03-Meetings/Kickoff.md', line: 30, text: 'Book the follow-up review', due: isoDay(12), priority: '', bucket: 'later', project: '03-Meetings', recurring: false },
  { path: '02-Projects/A1562.md', line: 18, text: 'Undated backlog thing', due: '', priority: '', bucket: 'undated', project: 'A1562', recurring: false },
];
let mockMood = null;
function mockMetrics() {
  const habits = Array.from({ length: 84 }, (_, i) => { const r = [null, 0, .33, .66, 1][(i * 7) % 5]; return { date: isoDay(i - 83), total: r == null ? 0 : 3, done: r == null ? 0 : Math.round(r * 3), ratio: r }; });
  const mood = Array.from({ length: 30 }, (_, i) => ({ date: isoDay(i - 29), score: i % 3 ? 2 + (i % 4) : null }));
  if (mockMood) mood[29].score = mockMood;
  const weeks = Array.from({ length: 12 }, (_, i) => ({ week: `2026-W${39 + i}`, closed: [3, 5, 2, 8, 6, 4, 9, 7, 5, 10, 6, 4][i] }));
  const projects = [{ project: 'A1562', days: 11, last: isoDay(0) }, { project: 'Line 4', days: 7, last: isoDay(-1) }, { project: 'Robot cell', days: 3, last: isoDay(-6) }];
  return {
    today: isoDay(0), tiles: { open: mockTasks.length, overdue: 1, dueToday: 1, undated: 1 }, weeks, habits, mood,
    cadence: Array.from({ length: 14 }, (_, i) => ({ date: isoDay(i - 13), entries: [2, 5, 3, 0, 0, 4, 6, 3, 2, 5, 1, 0, 4, 3][i] })),
    projects, moodToday: mockMood,
    week: { week: weeks[11].week, from: isoDay(-4), to: isoDay(2), closed: 6, lastWeekClosed: 10, logEntries: 17, habits: habits.slice(-7), mood: mood.slice(-7), projects },
  };
}
async function mockWebApi(req, res, url) {
  if (req.headers.authorization !== `Bearer ${KEY}`) return send(res, 401, { error: 'unauthorised' });
  const r = `${req.method} ${url.pathname}`;
  const body = req.method === 'POST' ? JSON.parse((await readBody(req)).toString() || '{}') : {};
  if (r === 'GET /webapi/tasks') return send(res, 200, { today: isoDay(0), total: mockTasks.length, tasks: mockTasks });
  if (r === 'POST /webapi/tasks/done') { mockTasks = mockTasks.filter((t) => !(t.path === body.path && t.line === body.line)); return send(res, 200, { ok: true }); }
  if (r === 'POST /webapi/tasks/snooze') { const t = mockTasks.find((x) => x.path === body.path && x.line === body.line); if (!t) return send(res, 409, { error: 'That task changed since the list was loaded. Refresh and try again.' }); t.due = isoDay(body.days); t.bucket = body.days === 1 ? 'week' : body.days === 3 ? 'week' : 'later'; return send(res, 200, { ok: true, due: t.due }); }
  if (r === 'GET /webapi/metrics') return send(res, 200, mockMetrics());
  if (r === 'POST /webapi/mood') { mockMood = body.score; return send(res, 200, { ok: true }); }
  if (r === 'GET /webapi/onthisday') return send(res, 200, { today: isoDay(0), years: [{ path: '01-Daily/2025-12-11.md', date: '2025-12-11', yearsAgo: 1, excerpt: 'First conveyor sketch with the customer; agreed on zone buffers.' }], resurfaced: { path: '05-Ideas/Buffer zones.md', excerpt: 'Accumulation buffers between stations to absorb robot cycle jitter.' } });
  if (r === 'GET /webapi/links') return send(res, 200, { today: isoDay(0), notes: [{ path: '02-Projects/A1562.md', candidates: [{ path: '05-Ideas/Buffer zones.md', why: 'close in meaning' }, { path: '04-People/Rohit G.md', why: 'mentioned, not linked' }] }] });
  if (r === 'POST /webapi/links') return send(res, 200, { ok: true });
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/webapi/')) return await mockWebApi(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
      return send(res, 200, { status: 'ok' });
    }
    if (url.pathname === '/openai/v1/audio/transcriptions' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${GROQ_KEY}`) return send(res, 401, { error: 'bad groq key' });
      const buf = await readBody(req);
      // Short clips (voice notes) add an item; longer ones (live voice) ask a question.
      return send(res, 200, {
        text: buf.length > 40000
          ? 'What happened in the Line 4 changeover?'
          : `Add batteries to my list (mock transcript of ${buf.length} bytes)`,
      });
    }
    if (!authed(req)) return send(res, 401, { error: { message: 'Invalid API key' } });

    if (req.method === 'GET' && url.pathname === '/health/detailed') {
      return send(res, 200, {
        status: 'ok',
        readiness: { checks: { config: { status: 'ok' }, state_db: { status: 'ok' }, model: { status: 'ok' }, disk: { status: 'ok' } } },
      });
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return send(res, 200, { object: 'list', data: [{ id: 'hermes-agent', object: 'model', owned_by: 'hermes' }] });
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await chatCompletions(req, res);
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const list = [...transcripts.entries()]
        .map(([id, t]) => ({ id, title: t.title, source: t.source, created_at: t.created, updated_at: t.updated, message_count: t.messages.length }))
        .sort((a, b) => b.updated_at - a.updated_at);
      return send(res, 200, { sessions: list.slice(0, Number(url.searchParams.get('limit') || 50)) });
    }
    const sm = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (req.method === 'GET' && sm) {
      const t = transcripts.get(decodeURIComponent(sm[1]));
      if (!t) return send(res, 404, { error: { message: 'session not found' } });
      return send(res, 200, { messages: [{ role: 'system', content: 'SOUL' }, ...t.messages] });
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      const h = 3600;
      return send(res, 200, {
        jobs: JOBS.map(({ offset, ...j }) => ({
          ...j, enabled: true,
          next_run_at: offset > 0 ? now() + offset * h : now() + (24 + offset) * h,
          last_run_at: offset < 0 ? now() + offset * h : null,
        })),
      });
    }
    const m = url.pathname.match(/^\/v1\/runs\/([^/]+)\/approval$/);
    if (req.method === 'POST' && m) {
      const resolve = approvals.get(decodeURIComponent(m[1]));
      if (!resolve) return send(res, 409, { error: { message: 'approval_not_active' } });
      const { choice } = JSON.parse((await readBody(req)).toString() || '{}');
      resolve(choice);
      return send(res, 200, { object: 'hermes.run.approval_response', run_id: m[1], choice, resolved: 1 });
    }
    send(res, 404, { error: { message: 'not found' } });
  } catch (err) {
    if (!res.headersSent) send(res, 500, { error: { message: String(err) } });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock hermes-${PROFILE} on http://127.0.0.1:${PORT} (key ${KEY})`);
});
