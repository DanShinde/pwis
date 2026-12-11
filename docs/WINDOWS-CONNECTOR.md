# Windows connector (Dan's PC)

A small agent on the Windows PC that links the PC to its PWIS host. It does three things:

1. **Heartbeat.** Every minute it tells the host it is online, its version, whether local transcription is ready, and which folders it allows.
2. **Local transcription.** Audio dropped into a voice folder is transcribed on the PC with [whisper.cpp](https://github.com/ggml-org/whisper.cpp). Only the text goes to PWIS, as a note you approve. Audio never leaves the PC.
3. **Allowlisted file ops in `E:\Vault\MyVault`.** Claude (through the connector tools) can list and read files as they are on the PC right now, and propose changes. A change runs only after you approve it on the approvals page, and only inside the folders this PC allows.

```
PC: node agent.mjs ──HTTPS, outbound only──> Caddy :443 /device/* ──> mcp:8650 (this profile's connector)
     │  heartbeat · long-poll for jobs · results · transcripts
     ├─ E:\Vault\MyVault  (read: allowlist; write: allowlist + your approval)
     └─ %USERPROFILE%\PWIS\Voice\Work  ──whisper-cli.exe──> text ──> proposal
```

Nothing listens on the PC: it dials out to the host and waits for jobs over a long-poll (25 s). It uses no new service, account or paid API. Node.js, whisper.cpp and the model are free.

## Safety

- **Per-device token.** You create it on the approvals page (**Windows connector → Add a device**). It is shown once; the host keeps only its SHA-256. The token names its profile (`pwisd_work_…`), so a work token is refused by the personal host and the other way round. **Remove device** stops it at once.
- **Work and personal stay apart.** Each profile is a separate link in `agent.json`: its own host, token, allowlists and voice folder. The work link refuses `Personal/` (case-insensitively), the personal link refuses everything outside it. The host checks the same rule before a job is ever sent.
- **Two allowlists, checked on both ends.** The host refuses paths off its side of the vault, Team Ratings, templates, dot folders and anything that is not `.md`/`.txt`. The PC refuses anything outside its own `read` / `write` lists (default work: read and write the whole work side; personal: `Personal/` only), plus `..`, drive letters, `:` streams, reserved names (CON, NUL…), and any symlink or junction on the way. An approved change outside the PC's write list fails and the host shows why.
- **Writes need you.** `propose_pc_file_change` (create, append, replace, move; no delete) waits on the approvals page. Approve → the PC applies it within seconds. Replace keeps a copy of the old file in `%LOCALAPPDATA%\PWIS\backups`. A change's text is dropped from the host once applied or rejected; unapproved changes expire after 7 days.
- **Reads redact.** People-rating sections are cut on the PC and again on the host. Read results are never written to the host's disk.
- **Browsers can't use `/device/*`.** Any request with an `Origin` or `Sec-Fetch-Site` header is refused.

## Claude tools it adds (connector)

| Tool | What it does |
| --- | --- |
| `pc_status` | Is the PC online, whisper state, allowlists, recent PC changes |
| `pc_list_files` | A folder as it is on the PC now (needs the PC online) |
| `pc_read_file` | One `.md`/`.txt` file from the PC, ratings cut |
| `propose_pc_file_change` | create / append / replace / move, after your approval |

`MCP_DEVICES=off` (GitHub Environment variable) hides the tools and the `/device/*` endpoints.

## Install on the PC

Needs Node.js 22+ (`winget install OpenJS.NodeJS.LTS`). No admin rights.

1. Open `https://<PWIS_DOMAIN>/mcp/approvals`, sign in, **Add a device** (e.g. "Dan desktop"), copy the token.
2. In PowerShell, from this repo's `connector` folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File install.ps1 -Profile work -Url https://pwis-work-dan.centralindia.cloudapp.azure.com
   ```

   It asks for the token, downloads whisper.cpp (`whisper-bin-x64.zip` from the newest release that has it; v1.9.4 to v1.9.6 ship no binaries) and `ggml-base.bin` (multilingual, ~150 MB; `-Model small` for better accuracy), writes `%LOCALAPPDATA%\PWIS\agent.json`, checks the link, and starts the agent hidden, now and at every sign-in (a shortcut in the Startup folder).
3. The approvals page shows the device as **online**.

Installed on Dan's PC on 2026-12-11 (whisper.cpp v1.9.2, `ggml-base.bin`, work link only). Write allowlist widened to the whole work side the same day (Dan: `08-AI` is for AI content, PWIS reads and works across the vault).

Personal later: add a device on the personal host's approvals page, then run the installer again with `-Profile personal -Url https://<personal host>`. Narrower writes: `-Write 08-AI,01-Daily`.

Voice notes: drop audio into `%USERPROFILE%\PWIS\Voice\Work` (WAV, MP3, FLAC directly; M4A/OGG/OPUS/WEBM when `ffmpeg` is on PATH). Each file becomes a "Voice note" proposal for today's daily note Work Log; the audio and a `.txt` copy move to `Done\`.

Useful commands (in `%LOCALAPPDATA%\PWIS\agent`):

```powershell
node agent.mjs --check                      # one heartbeat per link
node agent.mjs --transcribe C:\path\memo.wav # local transcription only
Get-Content $env:LOCALAPPDATA\PWIS\agent.log -Tail 30
powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
```

## Tests

`cd connector && npm test` (guard, whisper, voice inbox) and `cd mcp && npm test` (end to end: the real agent code against the real server). CI runs the agent tests on Windows too, including junctions and case folding, and parses the installer.

## Later

- Server-sent transcription jobs (web app voice notes transcribed on the PC when it is online).
- Hermes using the PC tools directly.
