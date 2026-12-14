// API client for the GLOBAL COMMAND AI backend.
// Base URL: same origin in production (backend serves dist/ at / and /static).
// Dev fallback: http://127.0.0.1:8000 when the page is opened from file://
// or from a typical front-end dev-server port. Override with
// localStorage key "gc_api_base" if ever needed.

export type Role = "owner" | "admin" | "viewer" | string;

export interface User {
  username: string;
  role: Role;
  mfa_enabled: boolean;
}

export interface LoginResponse {
  access_token: string;
  user: User;
}

export interface Overview {
  total_devices: number;
  online_devices: number;
  offline_devices: number;
  active_sessions: number;
  security_alerts: number;
  by_os: {
    windows: number;
    macos: number;
    linux: number;
    android: number;
    ios: number;
    unknown: number;
  };
  system_health: {
    status: string;
    uptime_seconds: number;
    backend_version: string;
    database: string;
  };
}

export interface Device {
  id: string | number;
  name: string;
  hostname: string;
  os: string;
  status: string;
  last_seen: string | null;
  created_at: string | null;
  revoked: boolean;
  platform_info: unknown;
  last_metrics: unknown;
}

export interface Task {
  id: string | number;
  device_id: string | number;
  command: string;
  status: string;
  result: unknown;
  created_at: string | null;
  completed_at: string | null;
}

export interface AuditEntry {
  id: string | number;
  actor: string;
  action: string;
  target: string | null;
  detail: unknown;
  created_at: string | null;
}

export interface AiResponse {
  action: string;
  message: string;
  data: unknown;
  requires_confirmation?: boolean;
}

export interface ManagedUser {
  id?: string | number;
  username: string;
  role: Role;
  mfa_enabled?: boolean;
  created_at?: string | null;
}

export const TASK_COMMANDS = [
  "system_info",
  "cpu_memory",
  "storage",
  "network_diagnostics",
  "software_inventory",
  "file_list",
  "file_download",
  "file_upload",
  "restart",
  "shutdown",
] as const;
export type TaskCommand = (typeof TASK_COMMANDS)[number];

const TOKEN_KEY = "gc_access_token";

export function apiBase(): string {
  const override = localStorage.getItem("gc_api_base");
  if (override) return override.replace(/\/$/, "");
  const { protocol, port } = window.location;
  if (protocol === "file:" || ["5173", "3000", "1234", "8080"].includes(port)) {
    return "http://127.0.0.1:8000";
  }
  return ""; // same origin
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(detail || `Request failed (${status})`);
    this.status = status;
    this.detail = detail;
  }
}

function detailToString(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const d = (body as Record<string, unknown>)["detail"];
    if (typeof d === "string") return d;
    if (d !== undefined) return JSON.stringify(d);
    const m = (body as Record<string, unknown>)["message"];
    if (typeof m === "string") return m;
  }
  if (typeof body === "string" && body.trim()) return body.trim();
  return fallback;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set("Content-Type", "application/json");
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);

  let res: Response;
  try {
    res = await fetch(`${apiBase()}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(
      0,
      `Cannot reach the backend at ${apiBase() || window.location.origin}. Is it running?`,
    );
  }
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  if (!res.ok) {
    throw new ApiError(res.status, detailToString(body, `Request failed (${res.status})`));
  }
  return body as T;
}

const post = <T>(path: string, payload?: unknown): Promise<T> =>
  request<T>(path, {
    method: "POST",
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
const get = <T>(path: string): Promise<T> => request<T>(path);

export const api = {
  login: (username: string, password: string, totp?: string) =>
    post<LoginResponse>("/api/auth/login", {
      username,
      password,
      ...(totp ? { totp } : {}),
    }),
  register: (username: string, password: string) =>
    post<unknown>("/api/auth/register", { username, password }),
  me: () => get<User>("/api/me"),
  mfaEnroll: () => post<{ secret: string; otpauth_uri: string }>("/api/auth/mfa/enroll"),
  mfaVerify: (code: string) => post<unknown>("/api/auth/mfa/verify", { code }),
  overview: () => get<Overview>("/api/overview"),
  devices: (os?: string, status?: string) => {
    const q = new URLSearchParams();
    if (os) q.set("os", os);
    if (status) q.set("status", status);
    const qs = q.toString();
    return get<Device[]>(`/api/devices${qs ? `?${qs}` : ""}`);
  },
  enrollToken: () =>
    post<{ enrollment_token: string; expires_at: string }>("/api/devices/enroll-token"),
  revokeDevice: (id: string | number) =>
    post<unknown>(`/api/devices/${encodeURIComponent(String(id))}/revoke`),
  disconnectDevice: (id: string | number) =>
    post<unknown>(`/api/devices/${encodeURIComponent(String(id))}/disconnect`),
  emergencyDisconnectAll: () => post<unknown>("/api/emergency/disconnect-all"),
  createTask: (
    deviceId: string | number,
    command: TaskCommand,
    params: Record<string, unknown>,
    confirm: boolean,
  ) =>
    post<Task>(`/api/devices/${encodeURIComponent(String(deviceId))}/tasks`, {
      command,
      params,
      confirm,
    }),
  tasks: () => get<Task[]>("/api/tasks"),
  audit: () => get<AuditEntry[]>("/api/audit"),
  aiCommand: (text: string, confirm: boolean) =>
    post<AiResponse>("/api/ai/command", { text, confirm }),
  listUsers: () => get<ManagedUser[]>("/api/users"),
  createUser: (username: string, password: string, role: Role) =>
    post<unknown>("/api/users", { username, password, role }),
};

/**
 * A created task may still be pending (the agent picks it up asynchronously).
 * Poll GET /api/tasks for the same id until it reaches a terminal status or
 * the timeout passes. Returns the freshest copy we saw — never invents a result.
 */
export async function waitForTask(task: Task, timeoutMs = 30_000): Promise<Task> {
  const terminal = new Set(["completed", "complete", "done", "failed", "error", "cancelled", "canceled"]);
  let current = task;
  const deadline = Date.now() + timeoutMs;
  while (!terminal.has(String(current.status).toLowerCase()) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const all = await api.tasks();
      const found = all.find((t) => String(t.id) === String(task.id));
      if (found) current = found;
    } catch {
      break; // surface the last known state rather than spinning forever
    }
  }
  return current;
}

// ---------- small formatting helpers (shared by views) ----------

export function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}

export function fmtUptime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

export function prettyJson(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.detail || e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
