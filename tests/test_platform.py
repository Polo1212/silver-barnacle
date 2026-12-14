"""End-to-end tests: real backend subprocess + real agent logic on this machine.
Power actions run in agent dry-run mode — this machine is never restarted."""
import asyncio, base64, os, subprocess, sys, threading, time
from pathlib import Path

os.environ["NO_PROXY"] = "127.0.0.1,localhost"
os.environ["no_proxy"] = "127.0.0.1,localhost"
import httpx
import pyotp
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "agent"))
from agent import Agent  # noqa: E402

BASE = "http://127.0.0.1:8791"
OWNER = {"username": "owner", "password": "owner-password-123"}


@pytest.fixture(scope="module")
def server(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("gca")
    env = {**os.environ, "DATABASE_URL": f"sqlite:///{tmp}/test.db",
           "GCA_SECRET_KEY": "test-secret-not-for-production"}
    proc = subprocess.Popen(
        [str(ROOT / ".venv/bin/python"), "-m", "uvicorn", "app.main:app",
         "--host", "127.0.0.1", "--port", "8791"],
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
    yield tmp
    proc.terminate()
    proc.wait(timeout=10)


@pytest.fixture(scope="module")
def owner_token(server):
    r = httpx.post(f"{BASE}/api/auth/register", json=OWNER)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


def auth(token): return {"Authorization": f"Bearer {token}"}


def test_health_and_first_user_is_owner(server, owner_token):
    assert httpx.get(f"{BASE}/api/health").json()["status"] == "ok"
    me = httpx.get(f"{BASE}/api/me", headers=auth(owner_token)).json()
    assert me == {"username": "owner", "role": "owner", "mfa_enabled": False}


def test_login_wrong_password_rejected(server, owner_token):
    r = httpx.post(f"{BASE}/api/auth/login",
                   json={"username": "owner", "password": "wrong-password"})
    assert r.status_code == 401


def test_mfa_enroll_and_login(server, owner_token):
    r = httpx.post(f"{BASE}/api/auth/mfa/enroll", headers=auth(owner_token))
    secret = r.json()["secret"]
    code = pyotp.TOTP(secret).now()
    r = httpx.post(f"{BASE}/api/auth/mfa/verify", json={"code": code},
                   headers=auth(owner_token))
    assert r.json()["mfa_enabled"] is True
    # login without TOTP now refused; with TOTP succeeds
    r = httpx.post(f"{BASE}/api/auth/login", json=OWNER)
    assert r.status_code == 401 and r.json()["detail"] == "mfa_required"
    r = httpx.post(f"{BASE}/api/auth/login",
                   json={**OWNER, "totp": pyotp.TOTP(secret).now()})
    assert r.status_code == 200 and r.json()["access_token"]


def test_viewer_permissions_denied(server, owner_token):
    httpx.post(f"{BASE}/api/users", headers=auth(owner_token),
               json={"username": "viewer1", "password": "viewer-password-1", "role": "viewer"})
    token = httpx.post(f"{BASE}/api/auth/login",
                       json={"username": "viewer1", "password": "viewer-password-1"}
                       ).json()["access_token"]
    assert httpx.get(f"{BASE}/api/devices", headers=auth(token)).status_code == 200
    assert httpx.post(f"{BASE}/api/devices/enroll-token",
                      headers=auth(token)).status_code == 403
    assert httpx.get(f"{BASE}/api/audit", headers=auth(token)).status_code == 403
    assert httpx.post(f"{BASE}/api/emergency/disconnect-all",
                      headers=auth(token)).status_code == 403


@pytest.fixture(scope="module")
def enrolled_agent(server, owner_token, tmp_path_factory):
    """Real agent enrolled + connected over WebSocket in a thread."""
    tmp = tmp_path_factory.mktemp("agent")
    token = httpx.post(f"{BASE}/api/devices/enroll-token",
                       headers=auth(owner_token)).json()["enrollment_token"]
    agent = Agent(BASE, tmp / "sandbox", dry_run_power=True)
    data = agent.enroll(token, "test-machine")
    thread = threading.Thread(
        target=lambda: asyncio.run(agent.run(heartbeat_seconds=1.0)), daemon=True)
    thread.start()
    for _ in range(40):
        devices = httpx.get(f"{BASE}/api/devices", headers=auth(owner_token)).json()
        mine = [d for d in devices if d["id"] == data["device_id"]]
        if mine and mine[0]["status"] == "online":
            break
        time.sleep(0.25)
    return agent, data["device_id"]


def test_enrollment_and_online_status(server, owner_token, enrolled_agent):
    agent, device_id = enrolled_agent
    devices = httpx.get(f"{BASE}/api/devices", headers=auth(owner_token)).json()
    mine = [d for d in devices if d["id"] == device_id][0]
    assert mine["status"] == "online" and mine["os"] == "linux"
    overview = httpx.get(f"{BASE}/api/overview", headers=auth(owner_token)).json()
    assert overview["online_devices"] >= 1 and overview["total_devices"] >= 1


def test_enrollment_token_single_use(server, owner_token):
    token = httpx.post(f"{BASE}/api/devices/enroll-token",
                       headers=auth(owner_token)).json()["enrollment_token"]
    body = {"enrollment_token": token, "name": "once", "os": "linux"}
    assert httpx.post(f"{BASE}/api/devices/enroll", json=body).status_code == 200
    assert httpx.post(f"{BASE}/api/devices/enroll", json=body).status_code == 401


def run_task(owner_token, device_id, command, params=None, confirm=False):
    r = httpx.post(f"{BASE}/api/devices/{device_id}/tasks", headers=auth(owner_token),
                   json={"command": command, "params": params or {}, "confirm": confirm},
                   timeout=30)
    return r


def test_allowlisted_task_round_trip_real_metrics(server, owner_token, enrolled_agent):
    _, device_id = enrolled_agent
    r = run_task(owner_token, device_id, "cpu_memory")
    assert r.status_code == 200, r.text
    task = r.json()
    assert task["status"] == "completed"
    assert task["result"]["memory_total_bytes"] > 0  # real RAM of this machine
    r = run_task(owner_token, device_id, "storage")
    assert r.json()["result"]["partitions"], "real partitions expected"
    r = run_task(owner_token, device_id, "system_info")
    assert r.json()["result"]["hostname"]


def test_non_allowlisted_command_rejected(server, owner_token, enrolled_agent):
    _, device_id = enrolled_agent
    r = run_task(owner_token, device_id, "shell_exec", {"cmd": "id"})
    assert r.status_code == 400


def test_file_upload_download_round_trip(server, owner_token, enrolled_agent):
    _, device_id = enrolled_agent
    payload = b"global-command-ai file transfer test"
    r = run_task(owner_token, device_id, "file_upload",
                 {"filename": "hello.txt",
                  "content_base64": base64.b64encode(payload).decode()})
    assert r.json()["status"] == "completed"
    r = run_task(owner_token, device_id, "file_list")
    assert any(f["name"] == "hello.txt" for f in r.json()["result"]["files"])
    r = run_task(owner_token, device_id, "file_download", {"filename": "hello.txt"})
    assert base64.b64decode(r.json()["result"]["content_base64"]) == payload
    # traversal attempt is confined to sandbox basename
    r = run_task(owner_token, device_id, "file_download",
                 {"filename": "../../etc/passwd"})
    assert r.json()["status"] == "failed"


def test_power_action_requires_confirmation_and_dry_runs(server, owner_token, enrolled_agent):
    _, device_id = enrolled_agent
    r = run_task(owner_token, device_id, "restart")  # no confirm
    assert r.status_code == 400
    r = run_task(owner_token, device_id, "restart", confirm=True)
    task = r.json()
    assert task["status"] == "completed" and task["result"]["dry_run"] is True


def test_ai_commands(server, owner_token, enrolled_agent):
    r = httpx.post(f"{BASE}/api/ai/command", headers=auth(owner_token),
                   json={"text": "Show me all connected computers"})
    assert r.json()["action"] == "list_online" and len(r.json()["data"]) >= 1
    r = httpx.post(f"{BASE}/api/ai/command", headers=auth(owner_token),
                   json={"text": "Show devices currently offline"})
    assert r.json()["action"] == "list_offline"
    r = httpx.post(f"{BASE}/api/ai/command", headers=auth(owner_token), timeout=30,
                   json={"text": "Check available storage on my computers"})
    assert r.json()["action"] == "check_storage" and r.json()["data"]
    r = httpx.post(f"{BASE}/api/ai/command", headers=auth(owner_token),
                   json={"text": "Disconnect a device"})
    assert r.json()["requires_confirmation"] is True


def test_audit_log_records_actions(server, owner_token, enrolled_agent):
    rows = httpx.get(f"{BASE}/api/audit", headers=auth(owner_token)).json()
    actions = {r["action"] for r in rows}
    assert {"login", "device_enrolled", "task_dispatched", "mfa_enabled"} <= actions


def test_emergency_disconnect_and_revocation(server, owner_token, enrolled_agent):
    agent, device_id = enrolled_agent
    r = httpx.post(f"{BASE}/api/emergency/disconnect-all", headers=auth(owner_token))
    assert r.json()["disconnected"] >= 1
    time.sleep(0.5)
    devices = httpx.get(f"{BASE}/api/devices", headers=auth(owner_token)).json()
    assert [d for d in devices if d["id"] == device_id][0]["status"] == "offline"
    # revoke: device can never reconnect with its credential
    r = httpx.post(f"{BASE}/api/devices/{device_id}/revoke", headers=auth(owner_token))
    assert r.json()["revoked"] is True
    with pytest.raises(Exception):
        asyncio.run(asyncio.wait_for(agent.run(heartbeat_seconds=1.0), timeout=5))
    devices = httpx.get(f"{BASE}/api/devices", headers=auth(owner_token)).json()
    assert [d for d in devices if d["id"] == device_id][0]["status"] == "revoked"
