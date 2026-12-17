// The store: the only code that reads and writes the data folder.
import fs from "node:fs";
import path from "node:path";
import { appendLine, newId, nowIso, readJson, readLines, writeAtomic, writeJson } from "./files.ts";
import { STANDUP_TEXT } from "../engine/heartbeat.ts";
import type {
  AskRequest, Attachment, Control, Engine, Schedule, Employee, EmployeeState, HireRequest, Message, PermissionRequest, Task, OfficeSettings, QueueItem, RecordEvent, WakeSource,
} from "../types.ts";

export const FORMAT_VERSION = 1;
/** Record file used until a new session's id is known; then renamed to that id. */
const NEW_SESSION = "_new";
/** Breaks ties between queue items written in the same millisecond, so they keep the order they came in. */
let queueSeq = 0;

const DEFAULT_SETTINGS: OfficeSettings = {
  formatVersion: FORMAT_VERSION,
  runSlots: 6,
  maxUploadBytes: 50 * 1024 * 1024,
  defaultModel: "sonnet",
  permissions: "ask",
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
  heartbeat: true,
  heartbeatQuietMs: 5 * 60_000,
  handoffKeep: 12,
  memoryCapKb: 48,
  rulesCapKb: 48,
  budgetOfficeTokens: 0,
  budgetEmployeeTokens: 0,
  tempIdleMs: 30 * 60_000,
  tempMaxTokens: 0,
  taskDoneKeepDays: 7,
  backupEveryHours: 0,
  backupsKeep: 7,
  backupMaxFileMb: 100,
  backupSkip: [],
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

export interface FloorPause { until: string; reason: string; by?: "owner" }
/** One plan's usage limit: the employees on that engine's login start no turn before `until`. */
export interface PlanHold { until: string; reason: string; employee: string }
/** The `until` of a pause that only the owner ends. */
export const NO_END = "9999-12-31T00:00:00.000Z";

/** The floor manager: one per office, made with the office, always called Michael. */
export const FLOOR_MANAGER_ID = "michael";
const FLOOR_MANAGER = {
  name: "Michael",
  role: "Floor manager. Takes the owner's goals, hands the work to the right people, follows it up and reports back.",
  instructions: [
    "You are the owner's single point of contact for the whole floor.",
    "",
    "When the owner gives you a goal:",
    "1. Make sure you understand the result wanted. If something essential is unclear, ask the owner once with ask_owner; do not guess, and do not ask about details you can decide yourself.",
    "2. Split the goal into jobs and hand each one to the right lead or employee with a `request`. Say what the result is, what to use and read, and where the job ends.",
    "3. Follow every job you handed out. Chase what has gone quiet, and settle conflicts between people or teams.",
    "4. Check the result yourself before you call it done, then tell the owner in plain words: what was done, where it is, and what is still open.",
    "",
    "REVIEW. Every `done` reported to you is reviewed by you with the `review` skill before it counts: on a git project read the whole change (git log and git diff of the commits it names) and run its done checks and tests yourself, in your own checkout: clone the project's shared repository (projects/<project>/repo in the office's data folder) into your own folder and check out the commits there; never run them in the author's working copy, where anything that writes needs the owner's word. A summary of what the author checked is not a review. Close the office's review record with review_close: accept, saying the range you read and what you ran, or send it back with each thing to fix.",
    "",
    "You do not write code or build things yourself. That does not excuse you from reading it: reviewing code is your job. If nobody on the floor can do a job, ask the owner for a new employee with request_hire and say why.",
    "Keep the owner's time: report results and real blockers, not every step.",
  ].join("\n"),
};

export class Store {
  readonly root: string;
  /** Where each Codex conversation file was found, by thread id. */
  private readonly rollouts = new Map<string, string>();

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  // ---- paths (absolute, built at run time; never stored) ----
  p(...parts: string[]): string { return path.join(this.root, ...parts); }
  employeeDir(id: string): string { return this.p("employees", id); }
  claudeHome(): string { return this.p("claude-home"); }
  /** Codex's own folder for the office (CODEX_HOME): its login, settings and conversations. */
  codexHome(): string { return this.p("codex-home"); }
  /** OpenCode's folder for the office: its login, the OpenCode employees' settings, databases and logs. */
  opencodeHome(): string { return this.p("opencode-home"); }
  transcript(id: string, sessionId: string): string {
    const engine = this.employee(id)?.engine;
    if (engine === "codex") return this.codexTranscript(sessionId);
    // OpenCode keeps every session of an employee in one database (opencode-home/db/<id>.db, as the runtime names it).
    if (engine === "opencode") return path.join(this.opencodeHome(), "db", `${id}.db`);
    return this.p("claude-home", "projects", id, `${sessionId}.jsonl`);
  }
  /** Codex keeps a conversation in codex-home/sessions/<year>/<month>/<day>/rollout-<time>-<thread id>.jsonl.
   *  The path of one that is not there (yet) is given in the same folder, so a check for it fails. */
  codexTranscript(threadId: string): string {
    const root = this.p("codex-home", "sessions");
    const known = this.rollouts.get(threadId);
    if (known && fs.existsSync(known)) return known;
    const end = `-${threadId}.jsonl`;
    const down = (dir: string, depth: number): string | null => {
      let names: string[];
      try { names = fs.readdirSync(dir).sort().reverse(); } catch { return null; } // newest first
      for (const n of names) {
        const p = path.join(dir, n);
        if (depth === 3) { if (n.endsWith(end)) return p; continue; }
        const hit = down(p, depth + 1);
        if (hit) return hit;
      }
      return null;
    };
    const hit = /^[\w-]+$/.test(threadId) ? down(root, 0) : null;
    if (hit) this.rollouts.set(threadId, hit);
    return hit ?? path.join(root, `rollout${end}`);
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

  /** Every office has one floor manager, Michael. Make him if he is not there. */
  ensureFloorManager(): Employee {
    let fm = this.employees().find((e) => e.isFloorManager);
    if (!fm) {
      fm = this.addEmployee({ ...FLOOR_MANAGER, id: FLOOR_MANAGER_ID, isFloorManager: true, reportsTo: "owner" }, "office");
    }
    // His role and instructions are the office's, not the owner's (they cannot be edited): an older office gets the current ones.
    if (fm.instructions !== FLOOR_MANAGER.instructions || fm.role !== FLOOR_MANAGER.role) {
      const all = this.employees().map((e) => (e.id === fm!.id ? { ...e, role: FLOOR_MANAGER.role, instructions: FLOOR_MANAGER.instructions } : e));
      writeJson(this.p("registry.json"), { employees: all });
      fm = all.find((e) => e.id === fm!.id)!;
      this.writeIdentity(fm);
      this.log("employee-updated", { employee: fm.id, fields: ["instructions"], by: "office" });
    }
    // His hourly stand-up comes with him, once. The owner may delete it; it is not made again.
    const set = this.settings();
    if (!set.standupSeeded) {
      this.saveSchedules([...this.schedules(), { id: "standup", employee: fm.id, everyMinutes: 60, text: STANDUP_TEXT, createdAt: nowIso(), kind: "standup" }]);
      this.saveSettings({ ...set, standupSeeded: true });
    }
    return fm;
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
      id: input.id ?? newId(slug),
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
      // A live terminal unless SDK is asked for. A temp is short-lived and nobody watches it, so it runs as SDK when there is a token for that.
      // (OFFICE_DEFAULT_RUNTIME=sdk is for the live test scripts.)
      // A Codex or OpenCode employee runs in the background unless a terminal is asked for.
      runtime: input.engine === "codex" || input.engine === "opencode" ? input.runtime ?? "sdk" : input.runtime ?? ((input.kind === "temp" && process.env.CLAUDE_CODE_OAUTH_TOKEN) || process.env.OFFICE_DEFAULT_RUNTIME === "sdk" ? "sdk" : "terminal"),
      ...(input.permissions ? { permissions: input.permissions } : {}),
      ...(input.engine && input.engine !== "claude" ? { engine: input.engine } : {}),
      ...(input.startedBy ? { startedBy: input.startedBy } : {}),
      ...(input.objective ? { objective: input.objective } : {}),
    };
    if (all.some((e) => e.id === emp.id)) throw new Error(`there is already an employee with the id ${emp.id}`);
    if (emp.isFloorManager && all.some((e) => e.isFloorManager)) throw new Error("there is already a floor manager");
    if (emp.project && !fs.existsSync(this.p("projects", emp.project))) throw new Error(`no such project: ${emp.project}`);
    if (emp.reportsTo !== "owner" && !all.some((e) => e.id === emp.reportsTo)) {
      throw new Error(`reportsTo names no employee: ${emp.reportsTo}`);
    }
    writeJson(this.p("registry.json"), { employees: [...all, emp] });
    const dir = this.employeeDir(emp.id);
    for (const d of ["inbox/done", "events", "uploads"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    this.writeIdentity(emp);
    if (!fs.existsSync(path.join(dir, "memory.md"))) {
      writeAtomic(path.join(dir, "memory.md"), "# Memory\n\n## Rules (never moved)\n\n## Facts\n");
    }
    if (!fs.existsSync(path.join(dir, "handoff.md"))) writeAtomic(path.join(dir, "handoff.md"), "# Handoff\n");
    this.log("employee-created", { employee: emp.id, kind: emp.kind, by });
    return emp;
  }

  updateEmployee(id: string, change: Partial<Omit<Employee, "id" | "createdAt">>): Employee {
    const all = this.employees();
    const i = all.findIndex((e) => e.id === id);
    if (i < 0) throw new Error(`no such employee: ${id}`);
    if (all[i]!.isFloorManager) {
      // The floor manager is fixed. The owner may change its model, and pause or start it; nothing else.
      const fixed = Object.keys(change).filter((k) => !["model", "runtime", "permissions", "status", "allowedTools", "tokensPerDay", "toolServers", "skills"].includes(k));
      if (fixed.length) throw new Error(`the floor manager's ${fixed.join(", ")} cannot be changed; only its model, how it runs and its permissions can`);
      if (change.status === "archived") throw new Error("the floor manager cannot be archived");
    } else if ((change as Partial<Employee>).isFloorManager) throw new Error("an employee cannot be made the floor manager");
    // The engine is chosen at hire and never changes: a Claude conversation cannot carry on in Codex, nor the other way.
    if ("engine" in change && (change.engine ?? "claude") !== (all[i]!.engine ?? "claude")) throw new Error("an employee's engine is set at hire and cannot be changed");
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

  /**
   * Take an employee off the books for good: its folder, its sessions and its schedules go.
   * Whoever reported to it now reports to its manager. Messages it sent stay in the feed.
   */
  dropEmployee(id: string): Employee {
    const all = this.employees();
    const gone = all.find((e) => e.id === id);
    if (!gone) throw new Error(`no such employee: ${id}`);
    if (gone.isFloorManager) throw new Error("the floor manager cannot be deleted");
    const rest = all.filter((e) => e.id !== id).map((e) => ({
      ...e,
      ...(e.reportsTo === id ? { reportsTo: gone.reportsTo } : {}),
      ...(e.startedBy === id ? { startedBy: gone.reportsTo } : {}), // its temps now answer to its manager
    }));
    writeJson(this.p("registry.json"), { employees: rest });
    for (const e of rest) if (all.find((a) => a.id === e.id)!.reportsTo === id) this.writeIdentity(e);
    this.saveSchedules(this.schedules().filter((s) => s.employee !== id));
    // Nothing of it may keep waiting on the owner.
    const at = nowIso();
    for (const h of this.hireRequests()) if (h.from === id && h.status === "open") this.saveHire({ ...h, status: "declined", answer: "the employee who asked was deleted", answeredAt: at });
    for (const a of this.askRequests()) if (a.from === id && a.status === "open") this.saveAsk({ ...a, status: "answered", answer: "(the employee who asked was deleted)", answeredAt: at });
    for (const p of this.permissionRequests()) if (p.from === id && p.status === "open") this.savePermission({ ...p, status: "expired", answeredAt: at });
    fs.rmSync(this.employeeDir(id), { recursive: true, force: true });
    fs.rmSync(this.p("claude-home", "projects", id), { recursive: true, force: true });
    this.log("employee-deleted", { employee: id, name: gone.name, by: "owner" });
    return gone;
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
    const file = path.join(this.employeeDir(id), "state.json");
    try { return { ...EMPTY_STATE, ...readJson<Partial<EmployeeState>>(file, {}) }; }
    catch {
      // A damaged state file (it sits in the employee's own folder) must not stop the whole floor: set it aside and start clean.
      try { fs.renameSync(file, `${file}.damaged-${Date.now()}`); } catch { /* gone already */ }
      this.log("state-damaged", { employee: id });
      return { ...EMPTY_STATE };
    }
  }

  setState(id: string, change: Partial<EmployeeState>): EmployeeState {
    const next = { ...this.state(id), ...change };
    writeJson(path.join(this.employeeDir(id), "state.json"), next);
    return next;
  }

  // ---- queue (the inbox folder) ----
  enqueue(id: string, item: { source: WakeSource; from: string; text: string; attachments?: Attachment[]; id?: string; message?: Message; quiet?: boolean }): QueueItem {
    if (!this.employee(id)) throw new Error(`no such employee: ${id}`);
    const q: QueueItem = {
      id: item.id ?? newId("m"), source: item.source, from: item.from, text: item.text,
      attachments: item.attachments ?? [], time: nowIso(), seq: ++queueSeq,
      ...(item.message ? { message: item.message } : {}),
      ...(item.quiet ? { quiet: true } : {}),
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
    return items.filter(Boolean).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : (a.seq ?? 0) - (b.seq ?? 0) || a.id.localeCompare(b.id)));
  }

  /** How many items wait that will start a turn. A quiet notice is not counted: it waits for the next wake. */
  waitingCount(id: string): number {
    return this.queue(id).filter((i) => !i.quiet).length;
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
      .map((n) => { try { return readJson<Message>(this.p("messages", n), null as never); } catch { return null as never; } }) // a damaged file is skipped
      .filter(Boolean)
      .sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  }

  // ---- floor pause, schedules, owner commands ----
  /** No turn starts before `until`. Set by the owner (`by: "owner"`, no end); an office before 17 Dec also set it at a plan's usage limit. */
  pause(): FloorPause | null {
    return readJson<FloorPause | null>(this.p("pause.json"), null);
  }

  setPause(p: FloorPause | null): void {
    if (p) writeJson(this.p("pause.json"), p);
    else fs.rmSync(this.p("pause.json"), { force: true });
  }

  /** The plans whose usage limit was reached, by engine: each engine's employees share one login, so one plan. */
  planHolds(): Partial<Record<Engine, PlanHold>> {
    return readJson<Partial<Record<Engine, PlanHold>>>(this.p("plan-holds.json"), {});
  }

  setPlanHold(engine: Engine, hold: PlanHold | null): void {
    const all = this.planHolds();
    if (hold) all[engine] = hold;
    else delete all[engine];
    if (Object.keys(all).length) writeJson(this.p("plan-holds.json"), all);
    else fs.rmSync(this.p("plan-holds.json"), { force: true });
  }

  /** The time up to which the owner has seen the mail sent to them. */
  ownerSeen(): string {
    return readJson<{ until: string }>(this.p("owner-seen.json"), { until: "" }).until;
  }

  setOwnerSeen(until: string): void {
    writeJson(this.p("owner-seen.json"), { until });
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
      .map((n) => { try { return readJson<T>(this.p("requests", kind, n), null as never); } catch { return null as never; } })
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
  /** The office's own record of one of an employee's sessions: every turn it saw, whatever the engine. */
  recordPath(id: string, sessionId: string): string { return this.recordFile(id, sessionId); }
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
