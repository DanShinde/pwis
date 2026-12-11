// vault_chunks access. Two implementations with one shape: Postgres + pgvector
// (Neon in production) and an in-memory one for tests.

/** Neon hands out URLs with channel_binding=require, which the client would send as a server setting. */
export function cleanDatabaseUrl(url) {
  const u = new URL(url);
  u.searchParams.delete('channel_binding');
  return u.toString();
}

const vecLiteral = (v) => `[${v.map((x) => Number(x).toFixed(7)).join(',')}]`;

export async function createPgStore(url, { postgres } = {}) {
  const pg = postgres || (await import('postgres')).default;
  // prepare: false — Neon's pooled endpoint is PgBouncer in transaction mode.
  const sql = pg(cleanDatabaseUrl(url), { max: 2, prepare: false, idle_timeout: 30, connect_timeout: 15, onnotice: () => {} });

  return {
    async check() {
      const [r] = await sql`select format_type(atttypid, atttypmod) as t from pg_attribute where attrelid = 'vault_chunks'::regclass and attname = 'embedding'`;
      return r?.t || '';
    },
    /** Map path -> [{ chunk_index, sha256 }] */
    async existing() {
      const rows = await sql`select path, chunk_index, sha256 from vault_chunks`;
      const m = new Map();
      for (const r of rows) {
        if (!m.has(r.path)) m.set(r.path, []);
        m.get(r.path)[r.chunk_index] = { sha256: r.sha256 };
      }
      return m;
    },
    async upsert(rows) {
      if (!rows.length) return;
      await sql.begin(async (t) => {
        for (const r of rows) {
          await t`insert into vault_chunks (path, chunk_index, content, sha256, provider, model, embedding, updated_at)
                  values (${r.path}, ${r.chunk_index}, ${r.content}, ${r.sha256}, ${r.provider}, ${r.model}, ${vecLiteral(r.embedding)}::vector, now())
                  on conflict (path, chunk_index) do update set content = excluded.content, sha256 = excluded.sha256,
                    provider = excluded.provider, model = excluded.model, embedding = excluded.embedding, updated_at = now()`;
        }
      });
    },
    /** Drops chunks at index >= keep for one path (keep = 0 drops the note). */
    async trim(path, keep) {
      await sql`delete from vault_chunks where path = ${path} and chunk_index >= ${keep}`;
    },
    async deletePaths(paths) {
      if (paths.length) await sql`delete from vault_chunks where path = any(${paths})`;
    },
    /** Nearest chunks by cosine distance, for this provider/model only. */
    async nearest(vec, { limit = 40, provider, model, prefix = '' }) {
      return sql.begin(async (t) => {
        await t`set local hnsw.ef_search = 100`;
        await t`set local hnsw.iterative_scan = relaxed_order`;
        return t`select path, chunk_index, content, (embedding <=> ${vecLiteral(vec)}::vector) as distance
                 from vault_chunks
                 where provider = ${provider} and model = ${model}
                   ${prefix ? t`and path like ${prefix.replace(/[\\%_]/g, '\\$&') + '/%'}` : t``}
                 order by embedding <=> ${vecLiteral(vec)}::vector
                 limit ${limit}`;
      });
    },
    async stats({ provider, model }) {
      const [r] = await sql`select count(*)::int as chunks, count(distinct path)::int as notes,
                              count(*) filter (where provider <> ${provider} or model <> ${model})::int as stale
                            from vault_chunks`;
      return r;
    },
    close: () => sql.end({ timeout: 5 }),
  };
}

export function createMemoryStore() {
  const rows = new Map(); // `${path}\u0000${i}` -> row
  const key = (p, i) => `${p}\u0000${i}`;
  return {
    rows,
    async check() { return 'vector(1024)'; },
    async existing() {
      const m = new Map();
      for (const r of rows.values()) {
        if (!m.has(r.path)) m.set(r.path, []);
        m.get(r.path)[r.chunk_index] = { sha256: r.sha256 };
      }
      return m;
    },
    async upsert(list) { for (const r of list) rows.set(key(r.path, r.chunk_index), { ...r }); },
    async trim(path, keep) { for (const [k, r] of rows) if (r.path === path && r.chunk_index >= keep) rows.delete(k); },
    async deletePaths(paths) { for (const [k, r] of rows) if (paths.includes(r.path)) rows.delete(k); },
    async nearest(vec, { limit = 40, provider, model, prefix = '' }) {
      const out = [];
      for (const r of rows.values()) {
        if (r.provider !== provider || r.model !== model) continue;
        if (prefix && !r.path.startsWith(prefix + '/')) continue;
        const dot = r.embedding.reduce((s, x, i) => s + x * vec[i], 0);
        out.push({ path: r.path, chunk_index: r.chunk_index, content: r.content, distance: 1 - dot });
      }
      return out.sort((a, b) => a.distance - b.distance).slice(0, limit);
    },
    async stats({ provider, model }) {
      const all = [...rows.values()];
      return { chunks: all.length, notes: new Set(all.map((r) => r.path)).size, stale: all.filter((r) => r.provider !== provider || r.model !== model).length };
    },
    async close() {},
  };
}
