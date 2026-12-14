import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  apiBase,
  errMsg,
  fmtDate,
  fmtUptime,
  getToken,
  prettyJson,
  setToken,
  waitForTask,
  ApiError,
  TASK_COMMANDS,
  type AuditEntry,
  type Device,
  type ManagedUser,
  type Overview,
  type Task,
  type TaskCommand,
  type User,
} from "./api";

// ---------------------------------------------------------------- types

type Section =
  | "overview" | "devices" | "windows" | "mac" | "linux" | "android" | "apple"
  | "remote" | "files" | "comms" | "ai" | "security" | "users" | "logs"
  | "emergency" | "settings";

type Notice = { kind: "ok" | "err" | "info"; text: string } | null;
type Notify = (kind: "ok" | "err" | "info", text: string) => void;

interface ConfirmState {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
}
type AskConfirm = (c: ConfirmState) => void;

const NAV: { id: Section; label: string; group: string }[] = [
  { id: "overview", label: "Global Overview", group: "Command" },
  { id: "devices", label: "Connected Devices", group: "Command" },
  { id: "windows", label: "Windows", group: "Devices by OS" },
  { id: "mac", label: "Mac", group: "Devices by OS" },
  { id: "linux", label: "Linux", group: "Devices by OS" },
  { id: "android", label: "Android", group: "Devices by OS" },
  { id: "apple", label: "Apple / iOS", group: "Devices by OS" },
  { id: "remote", label: "Remote Desktop", group: "Operations" },
  { id: "files", label: "File Management", group: "Operations" },
  { id: "comms", label: "Communications", group: "Operations" },
  { id: "ai", label: "AI Assistant", group: "Operations" },
  { id: "security", label: "Security Center", group: "Administration" },
  { id: "users", label: "User Management", group: "Administration" },
  { id: "logs", label: "Activity Logs", group: "Administration" },
  { id: "emergency", label: "Emergency Disconnect", group: "Administration" },
  { id: "settings", label: "System Settings", group: "Administration" },
];

function osBucket(os: string): "windows" | "macos" | "linux" | "android" | "ios" | "unknown" {
  const o = (os || "").toLowerCase();
  if (o.includes("win")) return "windows";
  if (o.includes("android")) return "android";
  if (o.includes("ios") || o.includes("iphone") || o.includes("ipad") || o.includes("apple")) return "ios";
  if (o.includes("mac") || o.includes("darwin") || o.includes("osx")) return "macos";
  if (o.includes("linux") || o.includes("ubuntu") || o.includes("debian") || o.includes("fedora")) return "linux";
  return "unknown";
}

function isOnline(d: Device): boolean {
  return !d.revoked && String(d.status).toLowerCase() === "online";
}

function deviceLabel(d: Device): string {
  return d.name || d.hostname || `Device ${d.id}`;
}

// ---------------------------------------------------------------- login

function LoginScreen(props: { onAuthed: (token: string, user: User) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [mfaNeeded, setMfaNeeded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      if (mode === "register") {
        const res = (await api.register(username.trim(), password)) as
          | { access_token?: string; user?: User }
          | null;
        if (res?.access_token && res.user) {
          props.onAuthed(res.access_token, res.user);
          return;
        }
        // Registration succeeded but returned no session — sign in directly.
        try {
          const login = await api.login(username.trim(), password);
          props.onAuthed(login.access_token, login.user);
          return;
        } catch {
          setMode("login");
          setInfo("Account created. Sign in with your new credentials.");
          return;
        }
      }
      const login = await api.login(
        username.trim(),
        password,
        mfaNeeded ? totp.trim() : undefined,
      );
      props.onAuthed(login.access_token, login.user);
    } catch (err) {
      if (err instanceof ApiError && err.detail === "mfa_required") {
        setMfaNeeded(true);
        setInfo("Multi-factor authentication is enabled on this account. Enter your 6-digit code.");
      } else {
        setError(errMsg(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <div className="brand-mark" aria-hidden="true">GC</div>
        <h1>GLOBAL COMMAND AI</h1>
        <p className="muted">Administrator Dashboard</p>
        {error && <div className="banner err" role="alert">{error}</div>}
        {info && <div className="banner info">{info}</div>}
        <label>
          Username
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
            autoFocus
          />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === "register" ? "new-password" : "current-password"}
            required
          />
        </label>
        {mode === "login" && mfaNeeded && (
          <label>
            Authentication code (TOTP)
            <input
              value={totp}
              onChange={(e) => setTotp(e.target.value.replace(/\D/g, "").slice(0, 8))}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              required
              autoFocus
            />
          </label>
        )}
        <button className="btn primary big" type="submit" disabled={busy}>
          {busy ? "Working…" : mode === "register" ? "Create owner account" : "Sign in"}
        </button>
        <p className="muted small">
          {mode === "login" ? (
            <>
              First-time setup?{" "}
              <button type="button" className="link" onClick={() => { setMode("register"); setError(null); }}>
                Register the first owner account
              </button>
              . Registration only works while no users exist (or when an owner is signed in).
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button type="button" className="link" onClick={() => { setMode("login"); setError(null); }}>
                Back to sign in
              </button>
            </>
          )}
        </p>
        <p className="muted small">Backend: {apiBase() || window.location.origin}</p>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- shared bits

function StatusPill({ device }: { device: Device }) {
  if (device.revoked) return <span className="pill revoked">revoked</span>;
  const s = String(device.status || "unknown").toLowerCase();
  return <span className={`pill ${s === "online" ? "online" : "offline"}`}>{s}</span>;
}

function EmptyState({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children && <div className="muted">{children}</div>}
    </div>
  );
}

interface DeviceTableProps {
  devices: Device[];
  canMutate: boolean;
  emptyTitle: string;
  emptyBody?: React.ReactNode;
  onRunTask: (d: Device, cmd: TaskCommand, params: Record<string, unknown>) => void;
  onDisconnect: (d: Device) => void;
  onRevoke: (d: Device) => void;
}

function DeviceTable(props: DeviceTableProps) {
  const [commandById, setCommandById] = useState<Record<string, TaskCommand>>({});
  const [pathById, setPathById] = useState<Record<string, string>>({});

  if (props.devices.length === 0) {
    return <EmptyState title={props.emptyTitle}>{props.emptyBody}</EmptyState>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Device</th><th>OS</th><th>Status</th><th>Last seen</th>
            <th>Enrolled</th><th>Details</th><th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {props.devices.map((d) => {
            const key = String(d.id);
            const cmd = commandById[key] ?? "system_info";
            const needsPath = cmd === "file_list" || cmd === "file_download";
            const disabled = !props.canMutate || d.revoked;
            return (
              <tr key={key}>
                <td>
                  <strong>{deviceLabel(d)}</strong>
                  {d.hostname && d.hostname !== d.name && <div className="muted small">{d.hostname}</div>}
                  <div className="muted small">ID {String(d.id)}</div>
                </td>
                <td>{d.os || "unknown"}</td>
                <td><StatusPill device={d} /></td>
                <td>{fmtDate(d.last_seen)}</td>
                <td>{fmtDate(d.created_at)}</td>
                <td>
                  <details>
                    <summary>platform / metrics</summary>
                    <pre className="json">{prettyJson({ platform_info: d.platform_info, last_metrics: d.last_metrics })}</pre>
                  </details>
                </td>
                <td>
                  <div className="row-actions">
                    <select
                      aria-label={`Task for ${deviceLabel(d)}`}
                      value={cmd}
                      disabled={disabled}
                      onChange={(e) =>
                        setCommandById((m) => ({ ...m, [key]: e.target.value as TaskCommand }))
                      }
                    >
                      {TASK_COMMANDS.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                    {needsPath && (
                      <input
                        className="path-input"
                        aria-label="File path"
                        placeholder="path (default .)"
                        value={pathById[key] ?? ""}
                        disabled={disabled}
                        onChange={(e) => setPathById((m) => ({ ...m, [key]: e.target.value }))}
                      />
                    )}
                    <button
                      className="btn"
                      disabled={disabled}
                      title={props.canMutate ? "Run allowlisted task on this device" : "Viewers are read-only"}
                      onClick={() =>
                        props.onRunTask(
                          d,
                          cmd,
                          needsPath ? { path: (pathById[key] ?? "").trim() || "." } : {},
                        )
                      }
                    >
                      Run task
                    </button>
                    <button className="btn" disabled={disabled} onClick={() => props.onDisconnect(d)}>
                      Disconnect
                    </button>
                    <button className="btn danger-outline" disabled={disabled} onClick={() => props.onRevoke(d)}>
                      Revoke
                    </button>
                  </div>
                  {!props.canMutate && <div className="muted small">Read-only (viewer role)</div>}
                  {cmd === "file_upload" && props.canMutate && (
                    <div className="muted small">Uploads run from File Management (file picker).</div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TaskResultPanel({ task, onClose }: { task: Task; onClose: () => void }) {
  return (
    <section className="card task-result">
      <div className="card-head">
        <h3>Task #{String(task.id)} — {task.command} on device {String(task.device_id)}</h3>
        <span className={`pill ${String(task.status).toLowerCase() === "completed" ? "online" : "offline"}`}>
          {task.status}
        </span>
        <button className="btn small" onClick={onClose}>Dismiss</button>
      </div>
      <p className="muted small">
        Created {fmtDate(task.created_at)} · Completed {fmtDate(task.completed_at)}
      </p>
      <pre className="json">{prettyJson(task.result)}</pre>
    </section>
  );
}

// ---------------------------------------------------------------- overview

function OverviewPanel({ overview, error }: { overview: Overview | null; error: string | null }) {
  if (error && !overview) return <div className="banner err" role="alert">Overview unavailable: {error}</div>;
  if (!overview) return <p className="muted">Loading overview from backend…</p>;
  const cards: { label: string; value: number; hint: string }[] = [
    { label: "Total devices", value: overview.total_devices, hint: "enrolled, all states" },
    { label: "Online", value: overview.online_devices, hint: "currently connected" },
    { label: "Offline", value: overview.offline_devices, hint: "enrolled, not connected" },
    { label: "Active sessions", value: overview.active_sessions, hint: "live agent sessions" },
    { label: "Security alerts", value: overview.security_alerts, hint: "reported by backend" },
  ];
  const osRows = Object.entries(overview.by_os) as [string, number][];
  const maxOs = Math.max(1, ...osRows.map(([, n]) => n));
  const h = overview.system_health;
  return (
    <>
      <div className="stat-grid">
        {cards.map((c) => (
          <div className="card stat" key={c.label}>
            <div className="stat-value">{c.value}</div>
            <div className="stat-label">{c.label}</div>
            <div className="muted small">{c.hint}</div>
          </div>
        ))}
      </div>
      {overview.total_devices === 0 && (
        <EmptyState title="No devices enrolled yet">
          Generate an enrollment token in the Security Center, then run the agent on a
          machine with that token. Counts above are live from the backend — nothing here
          is sample data.
        </EmptyState>
      )}
      <div className="two-col">
        <section className="card">
          <h3>Devices by OS</h3>
          {osRows.map(([os, n]) => (
            <div className="bar-row" key={os}>
              <span className="bar-label">{os}</span>
              <span className="bar-track">
                <span className="bar-fill" style={{ width: `${(n / maxOs) * 100}%` }} />
              </span>
              <span className="bar-count">{n}</span>
            </div>
          ))}
        </section>
        <section className="card">
          <h3>System health</h3>
          <dl className="kv">
            <dt>Status</dt><dd>{h?.status ?? "—"}</dd>
            <dt>Uptime</dt><dd>{fmtUptime(h?.uptime_seconds)}</dd>
            <dt>Backend version</dt><dd>{h?.backend_version ?? "—"}</dd>
            <dt>Database</dt><dd>{h?.database ?? "—"}</dd>
          </dl>
          <p className="muted small">Auto-refreshes every 5 seconds from GET /api/overview.</p>
        </section>
      </div>
    </>
  );
}

function NotImplemented(props: { title: string; body: React.ReactNode; onlineCount: number }) {
  return (
    <section className="card not-impl">
      <span className="pill offline">not yet implemented</span>
      <h3>{props.title}</h3>
      <div className="muted">{props.body}</div>
      <p className="muted small">
        Devices currently online (real count from the backend): {props.onlineCount}.
        This panel intentionally shows no simulated viewer, stream, or call controls.
      </p>
      <button className="btn" disabled title="Not implemented yet">
        {props.title} — unavailable
      </button>
    </section>
  );
}

// ---------------------------------------------------------------- files

interface FileEntry { name: string; path: string; size?: number; isDir?: boolean }

function parseFileEntries(result: unknown, basePath: string): FileEntry[] {
  const join = (name: string) =>
    basePath === "." || basePath === "" ? name : `${basePath.replace(/\/$/, "")}/${name}`;
  const fromArray = (arr: unknown[]): FileEntry[] =>
    arr.flatMap((item): FileEntry[] => {
      if (typeof item === "string") return [{ name: item, path: join(item) }];
      if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        const name = String(o["name"] ?? o["filename"] ?? o["path"] ?? "");
        if (!name) return [];
        const p = typeof o["path"] === "string" ? o["path"] : join(name);
        const size = typeof o["size"] === "number" ? o["size"] : undefined;
        const isDir =
          o["is_dir"] === true || o["is_directory"] === true ||
          o["type"] === "directory" || o["type"] === "dir";
        return [{ name, path: p, size, isDir }];
      }
      return [];
    });
  if (Array.isArray(result)) return fromArray(result);
  if (result && typeof result === "object") {
    const o = result as Record<string, unknown>;
    for (const k of ["files", "entries", "items", "listing", "result", "data"]) {
      const v = o[k];
      if (Array.isArray(v)) return fromArray(v);
      if (v && typeof v === "object") {
        const nested = parseFileEntries(v, basePath);
        if (nested.length) return nested;
      }
    }
  }
  if (typeof result === "string" && result.trim()) {
    return result.split("\n").map((s) => s.trim()).filter(Boolean)
      .map((name) => ({ name, path: join(name) }));
  }
  return [];
}

function findBase64(result: unknown, depth = 0): string | null {
  if (depth > 4 || result === null || result === undefined) return null;
  if (typeof result === "string") {
    const s = result.trim();
    return s.length >= 16 && /^[A-Za-z0-9+/=\s]+$/.test(s) ? s.replace(/\s/g, "") : null;
  }
  if (typeof result === "object") {
    const o = result as Record<string, unknown>;
    for (const k of ["content_base64", "data_base64", "base64", "content", "data", "result"]) {
      if (k in o) {
        const found = findBase64(o[k], depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

function downloadBase64(base64: string, filename: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "download";
  a.click();
  URL.revokeObjectURL(url);
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.onload = () => {
      const s = String(reader.result ?? "");
      resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s);
    };
    reader.readAsDataURL(file);
  });
}

function FileManager(props: { devices: Device[]; canMutate: boolean; notify: Notify }) {
  const usable = props.devices.filter((d) => !d.revoked);
  const [deviceId, setDeviceId] = useState<string>("");
  const [path, setPath] = useState(".");
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [rawResult, setRawResult] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [uploadDest, setUploadDest] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const selected = usable.find((d) => String(d.id) === deviceId) ?? usable[0];

  async function runFileTask(
    command: TaskCommand,
    params: Record<string, unknown>,
    label: string,
  ): Promise<Task | null> {
    if (!selected) { props.notify("err", "No device selected — enroll a device first."); return null; }
    setBusy(label);
    try {
      const created = await api.createTask(selected.id, command, params, false);
      const task = await waitForTask(created);
      setRawResult(task.result);
      if (String(task.status).toLowerCase() !== "completed") {
        props.notify(
          "info",
          `${label}: task #${String(task.id)} is "${task.status}"` +
            (isOnline(selected) ? "." : " — the device appears offline, so it may run when it reconnects."),
        );
      }
      return task;
    } catch (e) {
      props.notify("err", `${label} failed: ${errMsg(e)}`);
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function listFiles(targetPath: string) {
    const task = await runFileTask("file_list", { path: targetPath || "." }, "List files");
    if (task && String(task.status).toLowerCase() === "completed") {
      setEntries(parseFileEntries(task.result, targetPath || "."));
    }
  }

  async function downloadFile(targetPath: string) {
    const task = await runFileTask("file_download", { path: targetPath }, "Download");
    if (!task || String(task.status).toLowerCase() !== "completed") return;
    const b64 = findBase64(task.result);
    if (!b64) {
      props.notify("err", "Download task completed but its result contained no base64 file content. Raw result is shown below.");
      return;
    }
    downloadBase64(b64, targetPath.split(/[\\/]/).pop() || "download");
    props.notify("ok", `Downloaded ${targetPath} from ${deviceLabel(selected as Device)}.`);
  }

  async function uploadFile(file: File) {
    const dest = uploadDest.trim() || file.name;
    if (file.size > 10 * 1024 * 1024) {
      props.notify("err", "File is over 10 MB — base64 task upload is not suitable for files that large.");
      return;
    }
    const content_base64 = await fileToBase64(file);
    const task = await runFileTask(
      "file_upload",
      { path: dest, filename: dest, content_base64 },
      "Upload",
    );
    if (task && String(task.status).toLowerCase() === "completed") {
      props.notify("ok", `Uploaded ${file.name} → ${dest} on ${deviceLabel(selected as Device)}.`);
      void listFiles(path);
    }
  }

  if (usable.length === 0) {
    return (
      <EmptyState title="No devices available for file management">
        Enroll a device first (Security Center → enrollment token). File operations run
        as allowlisted tasks (file_list / file_download / file_upload) on a real agent —
        there is no simulated file system here.
      </EmptyState>
    );
  }

  return (
    <section className="card">
      <h3>File Management</h3>
      {!props.canMutate && <div className="banner info">Viewer role is read-only — file operations are disabled.</div>}
      <div className="form-row">
        <label>
          Device
          <select
            value={String(selected?.id ?? "")}
            onChange={(e) => { setDeviceId(e.target.value); setEntries(null); }}
          >
            {usable.map((d) => (
              <option key={String(d.id)} value={String(d.id)}>
                {deviceLabel(d)} ({d.os || "unknown"}, {d.status})
              </option>
            ))}
          </select>
        </label>
        <label className="grow">
          Remote path
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="." />
        </label>
        <button className="btn primary" disabled={!props.canMutate || busy !== null}
          onClick={() => void listFiles(path)}>
          {busy === "List files" ? "Listing…" : "List files"}
        </button>
        <button className="btn" disabled={!props.canMutate || busy !== null || !path.trim() || path.trim() === "."}
          onClick={() => void downloadFile(path.trim())}>
          {busy === "Download" ? "Downloading…" : "Download path"}
        </button>
      </div>

      <div className="form-row">
        <label className="grow">
          Upload destination path (optional — defaults to the file name)
          <input value={uploadDest} onChange={(e) => setUploadDest(e.target.value)}
            placeholder="e.g. uploads/report.txt" />
        </label>
        <input ref={fileRef} type="file" className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void uploadFile(f);
            e.target.value = "";
          }} />
        <button className="btn" disabled={!props.canMutate || busy !== null}
          onClick={() => fileRef.current?.click()}>
          {busy === "Upload" ? "Uploading…" : "Upload file…"}
        </button>
      </div>

      {entries !== null && (
        entries.length === 0 ? (
          <EmptyState title="No entries returned">
            The file_list task completed but returned no entries for “{path}”.
            The raw task result is shown below.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Name</th><th>Type</th><th>Size</th><th></th></tr></thead>
              <tbody>
                {entries.map((en) => (
                  <tr key={en.path}>
                    <td>{en.isDir ? "📁 " : "📄 "}{en.name}</td>
                    <td>{en.isDir ? "directory" : "file"}</td>
                    <td>{en.size === undefined ? "—" : `${en.size.toLocaleString()} B`}</td>
                    <td>
                      {en.isDir ? (
                        <button className="btn small" disabled={!props.canMutate || busy !== null}
                          onClick={() => { setPath(en.path); void listFiles(en.path); }}>
                          Open
                        </button>
                      ) : (
                        <button className="btn small" disabled={!props.canMutate || busy !== null}
                          onClick={() => void downloadFile(en.path)}>
                          Download
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}
      {rawResult !== null && (
        <details>
          <summary>Raw task result</summary>
          <pre className="json">{prettyJson(rawResult)}</pre>
        </details>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- AI assistant

interface AiTurn { who: "you" | "ai"; text: string; action?: string; data?: unknown }

function AiAssistant(props: { canMutate: boolean; notify: Notify }) {
  const [text, setText] = useState("");
  const [turns, setTurns] = useState<AiTurn[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function send(commandText: string, confirm: boolean) {
    const trimmed = commandText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    if (!confirm) setTurns((t) => [...t, { who: "you", text: trimmed }]);
    try {
      const res = await api.aiCommand(trimmed, confirm);
      setTurns((t) => [...t, { who: "ai", text: res.message, action: res.action, data: res.data }]);
      setPendingConfirm(res.requires_confirmation ? trimmed : null);
      if (!res.requires_confirmation) setText("");
    } catch (e) {
      props.notify("err", `AI command failed: ${errMsg(e)}`);
      setTurns((t) => [...t, { who: "ai", text: `Error: ${errMsg(e)}` }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3>AI Assistant</h3>
      <p className="muted">
        Commands go to POST /api/ai/command on the backend, which maps them to the same
        allowlisted device tasks. If the backend asks for confirmation, nothing runs
        until you confirm below.
      </p>
      {!props.canMutate && (
        <div className="banner info">Viewer role is read-only — AI commands are disabled.</div>
      )}
      <div className="ai-log" aria-live="polite">
        {turns.length === 0 && (
          <p className="muted small">
            No commands yet this session. Try “show overview”, “list devices”, or
            “system info for &lt;device name&gt;” — phrasing support depends on the backend parser.
          </p>
        )}
        {turns.map((t, i) => (
          <div key={i} className={`ai-turn ${t.who}`}>
            <strong>{t.who === "you" ? "You" : "GLOBAL COMMAND AI"}</strong>
            {t.action && <span className="pill offline">{t.action}</span>}
            <div>{t.text}</div>
            {t.data !== null && t.data !== undefined && (
              <details>
                <summary>data</summary>
                <pre className="json">{prettyJson(t.data)}</pre>
              </details>
            )}
          </div>
        ))}
      </div>
      {pendingConfirm && (
        <div className="banner warn">
          <p>The backend requires confirmation before running: <strong>{pendingConfirm}</strong></p>
          <div className="form-row">
            <button className="btn danger" disabled={busy}
              onClick={() => void send(pendingConfirm, true)}>
              Confirm and run
            </button>
            <button className="btn" disabled={busy}
              onClick={() => { setPendingConfirm(null); setTurns((t) => [...t, { who: "ai", text: "Cancelled — nothing was run." }]); }}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <form
        className="form-row"
        onSubmit={(e) => { e.preventDefault(); void send(text, false); }}
      >
        <input
          className="grow"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Ask or command… e.g. list devices"
          disabled={!props.canMutate || busy}
          aria-label="AI command"
        />
        <button className="btn primary" type="submit"
          disabled={!props.canMutate || busy || !text.trim()}>
          {busy ? "Sending…" : "Send"}
        </button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------- security

function SecurityCenter(props: {
  user: User;
  devices: Device[];
  canMutate: boolean;
  isOwner: boolean;
  notify: Notify;
  onRevoke: (d: Device) => void;
  onEmergency: () => void;
  onUserRefresh: () => void;
}) {
  const [mfa, setMfa] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [enroll, setEnroll] = useState<{ enrollment_token: string; expires_at: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    try { await fn(); } catch (e) { props.notify("err", `${label} failed: ${errMsg(e)}`); }
    finally { setBusy(null); }
  }
  const copy = async (value: string, what: string) => {
    try { await navigator.clipboard.writeText(value); props.notify("ok", `${what} copied.`); }
    catch { props.notify("info", `Copy failed — select and copy the ${what} manually.`); }
  };

  return (
    <div className="stack">
      <section className="card">
        <h3>Multi-factor authentication</h3>
        <p className="muted">
          Signed in as <strong>{props.user.username}</strong> ({props.user.role}) — MFA is{" "}
          <strong>{props.user.mfa_enabled ? "enabled" : "not enabled"}</strong>.
        </p>
        {!mfa ? (
          <button className="btn primary" disabled={busy !== null}
            onClick={() => void run("MFA enroll", async () => {
              setMfa(await api.mfaEnroll());
              props.notify("info", "Add the secret to your authenticator app, then verify a code to finish.");
            })}>
            {busy === "MFA enroll" ? "Enrolling…" : props.user.mfa_enabled ? "Re-enroll MFA" : "Enroll MFA"}
          </button>
        ) : (
          <div className="stack">
            <div>
              <div className="muted small">Secret (store it in your authenticator app now)</div>
              <code className="secret">{mfa.secret}</code>{" "}
              <button className="btn small" onClick={() => void copy(mfa.secret, "MFA secret")}>Copy</button>
            </div>
            <div>
              <div className="muted small">otpauth URI</div>
              <code className="secret wrap">{mfa.otpauth_uri}</code>{" "}
              <button className="btn small" onClick={() => void copy(mfa.otpauth_uri, "otpauth URI")}>Copy</button>
            </div>
            <form className="form-row" onSubmit={(e) => {
              e.preventDefault();
              void run("MFA verify", async () => {
                await api.mfaVerify(code.trim());
                setMfa(null); setCode("");
                props.notify("ok", "MFA verified and enabled for your account.");
                props.onUserRefresh();
              });
            }}>
              <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
                inputMode="numeric" placeholder="6-digit code" aria-label="MFA verification code" required />
              <button className="btn primary" type="submit" disabled={busy !== null}>
                {busy === "MFA verify" ? "Verifying…" : "Verify code"}
              </button>
              <button className="btn" type="button" onClick={() => setMfa(null)}>Cancel</button>
            </form>
          </div>
        )}
      </section>

      <section className="card">
        <h3>Device enrollment token</h3>
        <p className="muted">
          Admin/owner only. Give the token to a new agent so it can enroll; it expires
          at the time shown. Treat it like a password.
        </p>
        {!props.canMutate ? (
          <div className="banner info">Viewer role cannot generate enrollment tokens.</div>
        ) : (
          <>
            <button className="btn primary" disabled={busy !== null}
              onClick={() => void run("Enrollment token", async () => setEnroll(await api.enrollToken()))}>
              {busy === "Enrollment token" ? "Generating…" : "Generate enrollment token"}
            </button>
            {enroll && (
              <div className="stack" style={{ marginTop: 12 }}>
                <div>
                  <code className="secret wrap">{enroll.enrollment_token}</code>{" "}
                  <button className="btn small" onClick={() => void copy(enroll.enrollment_token, "Enrollment token")}>Copy</button>
                </div>
                <div className="muted small">Expires: {fmtDate(enroll.expires_at)}</div>
              </div>
            )}
          </>
        )}
      </section>

      <section className="card">
        <h3>Revoke devices</h3>
        <p className="muted">Revoking permanently blocks a device credential. It cannot reconnect until re-enrolled.</p>
        {props.devices.filter((d) => !d.revoked).length === 0 ? (
          <p className="muted">No active (non-revoked) devices.</p>
        ) : (
          <ul className="simple-list">
            {props.devices.filter((d) => !d.revoked).map((d) => (
              <li key={String(d.id)}>
                <span><strong>{deviceLabel(d)}</strong> <span className="muted small">({d.os || "unknown"})</span> <StatusPill device={d} /></span>
                <button className="btn danger-outline small" disabled={!props.canMutate}
                  onClick={() => props.onRevoke(d)}>
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card danger-zone">
        <h3>Emergency disconnect all</h3>
        <p className="muted">
          Owner only. Immediately disconnects every connected agent session. Devices
          stay enrolled and may reconnect afterwards unless revoked.
        </p>
        <button className="btn danger big" disabled={!props.isOwner} onClick={props.onEmergency}>
          Emergency Disconnect All
        </button>
        {!props.isOwner && <p className="muted small">Your role ({props.user.role}) cannot run this — owner only.</p>}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- users

function UserManagement(props: { user: User; isOwner: boolean; notify: Notify }) {
  const [users, setUsers] = useState<ManagedUser[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("viewer");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setUsers(await api.listUsers());
      setListError(null);
    } catch (e) {
      setUsers(null);
      setListError(errMsg(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="stack">
      <section className="card">
        <h3>Users</h3>
        {listError ? (
          <div className="banner warn">
            User list unavailable from GET /api/users: {listError}. If the backend does
            not implement that endpoint yet, this is expected — creating users below
            still posts to POST /api/users and will report its own result honestly.
          </div>
        ) : users === null ? (
          <p className="muted">Loading users…</p>
        ) : users.length === 0 ? (
          <p className="muted">Backend returned no users.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Username</th><th>Role</th><th>MFA</th><th>Created</th></tr></thead>
              <tbody>
                {users.map((u) => (
                  <tr key={String(u.id ?? u.username)}>
                    <td><strong>{u.username}</strong>{u.username === props.user.username && <span className="muted small"> (you)</span>}</td>
                    <td>{u.role}</td>
                    <td>{u.mfa_enabled === undefined ? "—" : u.mfa_enabled ? "enabled" : "off"}</td>
                    <td>{fmtDate(u.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <button className="btn small" onClick={() => void load()}>Refresh list</button>
      </section>

      <section className="card">
        <h3>Create user</h3>
        {!props.isOwner ? (
          <div className="banner info">Only the owner can create users. Your role: {props.user.role}.</div>
        ) : (
          <form className="form-row" onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            void (async () => {
              try {
                await api.createUser(username.trim(), password, role);
                props.notify("ok", `Created user ${username.trim()} with role ${role}.`);
                setUsername(""); setPassword("");
                await load();
              } catch (err) {
                props.notify("err", `Create user failed: ${errMsg(err)}`);
              } finally { setBusy(false); }
            })();
          }}>
            <label>Username<input value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
            <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
            <label>
              Role
              <select value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="viewer">viewer (read-only)</option>
                <option value="admin">admin</option>
                <option value="owner">owner</option>
              </select>
            </label>
            <button className="btn primary" type="submit" disabled={busy}>
              {busy ? "Creating…" : "Create user"}
            </button>
          </form>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- logs

function ActivityLogs(props: { canViewAudit: boolean }) {
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (props.canViewAudit) {
      try { setAudit(await api.audit()); setAuditError(null); }
      catch (e) { setAudit(null); setAuditError(errMsg(e)); }
    }
    try { setTasks(await api.tasks()); setTasksError(null); }
    catch (e) { setTasks(null); setTasksError(errMsg(e)); }
  }, [props.canViewAudit]);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h3>Audit log</h3>
          <button className="btn small" onClick={() => void load()}>Refresh</button>
        </div>
        {!props.canViewAudit ? (
          <div className="banner info">Audit log is restricted to admin/owner roles.</div>
        ) : auditError ? (
          <div className="banner err" role="alert">Audit log unavailable: {auditError}</div>
        ) : audit === null ? (
          <p className="muted">Loading audit log…</p>
        ) : audit.length === 0 ? (
          <p className="muted">No audit entries yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead>
              <tbody>
                {audit.map((a) => (
                  <tr key={String(a.id)}>
                    <td>{fmtDate(a.created_at)}</td>
                    <td>{a.actor}</td>
                    <td>{a.action}</td>
                    <td>{a.target ?? "—"}</td>
                    <td><span className="small">{typeof a.detail === "string" ? a.detail : prettyJson(a.detail)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <h3>Recent tasks</h3>
        {tasksError ? (
          <div className="banner err" role="alert">Tasks unavailable: {tasksError}</div>
        ) : tasks === null ? (
          <p className="muted">Loading tasks…</p>
        ) : tasks.length === 0 ? (
          <p className="muted">No tasks have been run yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>ID</th><th>Device</th><th>Command</th><th>Status</th><th>Created</th><th>Completed</th><th>Result</th></tr></thead>
              <tbody>
                {tasks.map((t) => (
                  <tr key={String(t.id)}>
                    <td>{String(t.id)}</td>
                    <td>{String(t.device_id)}</td>
                    <td>{t.command}</td>
                    <td>{t.status}</td>
                    <td>{fmtDate(t.created_at)}</td>
                    <td>{fmtDate(t.completed_at)}</td>
                    <td>
                      <details>
                        <summary>view</summary>
                        <pre className="json">{prettyJson(t.result)}</pre>
                      </details>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- app shell

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checkingSession, setCheckingSession] = useState<boolean>(() => Boolean(getToken()));
  const [section, setSection] = useState<Section>("overview");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [latestTask, setLatestTask] = useState<Task | null>(null);
  const [taskBusy, setTaskBusy] = useState(false);

  const notify: Notify = useCallback((kind, text) => setNotice({ kind, text }), []);
  const askConfirm: AskConfirm = useCallback((c) => setConfirm(c), []);

  const logout = useCallback((message?: string) => {
    setToken(null);
    setUser(null);
    setOverview(null);
    setDevices([]);
    setDevicesLoaded(false);
    setLatestTask(null);
    setSection("overview");
    if (message) setNotice({ kind: "info", text: message });
  }, []);

  // Restore session from stored token.
  useEffect(() => {
    if (!getToken()) { setCheckingSession(false); return; }
    let cancelled = false;
    api.me()
      .then((me) => { if (!cancelled) setUser(me); })
      .catch(() => { if (!cancelled) setToken(null); })
      .finally(() => { if (!cancelled) setCheckingSession(false); });
    return () => { cancelled = true; };
  }, []);

  const refreshOverview = useCallback(async () => {
    try {
      setOverview(await api.overview());
      setOverviewError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { logout("Session expired — sign in again."); return; }
      setOverviewError(errMsg(e));
    }
  }, [logout]);

  const refreshDevices = useCallback(async () => {
    try {
      setDevices(await api.devices());
      setDevicesError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { logout("Session expired — sign in again."); return; }
      setDevicesError(errMsg(e));
    } finally {
      setDevicesLoaded(true);
    }
  }, [logout]);

  const refreshUser = useCallback(async () => {
    try { setUser(await api.me()); } catch { /* keep current user on transient error */ }
  }, []);

  // Live data: overview every 5s, devices every 10s while signed in.
  useEffect(() => {
    if (!user) return;
    void refreshOverview();
    void refreshDevices();
    const o = setInterval(() => void refreshOverview(), 5000);
    const d = setInterval(() => void refreshDevices(), 10000);
    return () => { clearInterval(o); clearInterval(d); };
  }, [user, refreshOverview, refreshDevices]);

  const role = user?.role ?? "";
  const isOwner = role === "owner";
  const canMutate = role === "owner" || role === "admin";

  // ---------------------------------------------------------- actions

  const executeTask = useCallback(async (
    device: Device,
    command: TaskCommand,
    params: Record<string, unknown>,
    confirmed: boolean,
  ) => {
    setTaskBusy(true);
    try {
      const created = await api.createTask(device.id, command, params, confirmed);
      setLatestTask(created);
      notify("info", `Task #${String(created.id)} (${command}) sent to ${deviceLabel(device)} — status: ${created.status}.`);
      const finished = await waitForTask(created);
      setLatestTask(finished);
      if (String(finished.status).toLowerCase() === "completed") {
        notify("ok", `Task #${String(finished.id)} (${command}) completed on ${deviceLabel(device)}.`);
      } else if (["failed", "error"].includes(String(finished.status).toLowerCase())) {
        notify("err", `Task #${String(finished.id)} (${command}) ${finished.status} on ${deviceLabel(device)}. See result below.`);
      } else {
        notify("info", `Task #${String(finished.id)} is still "${finished.status}" — check Activity Logs for its final state.`);
      }
      void refreshDevices();
      void refreshOverview();
    } catch (e) {
      notify("err", `Task ${command} on ${deviceLabel(device)} failed: ${errMsg(e)}`);
    } finally {
      setTaskBusy(false);
    }
  }, [notify, refreshDevices, refreshOverview]);

  const runTask = useCallback((device: Device, command: TaskCommand, params: Record<string, unknown>) => {
    if (command === "file_upload") {
      setSection("files");
      notify("info", "Use File Management to pick a file to upload.");
      return;
    }
    if (command === "restart" || command === "shutdown") {
      askConfirm({
        title: `${command === "restart" ? "Restart" : "Shut down"} ${deviceLabel(device)}?`,
        body: `This sends a real ${command} command to ${deviceLabel(device)} (${device.os || "unknown OS"}). ` +
          (command === "shutdown"
            ? "The machine will power off and will not come back online until someone turns it on."
            : "The machine will reboot; any unsaved work on it may be lost."),
        confirmLabel: command === "restart" ? "Yes, restart it" : "Yes, shut it down",
        danger: true,
        onConfirm: () => executeTask(device, command, params, true),
      });
      return;
    }
    void executeTask(device, command, params, false);
  }, [askConfirm, executeTask, notify]);

  const disconnectDevice = useCallback((device: Device) => {
    askConfirm({
      title: `Disconnect ${deviceLabel(device)}?`,
      body: "The agent session is dropped. The device stays enrolled and may reconnect.",
      confirmLabel: "Disconnect",
      onConfirm: async () => {
        try {
          await api.disconnectDevice(device.id);
          notify("ok", `${deviceLabel(device)} disconnected.`);
        } catch (e) { notify("err", `Disconnect failed: ${errMsg(e)}`); }
        void refreshDevices(); void refreshOverview();
      },
    });
  }, [askConfirm, notify, refreshDevices, refreshOverview]);

  const revokeDevice = useCallback((device: Device) => {
    askConfirm({
      title: `Revoke ${deviceLabel(device)}?`,
      body: "Revoking permanently blocks this device's credential. It cannot reconnect until it is re-enrolled with a new enrollment token.",
      confirmLabel: "Revoke device",
      danger: true,
      onConfirm: async () => {
        try {
          await api.revokeDevice(device.id);
          notify("ok", `${deviceLabel(device)} revoked.`);
        } catch (e) { notify("err", `Revoke failed: ${errMsg(e)}`); }
        void refreshDevices(); void refreshOverview();
      },
    });
  }, [askConfirm, notify, refreshDevices, refreshOverview]);

  const emergencyDisconnectAll = useCallback(() => {
    askConfirm({
      title: "Emergency disconnect ALL devices?",
      body: "Every connected agent session is dropped immediately. Devices remain enrolled and may reconnect afterwards — revoke a device in the Security Center to block it permanently.",
      confirmLabel: "Disconnect everything",
      danger: true,
      onConfirm: async () => {
        try {
          await api.emergencyDisconnectAll();
          notify("ok", "Emergency disconnect sent — all agent sessions dropped.");
        } catch (e) { notify("err", `Emergency disconnect failed: ${errMsg(e)}`); }
        void refreshDevices(); void refreshOverview();
      },
    });
  }, [askConfirm, notify, refreshDevices, refreshOverview]);

  // ---------------------------------------------------------- render

  if (checkingSession) {
    return <div className="login-wrap"><p className="muted">Checking saved session…</p></div>;
  }
  if (!user) {
    return (
      <>
        {notice && (
          <div className="login-notice">
            <div className={`banner ${notice.kind}`} role="status">{notice.text}</div>
          </div>
        )}
        <LoginScreen onAuthed={(token, u) => { setToken(token); setUser(u); setNotice(null); }} />
      </>
    );
  }

  const byBucket = (b: ReturnType<typeof osBucket>) => devices.filter((d) => osBucket(d.os) === b);
  const onlineCount = devices.filter(isOnline).length;
  const counts: Partial<Record<Section, number>> = {
    devices: devices.length,
    windows: byBucket("windows").length,
    mac: byBucket("macos").length,
    linux: byBucket("linux").length,
    android: byBucket("android").length,
    apple: byBucket("ios").length,
  };
  const groups = [...new Set(NAV.map((n) => n.group))];
  const sectionLabel = NAV.find((n) => n.id === section)?.label ?? section;

  const deviceSection = (
    list: Device[],
    emptyTitle: string,
    emptyBody: React.ReactNode,
  ) => (
    <>
      {devicesError && <div className="banner err" role="alert">Devices unavailable: {devicesError}</div>}
      {!devicesLoaded ? (
        <p className="muted">Loading devices from backend…</p>
      ) : (
        <DeviceTable
          devices={list}
          canMutate={canMutate}
          emptyTitle={emptyTitle}
          emptyBody={emptyBody}
          onRunTask={runTask}
          onDisconnect={disconnectDevice}
          onRevoke={revokeDevice}
        />
      )}
    </>
  );

  const mobileNote = (platform: string) => (
    <>
      No {platform} agent is implemented or enrolled yet, so there is nothing real to
      show here. When a {platform} agent exists and a device enrolls with an enrollment
      token, it will appear in this list automatically. This list is never simulated.
    </>
  );

  let content: React.ReactNode;
  switch (section) {
    case "overview":
      content = <OverviewPanel overview={overview} error={overviewError} />;
      break;
    case "devices":
      content = deviceSection(
        devices,
        "No devices enrolled",
        "Generate an enrollment token in the Security Center and run the agent on a machine to enroll it.",
      );
      break;
    case "windows":
      content = deviceSection(byBucket("windows"), "No Windows devices enrolled",
        "Enroll a Windows machine with an enrollment token from the Security Center.");
      break;
    case "mac":
      content = deviceSection(byBucket("macos"), "No Mac devices enrolled",
        "Enroll a Mac with an enrollment token from the Security Center.");
      break;
    case "linux":
      content = deviceSection(byBucket("linux"), "No Linux devices enrolled",
        "Enroll a Linux machine with an enrollment token from the Security Center.");
      break;
    case "android":
      content = deviceSection(byBucket("android"), "No Android devices", mobileNote("Android"));
      break;
    case "apple":
      content = deviceSection(byBucket("ios"), "No Apple / iOS devices", mobileNote("iOS"));
      break;
    case "remote":
      content = (
        <NotImplemented
          title="Remote Desktop"
          onlineCount={onlineCount}
          body={
            <>
              <p>
                Remote desktop is <strong>not implemented yet</strong> — there is no screen
                capture, input injection, or streaming transport in the agent or backend,
                so this dashboard will not pretend to show a live desktop.
              </p>
              <p>
                Planned path: agent-side capture + a WebRTC data/media channel negotiated
                through the backend, gated by role and explicit per-session consent on the
                target device, with every session written to the audit log.
              </p>
              <p>Until then, use allowlisted tasks (system_info, storage, file management) on Connected Devices.</p>
            </>
          }
        />
      );
      break;
    case "files":
      content = <FileManager devices={devices} canMutate={canMutate} notify={notify} />;
      break;
    case "comms":
      content = (
        <NotImplemented
          title="Communications"
          onlineCount={onlineCount}
          body={
            <>
              <p>
                Voice/video/chat between operators and devices is{" "}
                <strong>not implemented yet</strong>. No calls can be placed from here.
              </p>
              <p>
                Planned path: WebRTC peer connections with backend-mediated signaling
                (and a TURN server for NAT traversal), authenticated with the same
                session tokens as this dashboard.
              </p>
            </>
          }
        />
      );
      break;
    case "ai":
      content = <AiAssistant canMutate={canMutate} notify={notify} />;
      break;
    case "security":
      content = (
        <SecurityCenter
          user={user}
          devices={devices}
          canMutate={canMutate}
          isOwner={isOwner}
          notify={notify}
          onRevoke={revokeDevice}
          onEmergency={emergencyDisconnectAll}
          onUserRefresh={() => void refreshUser()}
        />
      );
      break;
    case "users":
      content = <UserManagement user={user} isOwner={isOwner} notify={notify} />;
      break;
    case "logs":
      content = <ActivityLogs canViewAudit={canMutate} />;
      break;
    case "emergency":
      content = (
        <section className="card danger-zone center">
          <h3>Emergency Disconnect</h3>
          <p className="muted">
            Immediately drops <strong>every</strong> connected agent session
            ({onlineCount} device{onlineCount === 1 ? "" : "s"} currently online, per the backend).
            Use this if a device or credential is compromised. Devices stay enrolled and
            may reconnect — to block one permanently, revoke it in the Security Center.
            Owner role required; the action is written to the audit log by the backend.
          </p>
          <button className="btn danger huge" disabled={!isOwner} onClick={emergencyDisconnectAll}>
            ⛔ Emergency Disconnect All
          </button>
          {!isOwner && (
            <p className="muted small">Your role ({role}) cannot run this — owner only.</p>
          )}
        </section>
      );
      break;
    case "settings": {
      const h = overview?.system_health;
      content = (
        <div className="stack">
          <section className="card">
            <h3>Backend</h3>
            {overviewError && !overview ? (
              <div className="banner err" role="alert">Health unavailable: {overviewError}</div>
            ) : (
              <dl className="kv">
                <dt>API base</dt><dd>{apiBase() || window.location.origin} (same origin)</dd>
                <dt>Status</dt><dd>{h?.status ?? "—"}</dd>
                <dt>Uptime</dt><dd>{fmtUptime(h?.uptime_seconds)}</dd>
                <dt>Backend version</dt><dd>{h?.backend_version ?? "—"}</dd>
                <dt>Database</dt><dd>{h?.database ?? "—"}</dd>
                <dt>Devices</dt>
                <dd>{overview ? `${overview.online_devices} online / ${overview.total_devices} total` : "—"}</dd>
              </dl>
            )}
            <button className="btn small" onClick={() => { void refreshOverview(); void refreshDevices(); }}>
              Refresh now
            </button>
          </section>
          <section className="card">
            <h3>Session</h3>
            <dl className="kv">
              <dt>Username</dt><dd>{user.username}</dd>
              <dt>Role</dt><dd>{user.role}{role === "viewer" ? " (read-only)" : ""}</dd>
              <dt>MFA</dt><dd>{user.mfa_enabled ? "enabled" : "not enabled"}</dd>
              <dt>Access token</dt><dd>{getToken() ? "stored in this browser (localStorage)" : "none"}</dd>
            </dl>
            <button className="btn danger-outline" onClick={() => logout("Signed out.")}>
              Log out
            </button>
          </section>
        </div>
      );
      break;
    }
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">GC</div>
          <div>
            <div className="brand-name">GLOBAL COMMAND AI</div>
            <div className="muted small">Administrator Dashboard</div>
          </div>
        </div>
        <nav aria-label="Dashboard sections">
          {groups.map((group) => (
            <div key={group}>
              <div className="nav-group">{group}</div>
              {NAV.filter((n) => n.group === group).map((n) => (
                <button
                  key={n.id}
                  className={`nav-item ${section === n.id ? "active" : ""} ${n.id === "emergency" ? "danger" : ""}`}
                  onClick={() => setSection(n.id)}
                  aria-current={section === n.id ? "page" : undefined}
                >
                  <span>{n.label}</span>
                  {counts[n.id] !== undefined && <span className="nav-count">{counts[n.id]}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot muted small">
          {overview
            ? `${overview.online_devices}/${overview.total_devices} devices online · backend ${overview.system_health?.status ?? "?"}`
            : "Backend status loading…"}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <h2>{sectionLabel}</h2>
          <div className="topbar-right">
            {taskBusy && <span className="muted small">Task running…</span>}
            <span className="user-chip">
              {user.username} · {user.role}{user.mfa_enabled ? " · MFA" : ""}
            </span>
            <button className="btn small" onClick={() => { void refreshOverview(); void refreshDevices(); }}>
              Refresh
            </button>
            <button className="btn small" onClick={() => logout("Signed out.")}>Log out</button>
          </div>
        </header>

        {notice && (
          <div className={`banner ${notice.kind}`} role="status">
            <span>{notice.text}</span>
            <button className="link" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
          </div>
        )}

        {latestTask && section !== "files" && (
          <TaskResultPanel task={latestTask} onClose={() => setLatestTask(null)} />
        )}

        {content}
      </main>

      {confirm && (
        <div className="modal-backdrop" role="presentation" onClick={() => !confirmBusy && setConfirm(null)}>
          <div
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="confirm-title">{confirm.title}</h3>
            <p className="muted">{confirm.body}</p>
            <div className="form-row end">
              <button className="btn" disabled={confirmBusy} onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button
                className={`btn ${confirm.danger ? "danger" : "primary"}`}
                disabled={confirmBusy}
                autoFocus
                onClick={() => {
                  setConfirmBusy(true);
                  void Promise.resolve(confirm.onConfirm())
                    .catch((e: unknown) => notify("err", errMsg(e)))
                    .finally(() => { setConfirmBusy(false); setConfirm(null); });
                }}
              >
                {confirmBusy ? "Working…" : confirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
