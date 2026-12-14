# GLOBAL COMMAND AI — Remote Management Platform v1.0

Owner: Michael Wade Gaddy. Real, functioning core platform: authenticated
backend, real device agent reporting real metrics, allowlisted remote tasks,
audit logging, and an administrator dashboard. **No mockups, no fake data.**
Anything not implemented is listed honestly in the status table below.

## About GLOBAL COMMAND AI

GLOBAL COMMAND AI brings computers, mobile devices, secure communications, and
intelligent device management together in one centralized system. Our mission
is to make managing connected technology easier, safer, and more accessible
through secure connectivity, real-time monitoring, and AI-assisted operations.

**Our vision** is for authorized users to manage their connected technology
through one secure command center, wherever their devices are located.

### Product direction

- Centralized management for enrolled Windows, macOS, and Linux computers;
  mobile support is planned.
- Individual device identities, authenticated enrollment, and revocable access.
- User-approved remote monitoring, diagnostics, and device management.
- Future secure messaging and file sharing.
- AI assistance for monitoring, troubleshooting, and authorized operations.
- A dedicated workspace for creating, organizing, editing, and previewing
  animated image assets.
- A Security Center with role-based permissions, multi-factor authentication,
  activity logs, and emergency disconnection.

Security and user control are fundamental to the platform. Sensitive operations
require appropriate permission and confirmation; remote sessions should be
visible, logged, and easy to disconnect. The platform is not designed for hidden
surveillance or unauthorized access.

GLOBAL COMMAND AI is under active development. Some core backend, dashboard,
authentication, and desktop-agent components are present; additional features
and integrations are being developed and tested. The status table below
distinguishes implemented and tested capabilities from planned work. Unfinished
integrations are not presented as production-ready.

## Architecture

```
Dashboard (React+TS, dashboard/) ──HTTPS/REST──▶ FastAPI backend (backend/app/)
Device agent (Python, agent/)    ──WebSocket───▶  ├─ Auth: scrypt passwords, HS256 JWT, TOTP MFA
                                                   ├─ RBAC: owner / admin / viewer
                                                   ├─ Device enrollment: one-time token →
                                                   │   unique device ID + revocable device credential
                                                   ├─ Allowlisted task queue (no shell, ever)
                                                   ├─ Audit log (every admin + device event)
                                                   └─ SQLAlchemy DB (SQLite default, PostgreSQL via DATABASE_URL)
```

**Honest infrastructure substitutions on this VM:** PostgreSQL and Redis are
not installed/running here. The database layer is SQLAlchemy — set
`DATABASE_URL=postgresql+psycopg://...` for production, no code change.
Live status/task dispatch is an in-process registry behind a small interface
(`ConnectionRegistry` in `backend/app/main.py`); back it with Redis pub/sub
for multi-instance deployment. The overview API reports which is in use.

## Run it

```bash
cd ~/workspace/global-command-ai
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt   # once
cd dashboard && bun install && bun run build && cd ..                 # once
./run_backend.sh            # http://127.0.0.1:8000  (localhost only)
```

1. Open http://127.0.0.1:8000 — register the first account (it becomes the
   **owner**; registration then closes). Enable MFA in Security Center.
2. Security Center → generate a one-time **enrollment token**.
3. On the computer to manage (Windows/macOS/Linux, Python 3.10+):
   ```bash
   pip install psutil websockets
   python3 agent/agent.py --server http://127.0.0.1:8000 --enroll-token <TOKEN> --name "My PC"
   ```
   The agent prints a visible "REMOTE MANAGEMENT ACTIVE" banner, connects,
   and appears online in the dashboard with real CPU/memory/storage.
4. Run allowlisted tasks from Connected Devices; restart/shutdown require
   explicit confirmation. Emergency Disconnect terminates all sessions.

## Tests

```bash
.venv/bin/python -m pytest tests/ -q
```
13 end-to-end tests against a real backend subprocess + the real agent on
this machine (auth/MFA, RBAC denial, enrollment single-use, WebSocket
online status, real-metric task round-trips, file upload/download +
traversal confinement, power-action confirmation with agent dry-run — this
machine is never restarted — AI commands, audit log, emergency disconnect,
revocation blocks reconnect). **Result 2026-12-14: 13 passed.**

## API summary

| Route | Who | Purpose |
|---|---|---|
| POST /api/auth/register | first user / owner | create account (first = owner) |
| POST /api/auth/login | anyone | password (+TOTP if MFA on) → JWT |
| POST /api/auth/mfa/enroll, /verify | logged in | TOTP MFA setup |
| POST/GET /api/users | owner | manage accounts/roles |
| GET /api/overview | logged in | totals, online/offline, alerts, health |
| GET /api/devices?os=&status= | logged in | device inventory + live status |
| POST /api/devices/enroll-token | admin+ | one-time enrollment token |
| POST /api/devices/enroll | token holder | enroll device → ID + credential |
| POST /api/devices/{id}/tasks | admin+ | allowlisted task (confirm for power) |
| POST /api/devices/{id}/revoke, /disconnect | admin+ | revoke credential / drop session |
| POST /api/emergency/disconnect-all | owner | terminate every session |
| POST /api/ai/command | logged in | natural-language commands (see below) |
| GET /api/audit | admin+ | full audit log |
| WS /ws/agent?device_id=&token= | device | authenticated agent channel |

Allowlisted commands only: `system_info, cpu_memory, storage,
network_diagnostics, software_inventory, file_list, file_download,
file_upload` (sandbox-confined), `restart, shutdown` (confirmation required).
There is **no shell/arbitrary-command handler by design**.

AI Assistant understands e.g. "Show me all connected computers", "Show
devices currently offline", "Check available storage on my computers",
"Disconnect a device" (confirmation required). It is a rule-based parser
over real queries — it cannot bypass permissions, and it honestly reports
remote-support/notification requests as not yet implemented.

## Security notes

- Passwords: scrypt-hashed. Device/enrollment tokens: stored SHA-256-hashed,
  enrollment tokens single-use + 1h expiry, device credentials revocable.
- Set `GCA_SECRET_KEY` (long random) in production; unset = random per-process
  key (sessions die on restart). No secrets in source control.
- TLS: terminate HTTPS/WSS at a reverse proxy (or uvicorn `--ssl-keyfile/
  --ssl-certfile`) before any non-localhost exposure. Backend binds
  127.0.0.1 by default; nothing is exposed publicly by this build.
- Visible session indicator on the agent, every task logged on-device and in
  the backend audit log. Session timeout (`GCA_SESSION_TIMEOUT_SECONDS`,
  default 3600), immediate disconnect, emergency disconnect-all.
- Rate limiting on auth endpoints **is implemented + tested** (sliding
  window per IP + username; login 10/5min, register 5/hr, enroll 10/5min,
  enroll-token 20/5min, MFA verify 10/5min; HTTP 429 + Retry-After).
  Credential rotation automation, signed agent updates, and formal
  vulnerability testing are **not yet implemented** (see table).
- Production deployment (HTTPS, iPhone access): see **DEPLOY.md** —
  Dockerfile, docker-compose + Caddy + PostgreSQL, Fly.io (`fly.toml`),
  and Render (`render.yaml`) options with honest costs/limits.

## Honest status by spec phase

| Phase | Status |
|---|---|
| 1 Core infrastructure | **Implemented + tested**: FastAPI, React/TS dashboard, SQLAlchemy DB (SQLite here; PostgreSQL = config), in-process queue (Redis interface; Redis absent here), authenticated WebSockets, enrollment + unique identities, owner auth + TOTP MFA, RBAC, audit logs. HTTPS = deployment step (proxy/TLS certs), not active on localhost build. |
| 2 Remote computer management | **Partially implemented + tested**: cross-platform Python agent (Windows/macOS/Linux code paths; tested on this Linux VM only), system info, CPU/memory, storage, network diagnostics, software inventory, sandbox file up/download, restart/shutdown via OS APIs (dry-run tested; real power action untested by design), session timeout, immediate disconnect. **Not implemented**: remote desktop viewing/control, screen sharing, native installers/services. |
| 3 Mobile (Android/iOS) | **Not implemented.** Cannot be built/tested on this VM; iOS requires Apple MDM enrollment infrastructure + Apple Developer account. Dashboard lists exist and honestly show no mobile devices. |
| 4 Global communications | **Not implemented** (messaging, WebRTC voice/video, push, relays). Dashboard section states this; AI command reports it honestly. |
| 5 AI command center | **Implemented + tested** for the spec's example commands via rule-based parser over real data; confirmation for sensitive actions; no permission bypass. Not an LLM. |
| 6 Dashboard | **Implemented**: all 16 sections present; data-backed sections use real API data; Remote Desktop + Communications are honest not-yet-implemented panels. |
| 7 Security | **Partially implemented + tested**: auth, MFA, unique revocable device credentials, least-privilege RBAC, visible indicator, audit, emergency termination, rate limiting on auth endpoints. **Not yet**: TLS active (deployment step, see DEPLOY.md), credential rotation, signed updates, vuln testing. |
| 8 Testing/delivery | **Implemented for this scope**: 17 pytest tests passing (13 E2E + 4 rate-limit), this README, API summary. Native agents/installers, mobile, WebRTC tests: not applicable until built. |
