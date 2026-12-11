# Vault search by meaning

Each host runs a small `search` service (`search/`) for its own profile. It keeps an index of that side of MyVault in the profile's Neon database and answers searches that combine **meaning** and **keywords**. A vague question such as "what did we decide about the late gearbox" finds the meeting note even when it never says "decide", and an exact code such as "A1562" still lands first.

```
MyVault checkout (this side only) ──every 15 min──> search:8660 ──embeddings──> NVIDIA build.nvidia.com
                                                         │  └──────── vault_chunks (Neon, pgvector) ───┘
Hermes ── MCP tool search_vault ─────────────────────────┤
Claude connector ── search_notes ────────────────────────┘   (internal only: no published port, bearer key)
```

## What is indexed

Exactly what the connector may read, through the same guard (`mcp/lib/vault.js`):

- **Work host:** the whole vault except `Personal/`. **Personal host:** `Personal/` only. Each host has only its side checked out and writes only to its own Neon project, so the two indexes never mix.
- Skipped: `00-Dashboard/Team Ratings.md`, templates, attachments, `Capacities_data/`, dot folders, notes over 512 KB.
- **Rating sections are cut before embedding.** Any heading that names a rating, feedback / rating, appraisal, performance review or parameters is removed with its section, so that text never reaches the embedding provider or the index.
- Notes are split by heading into passages of about 1,200 characters. Each passage starts with the note name and heading trail, so a passage still says which project and section it came from. Frontmatter is dropped.

## How it stays current

- Every 15 minutes (`SEARCH_INDEX_MINUTES`) the service fast-forwards the checkout (`git pull --ff-only`) and walks the notes.
- A passage is embedded again only when its text changed. Each row stores a hash of provider + model + text, so switching provider or model re-embeds everything on the next pass, and searches only ever compare vectors from the current model (Obsitant lesson: a silent provider switch broke search).
- Deleted, moved or newly excluded notes are removed from the index on the next pass.
- The first pass on a large vault takes a while (NVIDIA's free tier allows about 40 requests a minute; the service sends 16 passages per request and paces itself). Keyword search works meanwhile.

## Search

`auto` (default) runs meaning search and keyword search and merges them by reciprocal rank fusion. Each result says whether it matched by `meaning`, `keyword` or `both`, with the best passage or the matching lines. `meaning` and `keyword` modes run one side only.

If embeddings or Neon fail, `auto` answers with keyword results and a note saying meaning search is unavailable. If the whole service is down, the connector uses its own keyword search.

- **Hermes:** tool `search_vault` (registered as `mcp__vault__search_vault`, from `mcp_servers.vault` in `hermes/config.yaml`). The SOUL files tell Hermes to use it first and then open the notes.
- **Claude connector:** `search_notes` (with an optional `mode`).

## Embeddings: free, no card

| Provider | Model | Key | Notes |
| --- | --- | --- | --- |
| `nvidia` (default) | `nvidia/nemotron-3.5-embed-1b`, 1024 of 2048 dims | `NVIDIA_API_KEY` (already set for the chat model) | Free build.nvidia.com trial terms: NVIDIA may use submitted text, which is why rating sections are cut first |
| `cloudflare` | `@cf/baai/bge-m3`, 1024 dims | secrets `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` (Workers AI) | Workers AI free allocation (10,000 neurons/day) needs no card |

To switch, set the repository variable `EMBED_PROVIDER` (and the Cloudflare secrets), then run **Deploy host** for each profile. The next pass re-embeds the vault. `Check keys` tests the NVIDIA embedding model.

## Running it

Nothing to set up beyond what a host already has: the **Deploy host** workflow turns the service on whenever `DATABASE_URL` is set. It applies `db/migrations` (002 sets `vault_chunks.embedding` to `vector(1024)`), makes the internal key `SEARCH_API_KEY` on the host (`~/.pwis-search-key`), adds `search` to `COMPOSE_PROFILES` and points the connector at `http://search:8660`.

- Status: `./scripts/health.sh` prints notes, passages and the last pass. Raw: `docker compose exec search wget -qO- http://127.0.0.1:8660/healthz`.
- Re-index now: `docker compose restart search` (a pass runs at start).
- Full rebuild: `docker run --rm -e DATABASE_URL postgres:18.7-alpine3.25 sh -c 'psql "$DATABASE_URL" -c "truncate vault_chunks"'` then restart `search`.
- Logs: `docker compose logs -f search`.
- From GitHub: **Search check** workflow (or `./scripts/search-check.sh "question"` on the host) prints the index state, a sample search (note paths only) and whether Hermes reaches the tool.

The service runs as uid 1000, read-only root, no capabilities, 160 MB limit, and is reachable only on the host's Compose network. Its key is required even there.
