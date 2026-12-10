# PWIS web app

An installable PWA for chatting with Hermes from a phone or PC. One codebase, deployed **twice**: once for work and once for personal. Each copy has its own address, sign-in, Hermes key and browser storage, so nothing crosses between the two.

| | Work | Personal |
| --- | --- | --- |
| Pages project | `pwis-work` | `pwis-personal` |
| Address (example) | `work.pwis.<domain>` | `personal.pwis.<domain>` |
| Talks to | `hermes-work` via its tunnel | `hermes-personal` via its tunnel |
| Accent | cyan | pink |

## What it does

- **Chat per profile**, with replies streaming in live. Tool chips show which vault tools Hermes used. Each chat maps to a Hermes session (`X-Hermes-Session-Id`), so Hermes keeps the history and the browser sends only the new message.
- **Approval card**: when Hermes asks before acting (`approval.request` in the stream), the app shows *Allow once / Allow for this chat / Deny* and answers `POST /v1/runs/{id}/approval`. "Always" is not offered here.
- **Offline outbox**: messages written offline are queued and sent in order once you're back online. Each carries an `Idempotency-Key`, so a retry never makes Hermes act twice.
- **Voice notes** (when `GROQ_API_KEY` is set): the browser records, Groq Whisper transcribes on the server, and the text lands in the message box for you to check before sending.
- **Status** page for this profile only: Hermes reachability and latency, Hermes' own readiness checks, model, voice.
- Installable (manifest + service worker), phone and desktop layouts.

## How the pieces fit

```
browser ──► Cloudflare Access (sign-in) ──► Pages project pwis-<profile>
                                               │ functions/_middleware.js → lib/app.js
                                               │   verifies the Access JWT again (fail-closed)
                                               │   /api/* adds HERMES_API_KEY server-side
                                               ▼
                         Cloudflare Tunnel (hermes-<profile>.<domain>, Access service token)
                                               ▼
                                 hermes:8642 on that profile's VM (not published)
```

- Static files are served only after sign-in passes (the middleware wraps everything).
- The browser only ever calls its own origin (`connect-src 'self'`). The Hermes key, the Access service token and the Groq key stay in the Pages project's secrets.
- Writes must come from the same origin with a JSON or audio body. Cross-site requests get a 403.
- Browser cookies and the Access JWT are never forwarded to Hermes.

## Run it locally (no VMs needed)

Needs Node 20 or later. There are no dependencies to install.

```sh
cd web
npm run dev          # both profiles, each with a mock Hermes
#   work      http://localhost:8787   (mock hermes-work on :8642)
#   personal  http://localhost:8788   (mock hermes-personal on :8643)
npm test             # unit tests: sign-in checks, proxy isolation, markdown safety, SSE parsing
```

The mock speaks Hermes' wire format: streamed chunks, `hermes.tool.progress`, `approval.request`, sessions, idempotency, health, and a Whisper stand-in. Try a message with **add** in it (it asks for approval), **slow** (slow stream) or **fail** (dropped connection). Locally the sign-in is replaced by a fixed dev user. Only `dev/server.mjs` can do that; the Pages code path has no switch for it.

To point a local copy at a real Hermes instead:

```sh
node dev/server.mjs --profile work --port 8787 --hermes-url https://hermes-work.<domain> --hermes-key <key>
```

## Settings (per Pages project)

| Name | Required | Value |
| --- | --- | --- |
| `PWIS_PROFILE` | yes | `work` or `personal` |
| `ACCESS_TEAM_DOMAIN` | yes | `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | yes | the Access application's AUD tag for this profile's site |
| `ALLOWED_EMAILS` | yes | comma-separated; empty means nobody gets in |
| `HERMES_URL` | yes | `https://hermes-<profile>.<domain>` (this profile's tunnel hostname) |
| `HERMES_API_KEY` | yes | same value as `HERMES_API_KEY` on that VM (16+ chars) |
| `HERMES_ACCESS_CLIENT_ID` / `_SECRET` | if the Hermes hostname is behind Access (recommended) | service token |
| `OTHER_PROFILE_URL` | no | the other profile's site, for the Work / Personal switch |
| `GROQ_API_KEY` | no | enables voice notes |
| `HERMES_MODEL_LABEL` | no | label shown in the UI (default Nemotron 3.5 Super VL) |

The **Web app** workflow sets these from GitHub secrets and deploys. See `docs/DEPLOYMENT.md` §4.

## Layout

```
public/            static app: index.html, css/, js/ (one module per concern), sw.js, icons/
functions/         Pages middleware (one line: calls lib/app.js)
lib/               app.js (routes, proxy, headers), auth.js (Access JWT check)
dev/               server.mjs, mock-hermes.mjs, run-local.mjs, make-icons.mjs
test/              node --test suites
```

## Not in this version

- Chat history lives in each browser (Hermes keeps the full session). A history sync from Hermes' `/api/sessions` can come later.
- Voice notes need a connection. They are not queued offline yet.
- File and photo upload.
