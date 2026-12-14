#!/usr/bin/env bash
# Start the Global Command AI backend + dashboard on localhost only.
# Production: set GCA_SECRET_KEY (long random), DATABASE_URL (PostgreSQL),
# and put TLS (HTTPS) in front via a reverse proxy / uvicorn --ssl-* flags.
set -euo pipefail
cd "$(dirname "$0")/backend"
exec ../.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port "${PORT:-8000}"
