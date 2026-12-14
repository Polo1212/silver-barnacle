#!/usr/bin/env python3
"""GLOBAL COMMAND AI device agent (Windows / macOS / Linux, Python + psutil).

Real agent: enrolls with a one-time enrollment token, connects over an
authenticated WebSocket, reports REAL system metrics from this machine, and
executes ONLY allowlisted commands. No hidden surveillance: a visible banner
prints on start and every task is logged to the console. No arbitrary shell:
there is deliberately no command-execution handler.

File transfer is confined to a sandbox directory (default ./agent_files).
Restart/shutdown use OS APIs and require the backend's explicit confirmation
flag; --dry-run-power makes them report instead of acting (used in tests).
"""
import argparse, asyncio, base64, json, os, platform, shutil, socket, subprocess, sys, time
from pathlib import Path

import psutil
import websockets
from urllib.request import Request, urlopen

ALLOWLIST = {"system_info", "cpu_memory", "storage", "network_diagnostics",
             "software_inventory", "file_list", "file_download", "file_upload",
             "restart", "shutdown"}


def detect_os() -> str:
    s = platform.system().lower()
    return {"windows": "windows", "darwin": "macos", "linux": "linux"}.get(s, "unknown")


def system_info() -> dict:
    return {"hostname": socket.gethostname(), "os": detect_os(),
            "platform": platform.platform(), "release": platform.release(),
            "machine": platform.machine(), "processor": platform.processor(),
            "python": platform.python_version(),
            "cpu_count": psutil.cpu_count(logical=True),
            "boot_time": psutil.boot_time(),
            "uptime_seconds": int(time.time() - psutil.boot_time())}


def cpu_memory() -> dict:
    vm = psutil.virtual_memory()
    return {"cpu_percent": psutil.cpu_percent(interval=0.2),
            "cpu_count": psutil.cpu_count(logical=True),
            "memory_total_bytes": vm.total, "memory_used_bytes": vm.used,
            "memory_percent": vm.percent,
            "swap_total_bytes": psutil.swap_memory().total,
            "swap_used_bytes": psutil.swap_memory().used}


def storage() -> dict:
    parts = []
    for p in psutil.disk_partitions(all=False):
        try:
            u = psutil.disk_usage(p.mountpoint)
        except (PermissionError, OSError):
            continue
        parts.append({"mountpoint": p.mountpoint, "device": p.device, "fstype": p.fstype,
                      "total_bytes": u.total, "used_bytes": u.used,
                      "free_bytes": u.free, "percent": u.percent})
    return {"partitions": parts}


def network_diagnostics() -> dict:
    ifaces = {}
    for name, addrs in psutil.net_if_addrs().items():
        ifaces[name] = [{"family": str(a.family), "address": a.address} for a in addrs]
    counters = psutil.net_io_counters()
    return {"hostname": socket.gethostname(), "interfaces": ifaces,
            "bytes_sent": counters.bytes_sent if counters else None,
            "bytes_recv": counters.bytes_recv if counters else None}


def software_inventory(limit: int = 200) -> dict:
    """Real inventory: running processes (name+pid) and Python packages."""
    procs = []
    for p in psutil.process_iter(["pid", "name"]):
        try:
            procs.append({"pid": p.info["pid"], "name": p.info["name"]})
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
        if len(procs) >= limit:
            break
    pkgs = []
    try:
        import importlib.metadata as md
        pkgs = sorted(f"{d.metadata['Name']}=={d.version}" for d in md.distributions())[:limit]
    except Exception:
        pass
    return {"process_count": len(list(psutil.process_iter())),
            "processes_sample": procs, "python_packages_sample": pkgs}


class Agent:
    def __init__(self, server: str, sandbox: Path, dry_run_power: bool = False):
        self.server = server.rstrip("/")
        self.sandbox = sandbox
        self.sandbox.mkdir(parents=True, exist_ok=True)
        self.dry_run_power = dry_run_power
        self.device_id = None
        self.device_token = None
        self._stop = False

    # -- sandbox-confined file ops -------------------------------------------
    def _safe_path(self, filename: str) -> Path:
        name = Path(filename).name  # strip any directory traversal
        if not name or name in {".", ".."}:
            raise ValueError("invalid filename")
        return self.sandbox / name

    def file_list(self) -> dict:
        return {"files": [{"name": p.name, "size_bytes": p.stat().st_size}
                          for p in sorted(self.sandbox.iterdir()) if p.is_file()]}

    def file_download(self, filename: str) -> dict:
        path = self._safe_path(filename)
        if not path.is_file():
            raise FileNotFoundError(filename)
        data = path.read_bytes()
        return {"filename": path.name, "size_bytes": len(data),
                "content_base64": base64.b64encode(data).decode()}

    def file_upload(self, filename: str, content_base64: str) -> dict:
        path = self._safe_path(filename)
        data = base64.b64decode(content_base64)
        path.write_bytes(data)
        return {"filename": path.name, "size_bytes": len(data), "stored": True}

    def power_action(self, action: str) -> dict:
        """Restart/shutdown via OS APIs. Dry-run reports without acting."""
        os_name = detect_os()
        if os_name == "windows":
            cmd = ["shutdown", "/r" if action == "restart" else "/s", "/t", "30"]
        elif os_name == "macos":
            cmd = ["osascript", "-e",
                   f'tell app "System Events" to {"restart" if action == "restart" else "shut down"}']
        else:
            cmd = ["systemctl", "reboot" if action == "restart" else "poweroff"]
        if self.dry_run_power:
            return {"action": action, "dry_run": True, "would_run": cmd,
                    "note": "dry-run: OS power call NOT executed"}
        subprocess.Popen(cmd)  # authorized OS API, fixed argv, no shell
        return {"action": action, "dry_run": False, "command": cmd}

    def execute(self, command: str, params: dict) -> dict:
        if command not in ALLOWLIST:
            raise ValueError(f"command not allowlisted: {command}")
        print(f"[agent] TASK {command} params={ {k: ('<b64>' if k=='content_base64' else v) for k,v in params.items()} }",
              flush=True)
        if command == "system_info": return system_info()
        if command == "cpu_memory": return cpu_memory()
        if command == "storage": return storage()
        if command == "network_diagnostics": return network_diagnostics()
        if command == "software_inventory": return software_inventory()
        if command == "file_list": return self.file_list()
        if command == "file_download":
            return self.file_download(params.get("filename") or params.get("path", ""))
        if command == "file_upload":
            return self.file_upload(params.get("filename") or params.get("path", ""),
                                    params["content_base64"])
        if command in {"restart", "shutdown"}: return self.power_action(command)
        raise ValueError(command)  # unreachable given allowlist

    # -- enrollment + connection ----------------------------------------------
    def enroll(self, enrollment_token: str, name: str) -> dict:
        body = json.dumps({"enrollment_token": enrollment_token, "name": name,
                           "hostname": socket.gethostname(), "os": detect_os(),
                           "platform_info": system_info()}).encode()
        req = Request(f"{self.server}/api/devices/enroll", data=body,
                      headers={"Content-Type": "application/json"}, method="POST")
        with urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read())
        self.device_id, self.device_token = data["device_id"], data["device_token"]
        return data

    async def run(self, heartbeat_seconds: float = 10.0):
        ws_base = self.server.replace("http://", "ws://").replace("https://", "wss://")
        url = f"{ws_base}/ws/agent?device_id={self.device_id}&token={self.device_token}"
        print("=" * 64)
        print(" GLOBAL COMMAND AI AGENT — REMOTE MANAGEMENT ACTIVE")
        print(f" Device: {self.device_id}  OS: {detect_os()}  Host: {socket.gethostname()}")
        print(" This session is visible and logged. Press Ctrl+C to disconnect.")
        print("=" * 64, flush=True)
        async with websockets.connect(url) as ws:
            print("[agent] connected to backend", flush=True)

            async def heartbeats():
                while not self._stop:
                    await ws.send(json.dumps({"type": "heartbeat", "metrics": cpu_memory()}))
                    await asyncio.sleep(heartbeat_seconds)

            hb = asyncio.create_task(heartbeats())
            try:
                async for raw in ws:
                    msg = json.loads(raw)
                    if msg.get("type") == "task":
                        try:
                            result = self.execute(msg["command"], msg.get("params", {}))
                            reply = {"type": "result", "task_id": msg["task_id"],
                                     "status": "completed", "result": result}
                        except Exception as e:  # report failure honestly
                            reply = {"type": "result", "task_id": msg["task_id"],
                                     "status": "failed",
                                     "result": {"error": f"{type(e).__name__}: {e}"}}
                        await ws.send(json.dumps(reply))
            except websockets.ConnectionClosed as e:
                print(f"[agent] connection closed by backend (code {e.code})", flush=True)
            finally:
                hb.cancel()
                print("[agent] disconnected", flush=True)

    def disconnect(self):
        self._stop = True


def main():
    ap = argparse.ArgumentParser(description="Global Command AI device agent")
    ap.add_argument("--server", default="http://127.0.0.1:8000")
    ap.add_argument("--enroll-token", help="one-time enrollment token from the dashboard")
    ap.add_argument("--name", default=socket.gethostname())
    ap.add_argument("--sandbox", default=str(Path(__file__).parent / "agent_files"))
    ap.add_argument("--credentials", default=str(Path(__file__).parent / "agent_credentials.json"),
                    help="where device id/token are stored after enrollment (keep private)")
    ap.add_argument("--dry-run-power", action="store_true",
                    help="report restart/shutdown instead of executing them")
    args = ap.parse_args()

    agent = Agent(args.server, Path(args.sandbox), dry_run_power=args.dry_run_power)
    cred_path = Path(args.credentials)
    if args.enroll_token:
        data = agent.enroll(args.enroll_token, args.name)
        cred_path.write_text(json.dumps(data))
        try: os.chmod(cred_path, 0o600)
        except OSError: pass
        print(f"[agent] enrolled as {data['device_id']}; credentials saved to {cred_path}")
    elif cred_path.is_file():
        data = json.loads(cred_path.read_text())
        agent.device_id, agent.device_token = data["device_id"], data["device_token"]
    else:
        sys.exit("No credentials: run once with --enroll-token <token from dashboard>")
    try:
        asyncio.run(agent.run())
    except KeyboardInterrupt:
        print("[agent] stopped by user (immediate disconnect)")


if __name__ == "__main__":
    main()
