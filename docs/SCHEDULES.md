# Scheduled jobs, push and photo capture

What carries over Obsitant's morning briefing, weekly review, push notifications
and photo capture into PWIS. All of it runs on what each host already has: Hermes'
own cron scheduler, the profile's Telegram bot and the free vision model. No new
service, account or key.

## Scheduled jobs (Hermes cron)

Each profile ships its jobs in `hermes/cron/jobs.<profile>.json`. On every start
the `hermes-cron-init` container merges them into Hermes' cron store
(`/opt/data/cron/jobs.json` in the `hermes_data` volume) with Hermes' own cron
helpers (`hermes/cron/seed.py`):

- a new shipped job is created enabled;
- a shipped job that already exists gets its prompt, schedule and delivery
  refreshed and keeps its scheduler state, so a job paused from Telegram
  (`/cron pause …`) stays paused across deploys;
- a `pwis-*` job that is no longer in the file is removed;
- jobs Dan creates himself in chat ("remind me every Friday at 4 to …") are never
  touched.

| Job | When (Asia/Kolkata) | Does |
| --- | --- | --- |
| `pwis-<profile>-morning-briefing` | daily 06:30 | Overdue and due-today tasks (no `#habit`), yesterday's Work Log, projects gone quiet (mentioned 8 to 21 days ago, not in the last 7), open meeting actions from the last 14 days. About 140 words: greeting, **Focus today** top 3, overdue nudge, **Watch** line. Saved to `08-AI/Briefings/YYYY-MM-DD.md` (personal: `Personal/AI/Briefings/`). |
| `pwis-<profile>-weekly-review` | Sunday 18:00 | Tasks closed this week, each day's Work Log and Tasks, habits, project movement. About 250 words in five sections. Saved to `08-AI/Weekly/YYYY-Www.md` (personal: `Personal/AI/Weekly/`). |

| `pwis-work-okf-sync` | daily 21:30 | Reads the day's vault commits and updates the matching `.okf/` concept docs (MyVault's OKF rule: surgical edits, `timestamp` bumped, a line in `.okf/log.md`), then tells Dan in a few lines what it changed. Ignores `.okf/`, `08-AI/`, `09-Archives/` and people ratings. Silent on days with nothing to update. This replaces Obsitant's OKF approval card. |

**Weather in the briefing**: set the GitHub variable `BRIEFING_LOCATION` (a town,
e.g. `Pune`; repository or per environment) and run Deploy host. The briefing then
asks Open-Meteo (free, no key) for the day's forecast and folds a few words into
the greeting. Empty means no weather line.

The personal jobs answer `[SILENT]` (Hermes then sends nothing) while `Personal/`
has nothing to report.

The results go to `08-AI/`, not into the daily or weekly note, so they never
collide with Obsitant's own briefing and weekly draft while both run.

To change a time or wording, edit the JSON and run **Deploy host**. To run one
now, ask the bot ("run the morning briefing now") or run
`docker compose exec -u 1000 hermes hermes cron run pwis-work-morning-briefing`
on the host. `scripts/health.sh` lists the jobs.

## Push notifications: Telegram

Obsitant pinged the phone through Firebase Cloud Messaging. In PWIS the profile's
Telegram bot is the push channel: every job has `deliver: telegram`, which sends
the result to `TELEGRAM_HOME_CHANNEL`. The deploy sets that to the first id in
`TELEGRAM_ALLOWED_USERS`, which is Dan's own chat with the bot, so nothing new is
needed. Telegram notifications are free, work on every device Dan is signed in
on, and need no web push keys.

## Vault writes from the bots

Hermes commits and pushes its own vault changes (captures, briefings). For that
the host's vault credentials file is mounted into the Hermes container at the
path the checkout's `credential.helper` names, and `setup-micro.sh` sets a commit
identity (`PWIS Hermes (<profile>)`) in the checkout. `scripts/health.sh` checks
that Hermes can push (`git push --dry-run`).

## Following MyVault's own rules

The SOUL files tell Hermes to read MyVault's `CLAUDE.md` before its first write in
a chat and to use the vault's own skills in `.claude/skills/` (`vault-journal`,
`vault-capture`, `vault-meeting`, `new`, `today`). Where those differ from the
SOUL lines, the vault wins: today's daily note is always flat, older months sit in
`01-Daily/YYYY-MM/`, every new task carries a 📅 (today when none is given, and
Hermes says so), and Hermes' own write-ups go to `08-AI/`. It also keeps `.okf/`
current after changes that matter.

## Capture, including photos with text read out

`hermes/SOUL.<profile>.md` holds the capture conventions Obsitant used, so "log
…", "add task … Friday", "mark … done", ideas, meeting notes, project updates and
links land where they did before (daily note from the template, `## 📝 Work Log`,
`## ✅ Tasks` with 📅 and ✅, `05-Ideas`, `03-Meetings`, `02-Projects`,
`06-Bookmarks.md`).

A photo, sent to the bot in Telegram or attached with the camera button in the web
app, is read by the main model (Nemotron 3.5 Super VL sees the pixels). Hermes
copies the file Hermes kept for it into `99-Attachments/`, logs
`- HH:mm — caption ![[file]]` in today's Work Log and, when the photo has legible
text, a nested `- 📖 …` line with that text, so the photo is searchable. A photo
with a question gets an answer and is not logged.

In the web app the photo is shrunk in the browser to at most 1600 px JPEG and sent
as an image part of the chat turn. Only a small thumbnail is kept with the chat;
photos are not queued offline.
