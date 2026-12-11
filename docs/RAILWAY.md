# Railway bridge host (one bot, no card)

Oracle Mumbai has had no capacity for A1 or E2.1.Micro, so the work bot can run on
Railway's Free plan until an Oracle VM exists. The Free plan needs no card: it gives
$5 of usage a month, 0.5 GB RAM per service and one 0.5 GB volume. When the credit runs
out the service stops; it never bills. Hermes idles at about 0.3 GB, so one bot fits
(roughly $3.5 a month of the credit). The second bot does not fit the same plan.

What runs: one container per profile built from `deploy/railway/Dockerfile` (the pinned
Hermes image plus `hermes/`). At each start, `deploy/railway/10-pwis-seed` copies
`config.yaml` and `SOUL.<profile>.md` into `/opt/data`, then clones or fast-forwards
that profile's side of MyVault into `/opt/data/vault` (work never sees `Personal/`).
Telegram long-polling keeps the service awake, because Railway only sleeps services
with no outbound traffic.

Not included on Railway: Caddy, the web app's Hermes API, backups (the volume holds
Hermes memory and a vault clone that is pushed to GitHub anyway) and the local Postgres.

## One-time setup (Railway dashboard)

1. Sign in at railway.com with GitHub. Stay on the Free plan; do not add a card.
2. New project > Empty project. Name it `pwis`.
3. In the project: Create > Empty service. Name it exactly `pwis-work`.
4. Right-click the service > Attach volume. Mount path: `/opt/data`.
5. Project settings > Tokens > Create a token for the `production` environment.
   Save it in GitHub as the repository secret `RAILWAY_TOKEN`. Do not paste it in chat.

## Deploy

Actions > **Deploy to Railway** > Run workflow > profile `work`.

The workflow copies `PWIS_PROFILE`, the model keys, `TELEGRAM_BOT_TOKEN`,
`TELEGRAM_ALLOWED_USERS` and `VAULT_TOKEN` from GitHub secrets into the service's
variables (only the ones that are set), then uploads the repo and Railway builds the
image. The first build pulls the 1.1 GB Hermes image and takes a few minutes.

Check it: the service's Deploy logs show `pwis-seed: vault cloned` and the vault size,
then the Telegram gateway starting. Send the bot a message.

## Limits to watch

- The vault clone must fit in the 0.5 GB volume together with Hermes' memory. The seed
  script logs the vault size at each start.
- Usage page in Railway shows the month's credit. If it runs low, stop the service.
- Moving to Oracle later: run `Deploy host` for the VM, then delete the Railway service.
  Hermes memory lives in the Railway volume; copy `/opt/data` over first if it matters.
