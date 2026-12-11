// Embedding providers. Both are free with no payment card:
//  - nvidia: build.nvidia.com, the same NVIDIA_API_KEY the chat model uses.
//  - cloudflare: Workers AI free allocation (account id + API token).
// Every vector is DIMS long and L2-normalised.

import { DIMS } from './config.js';

export class EmbedError extends Error {
  constructor(message, { status = 0, retryAfter = 0 } = {}) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalise(v) {
  const x = v.slice(0, DIMS);
  const n = Math.hypot(...x) || 1;
  return x.map((a) => a / n);
}

export function createEmbedder(cfg, { fetchImpl = fetch, minGapMs = 1600 } = {}) {
  let last = 0;

  async function once(texts, kind) {
    // NVIDIA's free tier is ~40 requests/minute: keep a gap between calls.
    const wait = last + minGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    let url; let body;
    if (cfg.provider === 'nvidia') {
      url = 'https://integrate.api.nvidia.com/v1/embeddings';
      body = { model: cfg.model, input: texts, input_type: kind === 'query' ? 'query' : 'passage', dimensions: DIMS, encoding_format: 'float', truncate: 'END' };
    } else {
      url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.cloudflareAccount)}/ai/run/${cfg.model}`;
      body = { text: texts };
    }
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.embedKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw new EmbedError(`embedding request failed: ${e.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || data?.detail || data?.errors?.[0]?.message || data?.message || '';
      throw new EmbedError(`${cfg.provider} embeddings HTTP ${res.status}${msg ? `: ${String(msg).slice(0, 200)}` : ''}`,
        { status: res.status, retryAfter: Number(res.headers.get('retry-after')) || 0 });
    }
    const vecs = cfg.provider === 'nvidia'
      ? (data.data || []).sort((a, b) => a.index - b.index).map((d) => d.embedding)
      : data?.result?.data;
    if (!Array.isArray(vecs) || vecs.length !== texts.length || vecs.some((v) => !Array.isArray(v) || v.length < DIMS)) {
      throw new EmbedError(`${cfg.provider} returned an unexpected embedding shape`);
    }
    return vecs.map(normalise);
  }

  /** Embeds texts; retries rate limits and 5xx with backoff (up to ~3 minutes). */
  async function embed(texts, kind = 'passage', { retries = 5 } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(texts, kind);
      } catch (e) {
        const retryable = e.status === 429 || e.status >= 500 || e.status === 0;
        if (!retryable || attempt >= retries) throw e;
        await sleep(Math.max(e.retryAfter * 1000, 2000 * 2 ** attempt));
      }
    }
  }

  return { embed, provider: cfg.provider, model: cfg.model };
}
