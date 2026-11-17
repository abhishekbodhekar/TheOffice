// The store: the only code that reads and writes the data folder.
import fs from "node:fs";
import path from "node:path";
import { appendLine, newId, nowIso, readJson, readLines, writeAtomic, writeJson } from "./files.ts";
import type {
  AskRequest, Attachment, Control, Schedule, Employee, EmployeeState, HireRequest, Message, PermissionRequest, Task, OfficeSettings, QueueItem, RecordEvent, WakeSource,
} from "../types.ts";

export const FORMAT_VERSION = 1;
/** Record file used until a new session's id is known; then renamed to that id. */
const NEW_SESSION = "_new";

const DEFAULT_SETTINGS: OfficeSettings = {
  formatVersion: FORMAT_VERSION,
  runSlots: 6,
  maxUploadBytes: 50 * 1024 * 1024,
  defaultModel: "sonnet",
  permissionTimeoutMs: 10 * 60_000,
  allowedCommands: [
    "git", "npm", "npx", "node", "pnpm", "yarn", "tsc", "python", "python3", "pip", "pytest", "make", "cargo", "go",
    "ls", "cat", "head", "tail", "grep", "rg", "find", "wc", "pwd", "echo", "diff", "sort", "uniq", "which", "mkdir", "touch", "date",
    "cd", "sed", "awk", "printf", "cp", "mv", "tr", "cut", "test", "true", "false", "basename", "dirname", "realpath", "stat", "du", "tee", "jq", "xargs", "env",
    "od", "xxd", "hexdump", "file", "nl", "tree", "cmp", "column", "seq", "sha256sum", "shasum", "md5sum",
  ],
  tempsPerEmployee: 2,
  tempsFloor: 6,
  loopLimit: 8,
  errorLimit: 5,
  outputTokensPerMinute: 60_000,
  stallMs: 15 * 60_000,
  compactAt200k: 100_000,
  compactAt1m: 300_000,
  compactEveryMs: 10 * 60_000,
};

const EMPTY_STATE: EmployeeState = {
  sessionId: null, pastSessions: [], lock: null, contextTokens: null,
  lastTurnAt: null, lastError: null, turns: 0, failures: 0, retryAt: null, redeliver: [], waitingOn: null,
  guardLevel: 0, compactDue: false, clearDue: false, lastCompactAt: null,
};

const KINDS: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown",
  ".json": "application/json", ".csv": "text/csv", ".zip": "application/zip",
  ".html": "text/html", ".log": "text/plain",
};

export class Store {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  // ---- paths (absolute, built at run time; never stored) ----
  p(...parts: string[]): string { return path.join(this.root, ...parts); }
  employeeDir(id: string): string { return this.p("employees", id); }
  claudeHome(): string { return this.p("claude-home"); }
  transcript(id: string, sessionId: string): string {
    return this.p("claude-home", "projects", id, `${sessionId}.jsonl`);
  }

  // ---- office ----
  isInitialised(): boolean { return fs.existsSync(this.p("office.json")); }

  init(): void {
    for (const d of ["employees", "messages", "requests/hire", "requests/ask", "requests/permission", "control", "projects", "claude-home", "backups"]) {
      fs.mkdirSync(this.p(d), { recursive: true });
    }
    if (!fs.existsSync(this.p("office.json"))) writeJson(this.p("office.json"), DEFAULT_SETTINGS);
    if (!fs.existsSync(this.p("registry.json"))) writeJson(this.p("registry.json"), { employees: [] });
  }

  settings(): OfficeSettings {
    return { ...DEFAULT_SETTINGS, ...readJson<Partial<OfficeSettings>>(this.p("office.json"), {}) };
  }

  saveSettings(s: OfficeSettings): void {
    writeJson(this.p("office.json"), { ...s, formatVersion: FORMAT_VERSION });
  }

  /** Called after each log line is written. The web server uses it to tell open browsers something changed. */
  onLog: ((line: { t: string; event: string } & Record<string, unknown>) => void) | null = null;

  log(event: string, data: Record<string, unknown> = {}): void {
    const line = { t: nowIso(), event, ...data };
    appendLine(this.p("log.jsonl"), line);
    this.onLog?.(line);
  }

  logUsage(line: Record<string, unknown>): void {
    appendLine(this.p("usage.jsonl"), { t: nowIso(), ...line });
  }

  // ---- registry ----
  employees(): Employee[] {
    return readJson<{ employees: Employee[] }>(this.p("registry.json"), { employees: [] }).employees;
  }

  employee(id: string): Employee | undefined {
    return this.employees().find((e) => e.id === id);
  }

  addEmployee(input: Partial<Employee> & { name: string; role: string }, by = "owner"): Employee {
    const all = this.employees();
    const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "employee";
    const emp: Employee = {
      id: newId(slug),
      name: input.name,
      role: input.role,
      instructions: input.instructions ?? "",
      reportsTo: input.reportsTo ?? "owner",
      isFloorManager: input.isFloorManager ?? false,
      model: input.model ?? this.settings().defaultModel,
      project: input.project ?? null,
      allowedTools: input.allowedTools ?? [],
      kind: input.kind ?? "employee",
      status: "active",
      createdAt: nowIso(),
      ...(input.startedBy ? { startedBy: input.startedBy } : {}),
      ...(input.objective ? { objective: input.objective } : {}),
    };
    if (emp.project && !fs.existsSync(this.p("projects", emp.project))) throw new Error(`no such project: ${emp.project}`);
    if (emp.reportsTo !== "owner" && !all.some((e) => e.id === emp.reportsTo)) {
      throw new Error(`reportsTo names no employee: ${emp.reportsTo}`);
    }
    writeJson(this.p("registry.json"), { employees: [...all, emp] });
    const dir = this.employeeDir(emp.id);
    for (const d of ["inbox/done", "events", "uploads"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    this.writeIdentity(emp);
    if (!fs.existsSync(path.join(dir, "memory.md"))) {
      writeAtomic(path.join(dir, "memory.md"), "# Memory\n\n## Rules\n\n## Facts\n");
    }
    if (!fs.existsSync(path.join(dir, "handoff.md"))) writeAtomic(path.join(dir, "handoff.md"), "# Handoff\n");
    this.log("employee-created", { employee: emp.id, kind: emp.kind, by });
    return emp;
  }

  updateEmployee(id: string, change: Partial<Omit<Employee, "id" | "createdAt">>): Employee {
    const all = this.employees();
    const i = all.findIndex((e) => e.id === id);
    if (i < 0) throw new Error(`no such employee: ${id}`);
    const next = { ...all[i]!, ...change };
    if (change.project && !fs.existsSync(this.p("projects", change.project))) throw new Error(`no such project: ${change.project}`);
    if (change.reportsTo !== undefined && change.reportsTo !== "owner") {
      if (!all.some((e) => e.id === change.reportsTo)) throw new Error(`reportsTo names no employee: ${change.reportsTo}`);
      // Walk up from the new manager: reaching this employee would make a circle.
      for (let cur = change.reportsTo, n = 0; cur !== "owner" && n < 1000; n++) {
        if (cur === id) throw new Error("that would make a circle in the reporting line");
        cur = all.find((e) => e.id === cur)?.reportsTo ?? "owner";
      }
    }
    all[i] = next;
    writeJson(this.p("registry.json"), { employees: all });
    this.writeIdentity(next);
    this.log("employee-updated", { employee: id, fields: Object.keys(change), by: "owner" });
    return next;
  }

  private writeIdentity(e: Employee): void {
    const boss = e.reportsTo === "owner" ? "the owner" : (this.employee(e.reportsTo)?.name ?? e.reportsTo);
    const text = [
      `# ${e.name}`, "",
      `- Id: ${e.id}`, `- Role: ${e.role}`, `- Reports to: ${boss}`, "",
      e.instructions ? `## Instructions\n\n${e.instructions}\n` : "",
      "_Written by The Office from the registry. Do not edit._", "",
    ].join("\n");
    writeAtomic(path.join(this.employeeDir(e.id), "identity.md"), text);
  }

  // ---- live state ----
  state(id: string): EmployeeState {
    return { ...EMPTY_STATE, ...readJson<Partial<EmployeeState>>(path.join(this.employeeDir(id), "state.json"), {}) };
  }

  setState(id: string, change: Partial<EmployeeState>): EmployeeState {
    const next = { ...this.state(id), ...change };
    writeJson(path.join(this.employeeDir(id), "state.json"), next);
    return next;
  }

  // ---- queue (the inbox folder) ----
  enqueue(id: string, item: { source: WakeSource; from: string; text: string; attachments?: Attachment[]; id?: string; message?: Message }): QueueItem {
    if (!this.employee(id)) throw new Error(`no such employee: ${id}`);
    const q: QueueItem = {
      id: item.id ?? newId("m"), source: item.source, from: item.from, text: item.text,
      attachments: item.attachments ?? [], time: nowIso(),
      ...(item.message ? { message: item.message } : {}),
    };
    writeJson(path.join(this.employeeDir(id), "inbox", `${q.id}.json`), q);
    this.log("queued", { employee: id, item: q.id, source: q.source, from: q.from });
    return q;
  }

  /** Waiting items, oldest first. */
  queue(id: string): QueueItem[] {
    const dir = path.join(this.employeeDir(id), "inbox");
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const items: QueueItem[] = [];
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      try { items.push(readJson<QueueItem>(path.join(dir, n), null as never)); } catch { /* damaged: skip */ }
    }
    return items.filter(Boolean).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.id.localeCompare(b.id)));
  }

  markDelivered(id: string, itemIds: string[]): void {
    const dir = path.join(this.employeeDir(id), "inbox");
    fs.mkdirSync(path.join(dir, "done"), { recursive: true });
    for (const itemId of itemIds) {
      try { fs.renameSync(path.join(dir, `${itemId}.json`), path.join(dir, "done", `${itemId}.json`)); } catch { /* already moved */ }
    }
  }

  // ---- messages (kept for good; the feed) ----
  saveMessage(m: Message): void {
    writeJson(this.p("messages", `${m.id}.json`), m);
  }

  message(id: string): Message | undefined {
    if (!/^[\w-]+$/.test(id)) return undefined;
    return readJson<Message | undefined>(this.p("messages", `${id}.json`), undefined);
  }

  /** Every message, oldest first. */
  messages(): Message[] {
    let names: string[];
    try { names = fs.readdirSync(this.p("messages")); } catch { return []; }
    return names.filter((n) => n.endsWith(".json"))
      .map((n) => readJson<Message>(this.p("messages", n), null as never))
      .filter(Boolean)
      .sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  }

  // ---- floor pause, schedules, owner commands ----
  /** Set when the Claude plan's usage limit is reached: no turn starts before `until`. */
  pause(): { until: string; reason: string } | null {
    return readJson<{ until: string; reason: string } | null>(this.p("pause.json"), null);
  }

  setPause(p: { until: string; reason: string } | null): void {
    if (p) writeJson(this.p("pause.json"), p);
    else fs.rmSync(this.p("pause.json"), { force: true });
  }

  schedules(): Schedule[] {
    return readJson<{ schedules: Schedule[] }>(this.p("schedules.json"), { schedules: [] }).schedules;
  }

  saveSchedules(schedules: Schedule[]): void {
    writeJson(this.p("schedules.json"), { schedules });
  }

  /** When each schedule last fired. Written by the server only. */
  scheduleState(): Record<string, string> {
    return readJson<Record<string, string>>(this.p("schedule-state.json"), {});
  }

  saveScheduleState(s: Record<string, string>): void {
    writeJson(this.p("schedule-state.json"), s);
  }

  addControl(type: Control["type"], employee: string): void {
    const c: Control = { id: newId("c"), type, employee };
    writeJson(this.p("control", `${c.id}.json`), c);
  }

  /** Read and remove every waiting command. */
  takeControls(): Control[] {
    let names: string[];
    try { names = fs.readdirSync(this.p("control")).filter((n) => n.endsWith(".json")).sort(); } catch { return []; }
    const out: Control[] = [];
    for (const n of names) {
      const f = this.p("control", n);
      try { out.push(readJson<Control>(f, null as never)); } catch { /* damaged */ }
      fs.rmSync(f, { force: true });
    }
    return out.filter(Boolean);
  }

  // ---- tasks and requests ----
  tasks(): Task[] {
    return readJson<{ tasks: Task[] }>(this.p("tasks.json"), { tasks: [] }).tasks;
  }

  saveTasks(tasks: Task[]): void {
    writeJson(this.p("tasks.json"), { tasks });
  }

  private requests<T extends { time: string }>(kind: "hire" | "ask" | "permission"): T[] {
    let names: string[];
    try { names = fs.readdirSync(this.p("requests", kind)); } catch { return []; }
    return names.filter((n) => n.endsWith(".json"))
      .map((n) => readJson<T>(this.p("requests", kind, n), null as never))
      .filter(Boolean)
      .sort((a, b) => a.time.localeCompare(b.time));
  }

  hireRequests(): HireRequest[] { return this.requests<HireRequest>("hire"); }
  askRequests(): AskRequest[] { return this.requests<AskRequest>("ask"); }
  saveHire(r: HireRequest): void { writeJson(this.p("requests", "hire", `${r.id}.json`), r); }
  saveAsk(r: AskRequest): void { writeJson(this.p("requests", "ask", `${r.id}.json`), r); }
  permissionRequests(): PermissionRequest[] { return this.requests<PermissionRequest>("permission"); }
  savePermission(r: PermissionRequest): void { writeJson(this.p("requests", "permission", `${r.id}.json`), r); }

  // ---- attached files ----
  /** Copy a file into the employee's uploads and describe it. `messageId` groups one message's files. */
  saveUpload(id: string, messageId: string, sourceFile: string, name = path.basename(sourceFile)): Attachment {
    const size = fs.statSync(sourceFile).size;
    const max = this.settings().maxUploadBytes;
    if (size > max) throw new Error(`${name} is ${size} bytes; the limit is ${max}`);
    // Keep only the last part of the name, so a name can never climb out of the uploads folder.
    const safe = path.posix.basename(name.replace(/\\/g, "/")).replace(/\0/g, "").replace(/^\.+/, "_") || "file";
    const rel = path.posix.join("uploads", messageId, safe);
    const dest = path.join(this.employeeDir(id), rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(sourceFile, dest);
    return { path: rel, name: safe, size, kind: KINDS[path.extname(safe).toLowerCase()] ?? "application/octet-stream" };
  }

  // ---- conversation record ----
  private recordFile(id: string, sessionId: string | null): string {
    return path.join(this.employeeDir(id), "events", `${sessionId ?? NEW_SESSION}.jsonl`);
  }

  record(id: string, sessionId: string | null, event: RecordEvent): void {
    appendLine(this.recordFile(id, sessionId), event);
  }

  /** Once a new session's id is known, move what was recorded before it under that id. */
  adoptNewSessionRecord(id: string, sessionId: string): void {
    const from = this.recordFile(id, null);
    if (!fs.existsSync(from)) return;
    const to = this.recordFile(id, sessionId);
    if (fs.existsSync(to)) {
      fs.appendFileSync(to, fs.readFileSync(from));
      fs.rmSync(from);
    } else {
      fs.renameSync(from, to);
    }
  }

  readRecord(id: string, sessionId: string | null): RecordEvent[] {
    return readLines<RecordEvent>(this.recordFile(id, sessionId));
  }
}
