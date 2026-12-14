"""GLOBAL COMMAND AI — core backend (Phase 1 + task dispatch + AI command parsing).

Real functioning software: owner auth + TOTP MFA, RBAC, device enrollment with
per-device revocable credentials, authenticated agent WebSockets, allowlisted
task queue, audit log, emergency disconnect. Binds localhost by default.

Storage: SQLite via SQLAlchemy by default; set DATABASE_URL to a PostgreSQL
URL for production (no code change). Live status/queue: in-process registry
behind the ConnectionRegistry interface (Redis not present on this VM; swap
the registry implementation for Redis in multi-instance deployments).
"""
import asyncio, json, os, re, time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from sqlalchemy.orm import Session

from . import ratelimit, security
from .models import AuditLog, Device, EnrollmentToken, Task, User, get_db, init_db, DATABASE_URL

VERSION = "1.0.0"
START_TIME = time.time()
SESSION_TIMEOUT = int(os.environ.get("GCA_SESSION_TIMEOUT_SECONDS", "3600"))
ALLOWLIST = {"system_info", "cpu_memory", "storage", "network_diagnostics",
             "software_inventory", "file_list", "file_download", "file_upload",
             "restart", "shutdown"}
CONFIRM_REQUIRED = {"restart", "shutdown"}
ROLE_RANK = {"viewer": 1, "admin": 2, "owner": 3}

app = FastAPI(title="Global Command AI", version=VERSION)


# ---------------- live connection registry (Redis-substitutable interface) ----
class ConnectionRegistry:
    """Tracks live agent WebSockets + pending task futures.

    In-process implementation. For multi-instance production, back this with
    Redis pub/sub + a shared task queue; the interface stays the same.
    """
    def __init__(self):
        self.agents: dict[str, WebSocket] = {}
        self.connected_at: dict[str, float] = {}
        self.pending: dict[str, asyncio.Future] = {}

    def online(self, device_id: str) -> bool:
        return device_id in self.agents

    def online_ids(self):
        return set(self.agents.keys())

registry = ConnectionRegistry()


def audit(db: Session, actor: str, action: str, target: str = "", detail: str = ""):
    db.add(AuditLog(actor=actor, action=action, target=target, detail=detail[:2000]))
    db.commit()


# ---------------- auth helpers -------------------------------------------------
def current_user(authorization: str = Header(default=""), db: Session = Depends(get_db)) -> User:
    token = authorization.removeprefix("Bearer ").strip()
    data = security.decode_token(token) if token else None
    if not data:
        raise HTTPException(401, "invalid_or_expired_token")
    user = db.query(User).filter_by(username=data["sub"]).first()
    if not user:
        raise HTTPException(401, "unknown_user")
    return user

def require(role: str):
    def dep(user: User = Depends(current_user)) -> User:
        if ROLE_RANK.get(user.role, 0) < ROLE_RANK[role]:
            raise HTTPException(403, f"requires_{role}_role")
        return user
    return dep


class Credentials(BaseModel):
    username: str
    password: str
    totp: str | None = None

class CreateUser(BaseModel):
    username: str
    password: str
    role: str = "viewer"

class EnrollRequest(BaseModel):
    enrollment_token: str
    name: str
    hostname: str = ""
    os: str = "unknown"
    platform_info: dict = {}

class TaskRequest(BaseModel):
    command: str
    params: dict = {}
    confirm: bool = False

class AiCommand(BaseModel):
    text: str
    confirm: bool = False


def user_out(u: User):
    return {"username": u.username, "role": u.role, "mfa_enabled": bool(u.mfa_enabled)}

def device_out(d: Device):
    return {"id": d.id, "name": d.name, "hostname": d.hostname, "os": d.os,
            "status": "revoked" if d.revoked else ("online" if registry.online(d.id) else "offline"),
            "revoked": bool(d.revoked),
            "last_seen": d.last_seen.isoformat() if d.last_seen else None,
            "created_at": d.created_at.isoformat() if d.created_at else None,
            "platform_info": json.loads(d.platform_info or "{}"),
            "last_metrics": json.loads(d.last_metrics or "{}")}

def task_out(t: Task):
    return {"id": t.id, "device_id": t.device_id, "command": t.command,
            "params": json.loads(t.params or "{}"), "status": t.status,
            "result": json.loads(t.result or "{}"), "requested_by": t.requested_by,
            "created_at": t.created_at.isoformat() if t.created_at else None,
            "completed_at": t.completed_at.isoformat() if t.completed_at else None}


# ---------------- auth routes --------------------------------------------------
@app.on_event("startup")
def startup():
    init_db()

@app.post("/api/auth/register")
def register(body: Credentials, request: Request, db: Session = Depends(get_db),
             authorization: str = Header(default="")):
    ratelimit.enforce(request, "register", body.username)
    existing = db.query(User).count()
    if existing > 0:
        # Only an authenticated owner may create further accounts here.
        token = authorization.removeprefix("Bearer ").strip()
        data = security.decode_token(token) if token else None
        caller = db.query(User).filter_by(username=data["sub"]).first() if data else None
        if not caller or caller.role != "owner":
            raise HTTPException(403, "registration_closed_owner_must_create_accounts")
        role = "viewer"
    else:
        role = "owner"  # first account is the owner/administrator
    if len(body.password) < 10:
        raise HTTPException(400, "password_must_be_at_least_10_characters")
    if db.query(User).filter_by(username=body.username).first():
        raise HTTPException(409, "username_taken")
    user = User(username=body.username, password_hash=security.hash_password(body.password), role=role)
    db.add(user); db.commit()
    audit(db, body.username, "user_registered", body.username, f"role={role}")
    return {"user": user_out(user), "access_token": security.create_token(user.username, user.role)}

@app.post("/api/auth/login")
def login(body: Credentials, request: Request, db: Session = Depends(get_db)):
    ratelimit.enforce(request, "login", body.username)
    user = db.query(User).filter_by(username=body.username).first()
    if not user or not security.verify_password(body.password, user.password_hash):
        audit(db, body.username, "login_failed", body.username, "bad credentials")
        raise HTTPException(401, "invalid_credentials")
    if user.mfa_enabled:
        if not body.totp:
            raise HTTPException(401, "mfa_required")
        if not security.verify_totp(user.mfa_secret, body.totp):
            audit(db, body.username, "login_failed", body.username, "bad totp")
            raise HTTPException(401, "invalid_totp")
    audit(db, user.username, "login", user.username, f"role={user.role}")
    return {"access_token": security.create_token(user.username, user.role),
            "token_type": "bearer", "user": user_out(user)}

@app.get("/api/me")
def me(user: User = Depends(current_user)):
    return user_out(user)

@app.post("/api/auth/mfa/enroll")
def mfa_enroll(user: User = Depends(current_user), db: Session = Depends(get_db)):
    secret = security.new_totp_secret()
    user.mfa_secret = secret
    db.commit()
    audit(db, user.username, "mfa_enrollment_started", user.username)
    return {"secret": secret, "otpauth_uri": security.totp_uri(secret, user.username)}

@app.post("/api/auth/mfa/verify")
def mfa_verify(body: dict, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    ratelimit.enforce(request, "mfa_verify", user.username)
    if not user.mfa_secret or not security.verify_totp(user.mfa_secret, body.get("code", "")):
        raise HTTPException(400, "invalid_totp")
    user.mfa_enabled = True
    db.commit()
    audit(db, user.username, "mfa_enabled", user.username)
    return {"mfa_enabled": True}

@app.post("/api/users")
def create_user(body: CreateUser, caller: User = Depends(require("owner")), db: Session = Depends(get_db)):
    if body.role not in ROLE_RANK:
        raise HTTPException(400, "invalid_role")
    if len(body.password) < 10:
        raise HTTPException(400, "password_must_be_at_least_10_characters")
    if db.query(User).filter_by(username=body.username).first():
        raise HTTPException(409, "username_taken")
    user = User(username=body.username, password_hash=security.hash_password(body.password), role=body.role)
    db.add(user); db.commit()
    audit(db, caller.username, "user_created", body.username, f"role={body.role}")
    return user_out(user)

@app.get("/api/users")
def list_users(caller: User = Depends(require("owner")), db: Session = Depends(get_db)):
    return [user_out(u) for u in db.query(User).all()]


# ---------------- devices ------------------------------------------------------
@app.post("/api/devices/enroll-token")
def enroll_token(request: Request, caller: User = Depends(require("admin")), db: Session = Depends(get_db)):
    ratelimit.enforce(request, "enroll_token", caller.username)
    token = security.new_token()
    expires = datetime.now(timezone.utc) + timedelta(hours=1)
    db.add(EnrollmentToken(token_hash=security.hash_token(token),
                           created_by=caller.username, expires_at=expires))
    db.commit()
    audit(db, caller.username, "enrollment_token_created", "", "expires in 1h, single use")
    return {"enrollment_token": token, "expires_at": expires.isoformat()}

@app.post("/api/devices/enroll")
def enroll(body: EnrollRequest, request: Request, db: Session = Depends(get_db)):
    ratelimit.enforce(request, "enroll", body.name)
    rec = db.query(EnrollmentToken).filter_by(token_hash=security.hash_token(body.enrollment_token)).first()
    now = datetime.now(timezone.utc)
    exp = rec.expires_at if rec else None
    if exp is not None and exp.tzinfo is None:
        exp = exp.replace(tzinfo=timezone.utc)
    if not rec or rec.used or (exp and exp < now):
        audit(db, "device-enrollment", "enrollment_rejected", body.name, "invalid/used/expired token")
        raise HTTPException(401, "invalid_enrollment_token")
    rec.used = True
    device_token = security.new_token()
    os_name = body.os if body.os in {"windows", "macos", "linux", "android", "ios"} else "unknown"
    device = Device(name=body.name, hostname=body.hostname, os=os_name,
                    platform_info=json.dumps(body.platform_info),
                    token_hash=security.hash_token(device_token))
    db.add(device); db.commit(); db.refresh(device)
    audit(db, "device-enrollment", "device_enrolled", device.id, f"{body.name} ({os_name})")
    return {"device_id": device.id, "device_token": device_token}

@app.get("/api/devices")
def list_devices(os: str | None = None, status: str | None = None,
                 user: User = Depends(current_user), db: Session = Depends(get_db)):
    q = db.query(Device)
    if os:
        q = q.filter(Device.os == os)
    devices = [device_out(d) for d in q.order_by(Device.created_at).all()]
    if status:
        devices = [d for d in devices if d["status"] == status]
    return devices

@app.post("/api/devices/{device_id}/revoke")
async def revoke(device_id: str, caller: User = Depends(require("admin")), db: Session = Depends(get_db)):
    device = db.get(Device, device_id)
    if not device:
        raise HTTPException(404, "device_not_found")
    device.revoked = True
    db.commit()
    ws = registry.agents.pop(device_id, None)
    if ws:
        try: await ws.close(code=4403)
        except Exception: pass
    audit(db, caller.username, "device_revoked", device_id, device.name)
    return {"revoked": True, "device_id": device_id}

@app.post("/api/devices/{device_id}/disconnect")
async def disconnect(device_id: str, caller: User = Depends(require("admin")), db: Session = Depends(get_db)):
    ws = registry.agents.pop(device_id, None)
    if ws:
        try: await ws.close(code=4400)
        except Exception: pass
    audit(db, caller.username, "device_disconnected", device_id, "immediate disconnect by admin")
    return {"disconnected": bool(ws), "device_id": device_id}

@app.post("/api/emergency/disconnect-all")
async def emergency(caller: User = Depends(require("owner")), db: Session = Depends(get_db)):
    count = 0
    for device_id, ws in list(registry.agents.items()):
        registry.agents.pop(device_id, None)
        try: await ws.close(code=4400)
        except Exception: pass
        count += 1
    audit(db, caller.username, "emergency_disconnect_all", "", f"{count} session(s) terminated")
    return {"disconnected": count}


# ---------------- tasks --------------------------------------------------------
async def dispatch_task(db: Session, device: Device, command: str, params: dict,
                        requested_by: str, wait_seconds: float = 20.0) -> Task:
    task = Task(device_id=device.id, command=command, params=json.dumps(params),
                requested_by=requested_by)
    db.add(task); db.commit(); db.refresh(task)
    ws = registry.agents.get(device.id)
    if not ws:
        task.status = "failed"
        task.result = json.dumps({"error": "device_offline"})
        task.completed_at = datetime.now(timezone.utc)
        db.commit()
        return task
    fut = asyncio.get_running_loop().create_future()
    registry.pending[task.id] = fut
    task.status = "sent"; db.commit()
    await ws.send_json({"type": "task", "task_id": task.id, "command": command, "params": params})
    try:
        msg = await asyncio.wait_for(fut, timeout=wait_seconds)
        task.status = msg.get("status", "completed")
        task.result = json.dumps(msg.get("result", {}))
    except asyncio.TimeoutError:
        task.status = "failed"
        task.result = json.dumps({"error": "task_timeout"})
    finally:
        registry.pending.pop(task.id, None)
        task.completed_at = datetime.now(timezone.utc)
        db.commit()
    return task

@app.post("/api/devices/{device_id}/tasks")
async def create_task(device_id: str, body: TaskRequest,
                      caller: User = Depends(require("admin")), db: Session = Depends(get_db)):
    if body.command not in ALLOWLIST:
        audit(db, caller.username, "task_rejected_not_allowlisted", device_id, body.command)
        raise HTTPException(400, f"command_not_allowlisted:{body.command}")
    if body.command in CONFIRM_REQUIRED and not body.confirm:
        raise HTTPException(400, "confirmation_required_for_power_action")
    device = db.get(Device, device_id)
    if not device:
        raise HTTPException(404, "device_not_found")
    if device.revoked:
        raise HTTPException(403, "device_revoked")
    audit(db, caller.username, "task_dispatched", device_id, body.command)
    task = await dispatch_task(db, device, body.command, body.params, caller.username)
    audit(db, caller.username, "task_finished", device_id, f"{body.command}:{task.status}")
    return task_out(task)

@app.get("/api/tasks")
def list_tasks(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return [task_out(t) for t in db.query(Task).order_by(Task.created_at.desc()).limit(100).all()]

@app.get("/api/tasks/{task_id}")
def get_task(task_id: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    task = db.get(Task, task_id)
    if not task:
        raise HTTPException(404, "task_not_found")
    return task_out(task)


# ---------------- overview / audit --------------------------------------------
@app.get("/api/overview")
def overview(user: User = Depends(current_user), db: Session = Depends(get_db)):
    devices = db.query(Device).all()
    online = sum(1 for d in devices if registry.online(d.id) and not d.revoked)
    by_os = {k: 0 for k in ("windows", "macos", "linux", "android", "ios", "unknown")}
    for d in devices:
        by_os[d.os if d.os in by_os else "unknown"] += 1
    alerts = db.query(AuditLog).filter(
        AuditLog.action.in_(["login_failed", "enrollment_rejected", "task_rejected_not_allowlisted"])
    ).count()
    return {"total_devices": len(devices), "online_devices": online,
            "offline_devices": len(devices) - online,
            "active_sessions": len(registry.agents),
            "security_alerts": alerts, "by_os": by_os,
            "system_health": {"status": "ok", "uptime_seconds": int(time.time() - START_TIME),
                              "backend_version": VERSION,
                              "database": "postgresql" if DATABASE_URL.startswith("postgres") else "sqlite",
                              "queue": "in-process (Redis interface; Redis not running on this host)"}}

@app.get("/api/audit")
def audit_list(caller: User = Depends(require("admin")), db: Session = Depends(get_db)):
    rows = db.query(AuditLog).order_by(AuditLog.id.desc()).limit(200).all()
    return [{"id": r.id, "actor": r.actor, "action": r.action, "target": r.target,
             "detail": r.detail,
             "created_at": r.created_at.isoformat() if r.created_at else None} for r in rows]


# ---------------- AI command center (rule-based parser, real queries) ---------
@app.post("/api/ai/command")
async def ai_command(body: AiCommand, caller: User = Depends(current_user),
                     db: Session = Depends(get_db)):
    text = body.text.strip().lower()
    devices = db.query(Device).all()
    outs = [device_out(d) for d in devices]
    audit(db, caller.username, "ai_command", "", body.text[:200])

    if re.search(r"(show|list).*(connected|online)", text) or "all connected computers" in text:
        online = [d for d in outs if d["status"] == "online"]
        return {"action": "list_online", "message": f"{len(online)} device(s) connected.",
                "data": online}
    if "offline" in text:
        offline = [d for d in outs if d["status"] == "offline"]
        return {"action": "list_offline", "message": f"{len(offline)} device(s) offline.",
                "data": offline}
    if "storage" in text:
        if ROLE_RANK[caller.role] < ROLE_RANK["admin"]:
            raise HTTPException(403, "requires_admin_role")
        results = []
        for d in devices:
            if registry.online(d.id) and not d.revoked:
                task = await dispatch_task(db, d, "storage", {}, caller.username)
                results.append({"device": d.name, "status": task.status,
                                "result": json.loads(task.result or "{}")})
        return {"action": "check_storage",
                "message": f"Storage checked on {len(results)} online device(s).", "data": results}
    if "disconnect" in text:
        if ROLE_RANK[caller.role] < ROLE_RANK["admin"]:
            raise HTTPException(403, "requires_admin_role")
        if not body.confirm:
            return {"action": "disconnect_all", "requires_confirmation": True,
                    "message": f"Disconnect all {len(registry.agents)} active session(s)? Confirm to proceed.",
                    "data": {"active_sessions": len(registry.agents)}}
        count = 0
        for device_id, ws in list(registry.agents.items()):
            registry.agents.pop(device_id, None)
            try: await ws.close(code=4400)
            except Exception: pass
            count += 1
        audit(db, caller.username, "ai_disconnect_all", "", f"{count} session(s)")
        return {"action": "disconnect_all", "message": f"Disconnected {count} session(s).", "data": {}}
    if "remote support" in text or "remote session" in text or "remote desktop" in text:
        return {"action": "remote_support", "requires_confirmation": True,
                "message": ("Remote desktop viewing/control is not yet implemented in this build "
                            "(Phase 2 native protocol integration pending). No session was started."),
                "data": {"online_devices": [d["name"] for d in outs if d["status"] == "online"]}}
    if "notification" in text or "notify" in text:
        return {"action": "notify",
                "message": ("Push notifications are not yet implemented (Phase 4). "
                            "No notification was sent."),
                "data": {"enrolled_devices": len(outs)}}
    if re.search(r"(show|list).*(device|computer)", text):
        return {"action": "list_devices", "message": f"{len(outs)} enrolled device(s).", "data": outs}
    return {"action": "unknown",
            "message": ("I can: show connected/offline devices, check storage on online computers, "
                        "or disconnect sessions (with confirmation). Remote support and notifications "
                        "are not yet implemented."),
            "data": {}}


# ---------------- agent WebSocket ----------------------------------------------
@app.websocket("/ws/agent")
async def agent_ws(ws: WebSocket, device_id: str = "", token: str = ""):
    db = next(get_db())
    device = db.get(Device, device_id) if device_id else None
    if (not device or device.revoked
            or not token or security.hash_token(token) != device.token_hash):
        await ws.close(code=4401)
        audit(db, "agent-ws", "agent_connection_rejected", device_id, "bad/revoked credentials")
        db.close()
        return
    await ws.accept()
    registry.agents[device_id] = ws
    registry.connected_at[device_id] = time.time()
    device.last_seen = datetime.now(timezone.utc)
    db.commit()
    audit(db, f"device:{device.name}", "agent_connected", device_id, device.os)
    try:
        while True:
            if time.time() - registry.connected_at.get(device_id, 0) > SESSION_TIMEOUT:
                audit(db, f"device:{device.name}", "session_timeout", device_id, "")
                await ws.close(code=4408)
                break
            msg = await asyncio.wait_for(ws.receive_json(), timeout=30)
            mtype = msg.get("type")
            if mtype == "heartbeat":
                device.last_seen = datetime.now(timezone.utc)
                device.last_metrics = json.dumps(msg.get("metrics", {}))
                db.commit()
                await ws.send_json({"type": "heartbeat_ack"})
            elif mtype == "result":
                fut = registry.pending.get(msg.get("task_id"))
                if fut and not fut.done():
                    fut.set_result(msg)
    except (WebSocketDisconnect, asyncio.TimeoutError, RuntimeError):
        pass
    finally:
        if registry.agents.get(device_id) is ws:
            registry.agents.pop(device_id, None)
        registry.connected_at.pop(device_id, None)
        device.last_seen = datetime.now(timezone.utc)
        db.commit()
        audit(db, f"device:{device.name}", "agent_disconnected", device_id, "")
        db.close()


@app.get("/api/health")
def health():
    return {"status": "ok", "version": VERSION, "uptime_seconds": int(time.time() - START_TIME)}


# ---------------- dashboard static serving -------------------------------------
DASHBOARD_DIST = Path(__file__).resolve().parents[2] / "dashboard" / "dist"
if DASHBOARD_DIST.is_dir():
    app.mount("/static", StaticFiles(directory=str(DASHBOARD_DIST)), name="static")

    @app.get("/")
    def index():
        return FileResponse(str(DASHBOARD_DIST / "index.html"))
else:
    @app.get("/")
    def index_missing():
        return JSONResponse({"service": "Global Command AI backend", "version": VERSION,
                             "dashboard": "not built yet — run: cd dashboard && bun install && bun run build"})
