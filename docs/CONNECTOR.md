# Claude connector (remote MCP)

Each PWIS host can serve a **remote MCP server** for its own profile, so Claude can use MyVault the way it uses any other connector. That covers Claude Duet, claude.ai, Claude Desktop and mobile, Cowork, and Claude Code. Duet uses the connectors you add to your Claude account, so once this one is connected, Duet can search your notes, list tasks and propose captures with no extra integration work.

```
Claude (Duet / claude.ai / Code) ──HTTPS──> Caddy :443 ─┬─ /mcp, /oauth/*, /.well-known/oauth-*  ──> mcp:8650 ──> vault checkout (this profile's side)
                                                         ├─ /device/* (Windows connector, per-device token) ──> mcp:8650
                                                         ├─ /webapi/* (web app data: tasks, insights; HERMES_API_KEY) ──> mcp:8650
                                                         └─ everything else                       ──> hermes:8642
```

## What Claude gets

| Tool | Scope | What it does |
| --- | --- | --- |
| `search_notes` | `vault.read` | Search by meaning and keyword together over this profile's side of the vault (keyword only when the search service is off or down; see `docs/SEARCH.md`) |
| `read_note` | `vault.read` | One note by path |
| `list_notes` | `vault.read` | Notes by folder, newest first |
| `list_tasks` | `vault.read` | Tasks-plugin checkboxes: open, overdue, done, by due date (📅), priority and folder; `#habit` skipped |
| `list_proposals` | `vault.read` | Captures proposed through the connector and their state |
| `pc_status`, `pc_list_files`, `pc_read_file` | `vault.read` | Dan's PC through the Windows connector: online state, and files as they are on the PC now (see `docs/WINDOWS-CONNECTOR.md`) |
| `propose_pc_file_change` | `vault.propose` | Create, append, replace or move a file in the PC's vault after approval, inside the PC's write allowlist |
| `propose_capture` | `vault.propose` | Proposes a task (always with a 📅 date, today by default) or a note, for today's daily note or a given existing note. **Nothing is written** until you approve it |

Approving happens at `https://<PWIS_DOMAIN>/mcp/approvals`, behind your own password and authenticator code. An approved capture follows the vault's own rules (MyVault `CLAUDE.md`): on the work side it is added to the **Work Log of that day's daily note** `01-Daily/YYYY-MM-DD.md` (created from `90-Templates/Daily.md` when missing), Dan's words kept near-verbatim; with `target` it is appended to an existing note instead, such as a project-scoped task in its `02-Projects` note. `08-AI/` is only for AI research and generated content. The personal side uses `Personal/PWIS Inbox.md`. `MCP_INBOX_PATH` overrides the default. It is then committed and pushed to MyVault as `pwis-<profile>: task from connector (<id>)`. The Task Board picks the tasks up like any other task.

The database is deliberately **not** exposed. Neon holds the search index; meaning search reaches Claude only through `search_notes`, which asks this host's internal search service, never through a database connection Claude holds.

## How it is protected

- **Sign-in is OAuth 2.1 with your password + authenticator code.** Claude registers itself automatically, either through Client ID Metadata Documents ("Claude's published identity", fetched only from `claude.ai`) or Dynamic Client Registration. It only ever returns to `https://claude.ai/api/mcp/auth_callback` or a loopback `http://localhost|127.0.0.1:<port>/callback` (Claude Code). PKCE S256 is required. Five wrong tries lock sign-in for 15 minutes, and each code works once.
- **Tokens:** access tokens last 1 hour and are bound to this profile and this URL. Refresh tokens last 30 days, rotate on every use, and a replayed one ends that connection's whole token family.
- **Profiles:** one server per host, and it reads only that host's sparse checkout. The work server refuses `Personal/`, and the personal server refuses everything outside it, even through symlinks. **The personal connector is off by default**: it refuses to start unless `MCP_PERSONAL_OPT_IN=yes`.
- **Ratings:** `00-Dashboard/Team Ratings.md` is never served. Any section headed rating, feedback / rating, appraisal, performance review or parameters is cut from every note before it leaves the server. Templates, attachments, `Capacities_data/` and dot folders are skipped.
- **Writes:** only proposals. Approving needs a separate sign-in on the approvals page. Approve and reject buttons refuse cross-site posts. `MCP_WRITES=off` removes `propose_capture` entirely.
- **Revoke:** the approvals page lists connected apps, each with a **Disconnect** button that ends its access at once. Changing `MCP_TOKEN_SECRET` signs out everything.
- **Container:** non-root, read-only root filesystem, no capabilities, 128 MB, no published port. Caddy is the only public door.
- **Audit:** connects, tool calls (name, time, success, never content) and decisions appear under *Recent activity* on the approvals page.

## Turn it on (once the host has a domain)

You need a host with `PWIS_DOMAIN` set and Caddy serving it (DEPLOYMENT §1 step 3 and §4 step 1).

1. **Secrets.** In the profile's GitHub Environment (`work` first), add:
   - Nothing extra if the profile already has `WEB_PASSWORD_HASH` / `WEB_TOTP_SECRET`: the connector reuses them, so one authenticator entry covers both. For a separate login, add `MCP_PASSWORD_HASH` and `MCP_TOTP_SECRET` from the `/setup` page.
   - `MCP_TOKEN_SECRET` is optional: when unset, Deploy host generates one on the VM and keeps it.
2. **Deploy.** Actions → **Deploy host** → `work`. It adds `mcp` to `COMPOSE_PROFILES`, builds the image on the VM and starts it. Check that `https://<PWIS_DOMAIN>/.well-known/oauth-authorization-server` returns JSON.
3. **Personal (optional, later).** Add the same three secrets to the `personal` environment, plus an environment **variable** `MCP_PERSONAL_OPT_IN` = `yes`, then deploy `personal`.

Optional variables: `MCP_WRITES` = `off` for a read-only connector.

## Add it to Claude

**claude.ai, Desktop, mobile, Cowork and Duet** share the connectors of your Claude account:

1. Go to **Customize → Connectors** → **Add custom connector**.
2. Name: `PWIS Work`. URL: `https://<PWIS_DOMAIN>/mcp`, the exact address, with `/mcp`.
3. Authentication: **Sign in now**. OAuth client: **Use Claude's published identity** (or **Register automatically**; both work). Leave the client ID and secret empty.
4. Click **Add**, then **Connect**. Your PWIS sign-in page opens: enter your password and the current authenticator code, and click **Allow**.
5. In a chat, check that it is on under **+ → Connectors**. Ask something like "what's overdue in my vault?".

Under **Customize → Connectors → PWIS Work** you can set each tool to *Always allow*, *Ask* or *Blocked*. A sensible start is *Always allow* for the read tools and *Ask* for `propose_capture`, which leaves two checks on every write: Claude's prompt, then your approvals page.

**Claude Code:**

```sh
claude mcp add --transport http pwis-work https://<PWIS_DOMAIN>/mcp
# then /mcp in Claude Code → pwis-work → Authenticate
```

## Try it locally

```sh
cd mcp && npm test            # 22 tests, no install needed
npm run dev                   # http://localhost:8650, password "dev", authenticator secret printed
```

## Troubleshooting

- **"Couldn't reach the MCP server":** open `https://<PWIS_DOMAIN>/.well-known/oauth-protected-resource/mcp`. A 502 means the `mcp` container isn't running: run `docker compose logs mcp` on the VM. It logs why it refused to start, such as a missing secret or the personal opt-in.
- **Sign-in loops or fails:** check the VM's clock (`timedatectl`), because authenticator codes depend on it. After five wrong tries, wait 15 minutes.
- **Approved but not pushed:** the approvals page says so. The commit stays on the host, and the next push from the host (Hermes or a later approval) carries it.

## Limits today

- Keyword search only. Semantic search over `vault_chunks` waits for the indexer.
- Notes are read from the host's checkout. The connector fast-forwards it every 10 minutes (`MCP_PULL_MINUTES`), so a fresh edit from Obsidian can take that long to show up.
- Live chat with Hermes isn't a tool yet. The Hermes API stays behind its own key.
