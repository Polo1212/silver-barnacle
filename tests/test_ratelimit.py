"""Rate limiting (Phase 7): unit tests for the sliding-window limiter plus a
live-server test proving auth endpoints return HTTP 429 past the limit."""
import os, subprocess, sys, time
from pathlib import Path

os.environ["NO_PROXY"] = "127.0.0.1,localhost"
os.environ["no_proxy"] = "127.0.0.1,localhost"
import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from app.ratelimit import SlidingWindowLimiter  # noqa: E402


def test_limiter_allows_up_to_max_then_blocks():
    now = [1000.0]
    limiter = SlidingWindowLimiter(clock=lambda: now[0])
    for _ in range(3):
        assert limiter.check("k", 3, 60) == 0.0
    retry = limiter.check("k", 3, 60)
    assert 0 < retry <= 60
    # a different key is unaffected
    assert limiter.check("other", 3, 60) == 0.0


def test_limiter_window_slides():
    now = [1000.0]
    limiter = SlidingWindowLimiter(clock=lambda: now[0])
    for _ in range(2):
        assert limiter.check("k", 2, 60) == 0.0
    assert limiter.check("k", 2, 60) > 0
    now[0] += 61  # oldest attempts fall out of the window
    assert limiter.check("k", 2, 60) == 0.0


BASE = "http://127.0.0.1:8792"


@pytest.fixture(scope="module")
def limited_server(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("gca-ratelimit")
    env = {**os.environ, "DATABASE_URL": f"sqlite:///{tmp}/test.db",
           "GCA_SECRET_KEY": "test-secret-not-for-production",
           "GCA_RATE_LIMIT_LOGIN": "3/300",
           "GCA_RATE_LIMIT_REGISTER": "2/3600"}
    proc = subprocess.Popen(
        [str(ROOT / ".venv/bin/python"), "-m", "uvicorn", "app.main:app",
         "--host", "127.0.0.1", "--port", "8792"],
        cwd=ROOT / "backend", env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for _ in range(60):
        try:
            if httpx.get(f"{BASE}/api/health", timeout=1).status_code == 200:
                break
        except Exception:
            time.sleep(0.5)
    else:
        raise RuntimeError("backend did not start")
    yield
    proc.terminate()
    proc.wait(timeout=10)


def test_login_endpoint_returns_429_past_limit(limited_server):
    body = {"username": "nobody", "password": "wrong-password"}
    codes = [httpx.post(f"{BASE}/api/auth/login", json=body).status_code
             for _ in range(4)]
    assert codes[:3] == [401, 401, 401]      # allowed attempts reach auth
    assert codes[3] == 429                    # 4th attempt is rate limited
    r = httpx.post(f"{BASE}/api/auth/login", json=body)
    assert r.status_code == 429
    assert int(r.headers["Retry-After"]) > 0


def test_register_endpoint_returns_429_past_limit(limited_server):
    body = {"username": "first", "password": "first-password-1"}
    assert httpx.post(f"{BASE}/api/auth/register", json=body).status_code == 200
    # registration is now closed (403) but still counts toward the limit
    assert httpx.post(f"{BASE}/api/auth/register", json=body).status_code == 403
    assert httpx.post(f"{BASE}/api/auth/register", json=body).status_code == 429
