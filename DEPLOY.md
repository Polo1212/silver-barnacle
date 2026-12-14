# GLOBAL COMMAND AI — Deployment Guide

Goal: the dashboard reachable from Michael's iPhone over HTTPS, owner-only,
with device agents able to enroll and connect from anywhere.

**Production rules (non-negotiable):**

- HTTPS always. Never expose the backend port directly to the internet.
- `GCA_SECRET_KEY` set to a fresh random value (generate:
  `python3 -c "import secrets; print(secrets.token_hex(32))"`).
  Without it, tokens invalidate on every restart.
- Real database: PostgreSQL, or SQLite **only** on a persistent volume
  (Fly option below). SQLite on an ephemeral disk = data loss on restart.
- Register the owner account **immediately** after first deploy — the first
  account created becomes owner, then registration closes. Do not leave a
  fresh deployment sitting unregistered on the public internet.
- Exactly **one** backend instance. The live agent registry and rate limiter
  are in-process; two instances would split device connections. (Redis is
  the future fix, not needed for owner-only scale.)

All prices below are **estimates checked December 2026 — verify before
paying**; platforms reprice regularly.

---

## Option A — Fly.io (recommended first deploy, no domain needed)

Gives you `https://<your-app>.fly.dev` with automatic HTTPS and WebSocket
support. Single always-on machine + persistent volume holding SQLite.

**Estimated cost:** ~$3.69/mo (shared-cpu-1x, 512 MB, iad/ewr, running
continuously) + ~$0.15/mo (1 GB volume) ≈ **$4/mo**. No free tier; a payment
method is required. (Fly Managed Postgres exists but the always-on plan is
~$38/mo; the $4 Developer plan pauses when idle — neither is needed here
because SQLite on the volume fits the single-instance design.)

**Steps:**

1. Create a Fly.io account and add a payment method (fly.io).
2. Install flyctl: `curl -L https://fly.io/install.sh | sh`, then
   `fly auth login`.
3. In this repo: `fly launch --no-deploy` — choose a unique app name
   (it rewrites `app =` in `fly.toml`), keep the existing `fly.toml` when
   asked, decline Postgres/Redis add-ons.
4. Create the data volume (same region as `primary_region` in fly.toml):
   `fly volumes create gca_data --size 1 --region iad`
5. Set the secret (never commit it):
   `fly secrets set GCA_SECRET_KEY=$(python3 -c "import secrets; print(secrets.token_hex(32))")`
6. Deploy: `fly deploy`
7. Open `https://<your-app>.fly.dev` on the iPhone and register the owner
   account right away (see "First login" below). Verify health at
   `https://<your-app>.fly.dev/api/health`.

**Limits, honestly:** one machine in one region (if it restarts, agents
reconnect automatically); SQLite file on the volume — back it up (below);
volume snapshots are on by default (daily, 5-day retention, first 10 GB of
snapshot storage free).

---

## Option B — Render (Blueprint, no domain needed)

Gives you `https://<service>.onrender.com`, deploys from the GitHub repo via
`render.yaml`, managed PostgreSQL wired in automatically.

**Estimated cost:** free to trial; production shape ≈ **$13/mo**
(Starter web service ~$7/mo always-on + smallest paid PostgreSQL ~$6/mo).

**Free-tier limits, honestly:**

- Free web service spins down after ~15 minutes without traffic and takes
  ~1 minute to wake. Connected agent WebSockets keep it awake, but if it
  sleeps, devices can't reconnect until it wakes.
- Free PostgreSQL (1 GB) **expires 30 days after creation**; 14-day grace
  to upgrade, then the data is deleted. Trial only.
- No persistent disk on free — which is why this blueprint uses PostgreSQL,
  never SQLite.

**Steps:**

1. Create a Render account (render.com) and connect GitHub.
2. Dashboard → **New → Blueprint** → select the `silver-barnacle` repo.
   Render reads `render.yaml`, creates the web service + PostgreSQL, and
   generates `GCA_SECRET_KEY` for you.
3. Wait for the first deploy, open `https://global-command-ai.onrender.com`
   (your actual service name may differ) on the iPhone, register owner.
4. Before day 30, upgrade the database to a paid plan (and the web service
   to Starter for always-on) or the data will be deleted.

---

## Option C — Small VPS + Docker Compose + Caddy (own domain)

Full control, PostgreSQL 16, automatic HTTPS via Caddy/Let's Encrypt.
Best long-term home if a custom domain matters.

**Estimated cost:** small VPS ~$5–6/mo (e.g. Hetzner CX22 / DigitalOcean
basic droplet class) + domain ~$10–15/year.

**Steps:**

1. Rent a VPS (Ubuntu 24.04, 1–2 GB RAM is enough), point your domain's
   DNS **A record** at its IP, wait for DNS to propagate.
2. SSH in, install Docker:
   `curl -fsSL https://get.docker.com | sh`
3. Clone the repo and configure:
   ```bash
   git clone https://github.com/Polo1212/silver-barnacle.git
   cd silver-barnacle
   cp .env.example .env
   # edit .env: DOMAIN, ACME_EMAIL, GCA_SECRET_KEY, POSTGRES_PASSWORD
   ```
   Generate secrets with the commands documented in `.env.example`.
   `.env` is gitignored — never commit it.
4. Start: `docker compose up -d --build`
5. Watch Caddy obtain the certificate: `docker compose logs -f caddy`
6. Open `https://<your-domain>` on the iPhone, register owner.
7. Updates later: `git pull && docker compose up -d --build`.
   Firewall: only 22 (SSH), 80, 443 open. Backend/Postgres ports are
   internal to the compose network and must stay that way.

---

## First login (all options, from the iPhone)

1. Open the HTTPS URL in Safari.
2. Register with your chosen username and a strong password (10+ chars).
   **The first account is the owner/administrator**; registration then
   closes to everyone else.
3. Immediately enable MFA in the Security Center with an authenticator app.
4. Optional: Safari → Share → **Add to Home Screen** for an app-like icon.

## Enrolling a device agent against the public URL

1. In the dashboard Security Center, generate an enrollment token
   (single-use, expires in 1 hour).
2. On the computer being enrolled (Python 3.11+):
   ```bash
   pip install psutil websockets
   python3 agent/agent.py --server https://<your-url> \
       --enroll-token <TOKEN> --name "My PC"
   ```
   The agent connects over `wss://` (encrypted WebSocket) and shows a
   visible "REMOTE MANAGEMENT ACTIVE" banner on that machine.
3. The device appears online in the dashboard. Revoke it any time in the
   Security Center — a revoked device can never reconnect.

## Backups

- **Fly (SQLite volume):** daily volume snapshots are automatic. For an
  extra copy: `fly ssh sftp get /data/global_command_ai.db`.
- **Render PostgreSQL:** paid plans include backups; free plan has none —
  another reason free is trial-only.
- **VPS compose:** `docker compose exec db pg_dump -U gca global_command_ai > backup.sql`
  on a schedule, stored off the VPS. Test a restore before trusting it.

## What is still NOT in this build (honest limits)

- Remote desktop / screen control, Android/iOS agents, Apple MDM,
  WebRTC voice/video — not implemented; dashboard sections say so.
- Agent tested on Linux only; Windows/macOS code paths are written but
  untested.
- Single-instance only (in-process registry + rate limiter). Redis +
  shared queue is the documented path to multi-instance.
- Credential rotation automation and signed agent updates: not yet.
  Rate limiting on auth endpoints **is** implemented (login 10/5 min,
  register 5/hr, enroll 10/5 min, enroll-token 20/5 min, MFA verify
  10/5 min per IP + username; HTTP 429 with `Retry-After`).
