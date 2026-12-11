// Turns Hermes' session and job JSON into the small, stable shapes the web app
// uses. Hermes' docs name the routes (/api/sessions, /api/sessions/{id}/messages,
// /api/jobs) but not every field, so these accept the common spellings and drop
// anything they don't recognise. Nothing here trusts the input: every value is
// cast, trimmed and length-capped before it reaches the browser.

const str = (v, max = 200) => (v == null ? '' : String(v)).slice(0, max);

// Seconds, milliseconds or an ISO string -> ms since epoch (or 0).
export function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  if (/^\d+(\.\d+)?$/.test(String(v))) return toMs(Number(v));
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

const listOf = (body, ...keys) => {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  for (const k of keys) if (Array.isArray(body[k])) return body[k];
  return [];
};

export function normaliseSessions(body) {
  return listOf(body, 'sessions', 'data', 'items')
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      id: str(s.id ?? s.session_id, 128),
      title: str(s.title ?? s.name ?? s.preview, 120).replace(/\s+/g, ' ').trim(),
      source: str(s.source ?? s.platform ?? s.surface, 40).toLowerCase(),
      createdAt: toMs(s.created_at ?? s.createdAt ?? s.started_at),
      updatedAt: toMs(s.updated_at ?? s.updatedAt ?? s.last_active ?? s.last_message_at ?? s.created_at),
      count: Number.isFinite(Number(s.message_count ?? s.messages)) ? Number(s.message_count ?? s.messages) : null,
    }))
    .filter((s) => /^[A-Za-z0-9._:-]{4,128}$/.test(s.id))
    .slice(0, 100);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && (p.type === 'text' || p.type === 'output_text' || p.type === 'input_text') ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

// Only the conversation itself: user and assistant turns with text. Tool calls,
// tool results and system prompts stay on the server.
export function normaliseMessages(body) {
  return listOf(body, 'messages', 'data', 'items')
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: str(textOf(m.content), 40000).trim(), at: toMs(m.created_at ?? m.timestamp ?? m.at) }))
    .filter((m) => m.content)
    .slice(-400);
}

export function normaliseJobs(body) {
  return listOf(body, 'jobs', 'data', 'items')
    .filter((j) => j && typeof j === 'object')
    .map((j) => {
      const sched = j.schedule && typeof j.schedule === 'object' ? j.schedule : null;
      return {
        id: str(j.id ?? j.job_id, 80),
        name: str(j.name ?? j.title ?? j.prompt, 120).replace(/\s+/g, ' ').trim() || 'Scheduled job',
        schedule: str(j.schedule_display ?? (sched ? sched.display ?? sched.expr ?? sched.value : j.schedule) ?? j.cron, 80),
        nextRun: toMs(j.next_run_at ?? j.next_run ?? j.nextRun),
        lastRun: toMs(j.last_run_at ?? j.last_run ?? j.lastRun),
        lastStatus: str(j.last_status ?? j.lastStatus, 20).toLowerCase(),
        enabled: !(j.enabled === false || j.paused === true || j.state === 'paused'),
      };
    })
    .slice(0, 50);
}
