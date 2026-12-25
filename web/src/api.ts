// Calls to the server: one helper that sends JSON with the right headers, the shapes the server answers with,
// and small helpers to show times and numbers.
import type {
  AskRequest, Attachment, Employee, Engine, HireRequest, Message, OfficeSettings, PermissionRequest, RecordEvent, Schedule, Task,
} from "../../src/types.ts";

export type { AskRequest, Attachment, Employee, HireRequest, Message, OfficeSettings, PermissionRequest, RecordEvent, Schedule, Task };

/** The office's Codex, as Settings shows it (`/api/codex`). */
/** One engine in Settings: the version this release was tried with, what runs now, and what is newer on npm. */
export interface EngineRow {
  engine: "claude" | "codex" | "opencode";
  tested: string;
  program: string | null;
  from: "env" | "office" | "path" | "bundled" | null;
  version: string | null;
  newer: string | null;
  installed: boolean;
  installing: boolean;
  kept: string[];
  note: string | null;
}
export interface EnginesView { engines: EngineRow[]; errors: Partial<Record<"codex" | "opencode", string>> }

export interface CodexStatus {
  installed: boolean;
  version: string | null;
  tested: string;
  sandbox: string | null;
  loggedIn: boolean;
  plan: string | null;
  loginCommand: string;
  problem: string | null;
}

/** A model Codex offers (`/api/codex/models`). */
/** The office's sign-in to Codex from the browser, by a one-time code. */
export interface CodexLoginView {
  state: "idle" | "waiting" | "done" | "failed";
  url: string | null;
  code: string | null;
  until: string | null;
  error: string | null;
}

export interface CodexModel { model: string; name: string; description: string; isDefault: boolean }

/** A provider the office can be logged in to (`/api/opencode/providers`): by API key here, or another way on the command line. */
export interface OpenCodeChoice { id: string; name: string; apiKey: boolean; other: string[] }

/** The office's OpenCode, as Settings and the hire form show it (`/api/opencode`, src/runtime/opencode-info.ts). */
export interface OpenCodeStatus {
  installed: boolean;
  version: string | null;
  tested: string;
  /** A provider other than OpenCode's own free offer is connected. */
  loggedIn: boolean;
  /** `free`: OpenCode's own free models, offered with no login. */
  providers: { id: string; name: string; models: { model: string; name: string }[]; free: boolean }[];
  /** provider/model; null with no login. */
  defaultModel: string | null;
  loginCommand: string;
  logoutCommand: string;
  problem: string | null;
}

/** An employee as `/api/floor` shows it: the saved fields plus live state. */
export interface EmployeeView extends Employee {
  live: string;
  /** How it runs: through the SDK, or as a live terminal the owner can watch and type into. */
  runtime: "sdk" | "terminal";
  /** Its terminal is running now. */
  terminalOpen: boolean;
  sessionId: string | null;
  pastSessions: string[];
  contextTokens: number | null;
  contextWindow: number;
  /** Mail and other items waiting to wake it. */
  waiting: number;
  turns: number;
  failures: number;
  lastTurnAt: string | null;
  lastError: string | null;
  guardLevel: number;
  waitingOn: string | null;
  /** Work tokens used in the last 24 hours, and the budget that holds for it (0: none). */
  tokensToday: number;
  tokenBudget: number;
}

export interface Floor {
  employees: EmployeeView[];
  archived: EmployeeView[];
  waitingOnOwner: number;
  /** `by: "owner"` is a pause the owner set; it has no end until the owner resumes. */
  pause: { until: string; reason: string; by?: "owner" } | null;
  /** Plans at their usage limit: only the employees on that plan wait; the others work on. */
  limits?: { engine: Engine; plan: string; who: string; until: string; reason: string }[];
  tokenSet: boolean;
  /** Where the token comes from: saved in the browser, set on the server, or not there. */
  tokenSource: "saved" | "server" | "none";
  /** The office's work tokens in the last 24 hours, and its budget (0: none). */
  budget: { used: number; limit: number };
  /** Terminal employees use the office's own Claude login, not the long-lived token. */
  projects: { name: string; git: boolean }[];
  running: string[];
  dataRoot: string;
}

export interface RecordPage {
  session: string | null;
  current: boolean;
  total: number;
  start: number;
  events: RecordEvent[];
  pastSessions: string[];
  sessionId: string | null;
}

export type HireAsk = HireRequest & { fromName: string; reportsToName: string };
export type QuestionAsk = AskRequest & { fromName: string };
export type PermissionAsk = PermissionRequest & { fromName: string };
export type OwnerMail = Message & { fromName: string };
export interface Asks {
  hires: HireAsk[];
  asks: QuestionAsk[];
  permissions: PermissionAsk[];
  mail: OwnerMail[];
  /** Mail to the owner that arrived since the owner last opened the Asks page. */
  unreadMail: number;
}

/** Something a backup left out on purpose: made again by a tool, listed in Settings, or larger than the cap. */
export interface BackupSkipped { path: string; bytes: number; why: string }
export interface BackupRow { name: string; bytes: number; time: string; skipped: { count: number; bytes: number; largest: BackupSkipped[] } | null }
export interface BackupsView { backups: BackupRow[]; busy: boolean }
export interface BackupMade {
  name: string;
  bytes: number;
  counts: { employees: number; messages: number; tasks: number; sessions: number; files: number; bytes: number };
  interrupted: string[];
  leftOut: number;
  skipped: BackupSkipped[];
}

export type FeedMessage = Message & { fromName: string; toName: string };
export type TaskRow = Task & { ownerName: string | null };

export interface SettingsView {
  settings: OfficeSettings;
  schedules: Schedule[];
  /** When each schedule last fired, by schedule id. */
  scheduleState: Record<string, string>;
  username: string;
  /** The built-in house rules, shown when the owner has not written their own. */
  defaultHouseRules: string;
}

export interface UsageView {
  byEmployee: Record<string, { name: string; turns: number; costUsd: number; input: number; output: number; cached: number }>;
  note: string;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let onLoggedOut: () => void = () => {};
/** The app registers what to do when the server says the login is gone. */
export function setLoggedOutHandler(fn: () => void): void {
  onLoggedOut = fn;
}

async function readAnswer<T>(res: Response, path: string): Promise<T> {
  let data: unknown = null;
  try { data = await res.json(); } catch { /* not JSON: handled below */ }
  if (!res.ok) {
    const text = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `The server answered ${res.status}.`;
    if (res.status === 401 && path !== "/api/login") onLoggedOut();
    throw new ApiError(res.status, text);
  }
  return data as T;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: method === "GET" ? {} : { "X-Office": "1", "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError(0, "Cannot reach the server.");
  }
  return readAnswer<T>(res, path);
}

export const api = {
  get: <T>(path: string) => send<T>("GET", path),
  post: <T = { ok: true }>(path: string, body?: unknown) => send<T>("POST", path, body),
  patch: <T>(path: string, body: unknown) => send<T>("PATCH", path, body),
  put: <T>(path: string, body: unknown) => send<T>("PUT", path, body),
  del: <T = { ok: true }>(path: string) => send<T>("DELETE", path),

  /** Send one file's bytes; it is kept under the message id until the message is sent. */
  async upload(employee: string, message: string, file: File): Promise<Attachment> {
    const path = `/api/employees/${encodeURIComponent(employee)}/upload?message=${encodeURIComponent(message)}&name=${encodeURIComponent(file.name || "file")}`;
    let res: Response;
    try {
      res = await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Office": "1", "content-type": "application/octet-stream" },
        body: file,
      });
    } catch {
      throw new ApiError(0, "The upload did not go through. The file may be too large.");
    }
    return readAnswer<Attachment>(res, path);
  },
};

/** The text of anything thrown, for showing on screen. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A link that opens a file inside the office's folders. `path` is relative to the data folder. */
export function fileUrl(path: string, download = false): string {
  return `/api/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;
}

/** A new message id: "m-" and random letters and digits. */
export function newMessageId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let out = "m-";
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

// ---- showing things ----

const two = (n: number) => String(n).padStart(2, "0");

/** A time: only the clock for today, the date too for other days. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return clock;
  const day = d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${day}, ${clock}`;
}

/** The full date and time, for a tooltip. */
export function fullTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** A token count in short form: 950, 12.3k, 1.2M. */
export function tokens(n: number | null | undefined): string {
  if (n == null) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function cost(usd: number): string {
  return `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A short form of a long session id. */
export function shortId(id: string | null): string {
  if (!id) return "none";
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}
