// One outbound link to one PWIS host (work OR personal). Heartbeats, long-polls
// for file jobs, runs them through the guard, posts results and voice
// transcripts. Only ever dials out over HTTPS with this link's device token.

export const VERSION = '0.1.0';

export class SendError extends Error {
  constructor(message, retry = true) { super(message); this.retry = retry; }
}

export function createLink({ profile, url, token, guard, whisper, fetchImpl = fetch, log = () => {}, host = '' }) {
  const base = url.replace(/\/+$/, '');
  let stopped = false;

  async function api(method, p, body, timeoutMs = 20000) {
    let res;
    try {
      res = await fetchImpl(`${base}${p}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': `pwis-agent/${VERSION}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new SendError(`${profile}: cannot reach ${base} (${e.cause?.code || e.name || e.message})`);
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new SendError(`${profile}: token refused (removed on the approvals page, or wrong profile)`);
    if (!res.ok) throw new SendError(`${profile}: HTTP ${res.status} ${data.error || ''}`.trim(), res.status >= 500);
    return data;
  }

  async function heartbeat() {
    return api('POST', '/device/heartbeat', {
      version: VERSION, host, whisper: whisper ? await whisper.status() : null,
      read: guard.readRoots, write: guard.writeRoots,
    });
  }

  async function runJob(job) {
    try {
      let result;
      if (job.op === 'list') result = await guard.list(job.path);
      else if (job.op === 'read') result = await guard.readText(job.path, job.max_chars);
      else result = await guard.write(job);
      log(`${profile}: ${job.op} ${job.path}${job.to ? ` -> ${job.to}` : ''} ok`);
      return { ok: true, result };
    } catch (e) {
      log(`${profile}: ${job.op} ${job.path} refused: ${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  /** One long-poll round: fetch jobs, run them, report. Returns how many ran. */
  async function pollOnce(waitSeconds = 25) {
    const { jobs = [] } = await api('GET', `/device/jobs?wait=${waitSeconds}`, undefined, (waitSeconds + 10) * 1000);
    for (const job of jobs) {
      const r = await runJob(job);
      await api('POST', `/device/jobs/${encodeURIComponent(job.id)}`, r).catch((e) => log(e.message));
    }
    return jobs.length;
  }

  async function postTranscript(text, meta) {
    return api('POST', '/device/transcripts', { text, ...meta }, 30000);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function loop() {
    let backoff = 5000;
    let lastBeat = 0;
    while (!stopped) {
      try {
        if (Date.now() - lastBeat > 60000) {
          await heartbeat();
          if (!lastBeat) log(`${profile}: connected to ${base}`);
          lastBeat = Date.now();
        }
        await pollOnce(25);
        backoff = 5000;
      } catch (e) {
        log(e.message);
        lastBeat = 0;
        await sleep(backoff);
        backoff = Math.min(backoff * 2, e.message.includes('token refused') ? 600000 : 120000);
      }
    }
  }

  return { heartbeat, pollOnce, postTranscript, runJob, loop, stop: () => { stopped = true; } };
}
