# GLOBAL COMMAND AI — production image.
# Stage 1 builds the React+TS dashboard with bun; stage 2 is a slim Python
# runtime serving the FastAPI backend + built dashboard on 0.0.0.0:$PORT.
# TLS is terminated by the platform / reverse proxy in front (Fly, Render,
# or Caddy in docker-compose.yml) — never expose this port directly.

# ---------- stage 1: dashboard build ----------
FROM oven/bun:1 AS dashboard-build
WORKDIR /build/dashboard
COPY dashboard/package.json dashboard/bun.lock ./
RUN bun install --frozen-lockfile
COPY dashboard/index.html dashboard/build.ts dashboard/tsconfig.json ./
COPY dashboard/src ./src
RUN bun run build

# ---------- stage 2: backend runtime ----------
FROM python:3.12-slim AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8000

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Layout must match backend/app/main.py: dashboard dist is resolved as
# <repo>/dashboard/dist relative to backend/app/.
COPY backend ./backend
COPY agent ./agent
COPY --from=dashboard-build /build/dashboard/dist ./dashboard/dist

# SQLite default lives here if DATABASE_URL points at /data (Fly volume).
# With PostgreSQL (compose/Render) /data is simply unused.
RUN useradd --system --home /app --shell /usr/sbin/nologin gca \
    && mkdir -p /data \
    && chown -R gca:gca /app /data
USER gca

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import os,urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\",\"8000\")}/api/health', timeout=4)"

WORKDIR /app/backend
# --proxy-headers: trust X-Forwarded-* from the platform/proxy in front.
# GCA_TRUST_PROXY=1 (set by compose/fly/render configs) does the same for
# rate-limit client IPs. Only run this image behind a trusted proxy.
CMD ["sh", "-c", "exec python -m uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000} --proxy-headers --forwarded-allow-ips=*"]
