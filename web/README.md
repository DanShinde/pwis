# PWIS web app

An installable PWA for chatting with Hermes from a phone or PC. One codebase, deployed **twice**: once for work and once for personal. Each copy has its own address, sign-in, Hermes key and browser storage, so nothing crosses between the two. No part of it needs a card.

| | Work | Personal |
| --- | --- | --- |
| Pages project | `pwis-work` | `pwis-personal` |
| Address | `pwis-work.pages.dev` | `pwis-personal.pages.dev` |
| Talks to | `hermes-work` at `https://<PWIS_DOMAIN>` (Caddy) | `hermes-personal` at its own Caddy address |
| Accent | cyan | pink |

## What it does

- **Chat per profile**, with replies streaming in live. Tool chips show which vault tools Hermes used. Each chat maps to a Hermes session (`X-Hermes-Session-Id`), so Hermes keeps the history and the browser sends only the new message.
- **Approval card**: when Hermes asks before acting (`approval.request` in the stream), the app shows *Allow once / Allow for this chat / Deny* and answers `POST /v1/runs/{id}/approval`. "Always" is not offered here.
- **Offline outbox**: messages written offline are queued and sent in order once you're back online. Each carries an `Idempotency-Key`, so a retry never makes Hermes act twice.
- **History sync**: the chat list is pulled from this profile's Hermes (`GET /api/sessions`), so chats from another device, Telegram or a scheduled job show up too, grouped by day and searchable. A transcript loads when you open the chat (`/api/sessions/{id}/messages`; only user and assistant text reaches the browser). Chats started outside the web app are read-only here, because Hermes ties a session to the surface that made it; sending starts a new chat.
- **Today** (work profile only): a clock and greeting, three tiles (chats today, things waiting on you, next scheduled job), one-tap briefs ("Brief me on today", "Still open from yesterday", "Plan the rest of my day") that start a normal chat, Hermes' scheduled jobs as a timeline (`GET /api/jobs`), what is waiting on you (approvals, unsent messages, voice notes), and today's chats. Nothing on the panel calls the model until you tap a brief.
- **Voice notes** (when `GROQ_API_KEY` is set): the browser records, with a live level meter and a timer; Groq Whisper transcribes on the server, and the text lands in the message box for you to check before sending. Offline, the recording waits in IndexedDB, is transcribed once you're back online, and then waits above the message box with **Use** / **Discard**. Nothing is sent without you pressing Send.
- **Photo capture**: the camera button attaches one photo (taken or picked), shrunk in the browser to at most 1600 px JPEG. Send it alone and Hermes logs it to today's Work Log with any legible text read out (`📖` line), as Obsitant did; send it with a question and Hermes just answers. Needs a connection.
- **Live voice** (the waveform button beside the mic, when `GROQ_API_KEY` is set): talk, and Hermes talks back, all on free tiers. The browser listens and spots the end of what you said by loudness alone, with no model involved. Groq Whisper transcribes it (`/api/transcribe`), and the text goes to the open chat as a normal turn. The reply streams onto the screen and is spoken sentence by sentence by the browser's own `speechSynthesis`, with no server or key. Then it listens again. A full-screen orb reacts to your voice, spins while Hermes thinks and pulses while it speaks. Tap the orb to interrupt. The mic is off while Hermes speaks, and you can pause it or pick an English voice. Code blocks are shown, not read. If Hermes asks for approval, live mode hands over to the chat so you can tap the card.
- **Chat picker** ("Jump to a chat": the button in the header, or Ctrl/Cmd+K): this profile's chats on a time-rail lens. Chats lie flat on a vertical timeline. The one at the focus line is magnified, and the rest shrink, fade and soften with distance, packing closer like a lens compressing its edges. A rail on the left has a node per chat and labels where the day changes. The focused chat sits in a HUD reticle with corner brackets, a scan sweep and an index readout. Drag to move it (with inertia and a soft snap), or use the scroll wheel or arrow keys. Type to filter, and tap the framed chat or press Enter to open. A side panel previews it. It honours reduced motion.
- **Tasks**: every open checkbox on this profile's side of the vault, grouped overdue / due today / this week / later (undated behind a toggle), filtered by note or project, `#habit` left out. Tick marks it done in the vault (✅ today; a 🔁 task gets its next occurrence), ⏰ moves its 📅 by a day, three days or a week. Each tap is one commit on the host.
- **Insights**: a mood check-in (into today's note), task tiles, a 12-week habit heatmap, tasks closed per week, mood over 30 days, Work Log entries over 14 days, projects named in daily notes, on-this-day, link suggestions with one-tap **+ link**, and a ▶ week recap story. Computed from the vault on the host (`/api/vault/*` → the connector's `/webapi/*`), no model call.
- **Share to PWIS** (Android, once installed): share a link or text from another app and it opens a new chat with it in the message box.
- **Status** page for this profile only: Hermes reachability and latency, Hermes' own readiness checks, model, voice.
- Installable (manifest + service worker), phone and desktop layouts.

## How the pieces fit

```
browser ──► Pages project pwis-<profile>
              │ functions/_middleware.js → lib/app.js
              │   /login: password + authenticator code → signed 30-day session cookie
              │   every other request needs that cookie (fail-closed)
              │   /api/* adds HERMES_API_KEY server-side
              ▼
            https://<PWIS_DOMAIN> → Caddy on that profile's VM (Let's Encrypt, 443)
              ▼
            hermes:8642 (checks its own API key; not published)
```

- **Sign-in**: password (PBKDF2-SHA256, 100k rounds) plus a 6-digit TOTP code from an authenticator app. Each code works once. Five wrong tries lock sign-in for 15 minutes (per Cloudflare isolate). The session cookie is `__Host-`, `HttpOnly`, `Secure` and `SameSite=Strict`, HMAC-signed, and valid only for its own profile.
- Only `/login`, `/setup`, `/api/login`, `/api/public` and their CSS, JS and icon are public. Everything else, static files included, needs a session.
- The browser only ever calls its own origin (`connect-src 'self'`). The Hermes key and the Groq key stay in the Pages project's secrets.
- Writes must come from the same origin with a JSON or audio body. Cross-site requests get a 403.
- Browser cookies are never forwarded to Hermes.

## Run it locally (no VMs needed)

Needs Node 20 or later. There are no dependencies to install.

```sh
cd web
npm run dev          # both profiles, each with a mock Hermes
#   work      http://localhost:8787   (mock hermes-work on :8642)
#   personal  http://localhost:8788   (mock hermes-personal on :8643)
npm test             # unit tests: sign-in checks, proxy isolation, markdown safety, SSE parsing
```

The mock speaks Hermes' wire format: streamed chunks, `hermes.tool.progress`, `approval.request`, sessions (with seeded Telegram and cron chats; long recordings transcribe to a question, short ones to "add batteries"), `/api/sessions`, `/api/jobs`, idempotency, health, and a Whisper stand-in. Try a message with **add** in it (it asks for approval), **slow** (slow stream) or **fail** (dropped connection). Locally the sign-in is skipped. Only `dev/server.mjs` can skip it; the Pages code path has no switch for it. To try the real sign-in locally, make secrets on `http://localhost:8787/setup`, then run `node dev/server.mjs --real-auth --web-password-hash '…' --web-totp-secret … --web-session-secret …`.

To point a local copy at a real Hermes instead:

```sh
node dev/server.mjs --profile work --port 8787 --hermes-url https://hermes-work.<domain> --hermes-key <key>
```

## Settings (per Pages project)

| Name | Required | Value |
| --- | --- | --- |
| `PWIS_PROFILE` | yes | `work` or `personal` |
| `WEB_PASSWORD_HASH` | yes | from `/setup` |
| `WEB_TOTP_SECRET` | yes | from `/setup` (also goes into your authenticator app) |
| `WEB_SESSION_SECRET` | yes | from `/setup`; changing it signs out every device |
| `HERMES_URL` | yes | `https://<PWIS_DOMAIN>` of this profile's VM (the workflow builds it from `PWIS_DOMAIN`) |
| `HERMES_API_KEY` | yes | same value as `HERMES_API_KEY` on that VM (16+ chars) |
| `OTHER_PROFILE_URL` | no | the other profile's site, for the Work / Personal switch |
| `GROQ_API_KEY` | no | enables voice notes |
| `HERMES_MODEL_LABEL` | no | label shown in the UI (default Nemotron 3.5 Super VL) |

The **Web app** workflow sets these from GitHub secrets and deploys. See `docs/DEPLOYMENT.md` §4.

## Layout

```
public/            static app: index.html, login.html, setup.html, css/, js/ (one module per concern), sw.js, icons/
functions/         Pages middleware (one line: calls lib/app.js)
lib/               app.js (routes, proxy, headers), auth.js (password, TOTP, session cookie), hermes-data.js (session/job normalisers)
dev/               server.mjs, mock-hermes.mjs, run-local.mjs, make-icons.mjs
test/              node --test suites
```

## Not in this version

- Synced transcripts show text only: tool chips and approval cards are kept only for turns made in this browser.
- Deleting or renaming a chat on Hermes from the app.
- File upload (photos are supported; other files are not).
- Photos are not queued offline.
- Live voice uses the browser's voices, so how it sounds depends on the device (Edge and Chrome on Windows have good "Natural" voices).
