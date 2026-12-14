"""In-house sliding-window rate limiter for auth-sensitive endpoints (Phase 7).

No external dependency. Per-process state: correct for the current
single-instance deployment (the live connection registry is also in-process).
If the backend is ever scaled to multiple instances, move this state to Redis
alongside the registry.

Configuration (environment):
  GCA_RATE_LIMIT_ENABLED   "1" (default) / "0" to disable (tests only)
  GCA_TRUST_PROXY          "1" to key limits on the first X-Forwarded-For hop.
                           Set ONLY when a trusted reverse proxy (Caddy, Fly,
                           Render) is the sole ingress; otherwise clients can
                           spoof the header to evade limits.
  GCA_RATE_LIMIT_<NAME>    override a limit as "<max_attempts>/<window_seconds>",
                           e.g. GCA_RATE_LIMIT_LOGIN=5/300

Limits count every attempt (success or failure) per client IP, plus the
username where one is supplied, so credential stuffing against one account
and password spraying from one address are both bounded.
"""
import os, threading, time
from collections import defaultdict, deque

from fastapi import HTTPException, Request

# name -> (max attempts, window seconds)
DEFAULT_LIMITS = {
    "login": (10, 300),          # 10 login attempts / 5 min
    "register": (5, 3600),       # 5 registrations / hour
    "enroll": (10, 300),         # 10 device-enrollment attempts / 5 min
    "enroll_token": (20, 300),   # 20 enrollment-token creations / 5 min
    "mfa_verify": (10, 300),     # 10 MFA verifications / 5 min
}


def _limit_for(name: str) -> tuple[int, int]:
    raw = os.environ.get(f"GCA_RATE_LIMIT_{name.upper()}", "")
    if raw:
        try:
            max_attempts, window = raw.split("/", 1)
            return int(max_attempts), int(window)
        except ValueError:
            pass  # malformed override: fall back to the safe default
    return DEFAULT_LIMITS[name]


class SlidingWindowLimiter:
    """Thread-safe sliding-window counter keyed by an arbitrary string."""

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._hits: dict[str, deque] = defaultdict(deque)
        self._lock = threading.Lock()

    def check(self, key: str, max_attempts: int, window_seconds: int) -> float:
        """Record an attempt. Return 0.0 if allowed, else seconds to wait."""
        now = self._clock()
        with self._lock:
            hits = self._hits[key]
            cutoff = now - window_seconds
            while hits and hits[0] <= cutoff:
                hits.popleft()
            if len(hits) >= max_attempts:
                return max(1.0, hits[0] + window_seconds - now)
            hits.append(now)
            return 0.0

    def reset(self):
        with self._lock:
            self._hits.clear()


limiter = SlidingWindowLimiter()


def client_ip(request: Request) -> str:
    if os.environ.get("GCA_TRUST_PROXY") == "1":
        forwarded = request.headers.get("x-forwarded-for", "")
        if forwarded:
            return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def enforce(request: Request, name: str, subject: str = ""):
    """Raise HTTP 429 (with Retry-After) when the named limit is exceeded."""
    if os.environ.get("GCA_RATE_LIMIT_ENABLED", "1") == "0":
        return
    max_attempts, window = _limit_for(name)
    keys = [f"{name}:ip:{client_ip(request)}"]
    if subject:
        keys.append(f"{name}:subject:{subject.lower()}")
    for key in keys:
        retry_after = limiter.check(key, max_attempts, window)
        if retry_after:
            raise HTTPException(
                429, "rate_limited",
                headers={"Retry-After": str(int(retry_after) + 1)})
