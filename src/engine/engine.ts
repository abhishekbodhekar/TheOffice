// The engine: decides who runs next, runs turns, keeps the lock, applies the guardrails, and recovers after a crash.
import { houseText } from "./rules.ts";
import fs from "node:fs";
import { newId, nowIso } from "../store/files.ts";
import type { PlanHold, Store } from "../store/store.ts";
import type { LooseEvent, Runtime, RuntimeEvent, SessionSpec, TurnOutcome } from "../runtime/types.ts";
import type { Employee, Engine as EngineName, Lock, RecordEvent } from "../types.ts";
import { realProcs, type Procs } from "./proc.ts";
import { RECOVERY_TEXT, floorLines, floorPart, standingText, wakeBody, wakePrompt } from "./wake.ts";
import { officeTools, sendMessage } from "./mail.ts";
import { toolId } from "../runtime/types.ts";
import { isLead, leadText, reportsOf, retireTemp, roster, rosterMark, teamTools, tellManager, tempDone, tempText } from "./team.ts";
import { ensureWorkspace } from "./projects.ts";
import { digest, floorMoved, heartbeatDue } from "./heartbeat.ts";
import { BASE_TOOLS, askPermission, commandRules, levelFor } from "./permissions.ts";
import { boundary } from "./boundary.ts";
import { Budget } from "./budget.ts";
import { serversFor } from "../tool-servers.ts";
import { skillsOffFor, syncSkills } from "../skills.ts";
import { upkeep, writeLastSession } from "./upkeep.ts";
import path from "node:path";
import { CLEAR_TEXT, KEEP_NOTE, TurnGuard, guardNotice, type Trip } from "./guard.ts";

const MAX_RESULT_CHARS = 20_000;
const MAX_FAILURES = 5;
/** A waiting item longer than this goes into the wake as its start and a file path. */
const MAX_ITEM_CHARS = 16_000;

/** Whose plan each engine's employees run on, as the owner knows it. */
export const PLAN_NAME: Record<EngineName, string> = { claude: "the Claude plan", codex: "the ChatGPT plan", opencode: "the OpenCode login" };
/** The employees a plan's usage limit holds. */
export const ENGINE_FOLK: Record<EngineName, string> = { claude: "Claude employees", codex: "Codex employees", opencode: "OpenCode employees" };

export interface EngineOptions {
  pollMs?: number;
  procs?: Procs;
  /** First wait after a failed turn; doubles each time, up to 10 minutes. */
  retryBaseMs?: number;
  onEvent?: (employeeId: string, event: RecordEvent) => void;
}

/** What a turn is for: the employee's work, a compact of its context, or the last turn before a clear. */
type Mode = "work" | "compact" | "clear";
/** Why a running turn was cut. */
type Cut = "stop" | "owner" | "stall" | "guard" | "backup";

interface Running {
  abort: AbortController;
  done: Promise<void>;
  cut: Cut | null;
  trip: Trip | null;
  lastEventAt: number;
  /** How this turn runs; fixed when it starts. */
  runtime: "sdk" | "terminal";
}

/**
 * How an employee's turns run: in the background, or in a live terminal. For a Codex employee "sdk" means its turns
 * run in the background (no Claude token involved), and "terminal" its own app-server with Codex's terminal app.
 */
export const runsAs = (emp: Employee): "sdk" | "terminal" => emp.runtime ?? "sdk";

export class Engine {
  readonly serverRunId = newId("run");
  private readonly running = new Map<string, Running>();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private keptAt = 0;
  /** The turn id under which what the owner types into a terminal is recorded, by employee. */
  private readonly typedTurn = new Map<string, { id: string; since: number }>();
  private readonly pollMs: number;
  private readonly procs: Procs;
  private readonly retryBaseMs: number;
  private readonly store: Store;
  private readonly runtime: Runtime;
  private readonly onEvent: EngineOptions["onEvent"];
  private readonly budget: Budget;
  private upkeepAt = 0;
  private readonly startedAt = Date.now();
  private officeOverTold = false;

  constructor(store: Store, runtime: Runtime, opts: EngineOptions = {}) {
    this.store = store;
    this.runtime = runtime;
    this.pollMs = opts.pollMs ?? 1000;
    this.procs = opts.procs ?? realProcs;
    this.retryBaseMs = opts.retryBaseMs ?? 30_000;
    this.onEvent = opts.onEvent;
    this.budget = new Budget(store);
    this.runtime.onLoose = (id, e) => this.loose(id, e);
  }

  /** Clear locks left by an earlier server run and queue a recovery wake for each. Returns how many. */
  recover(): number {
    let n = 0;
    for (const emp of this.store.employees()) {
      const st = this.store.state(emp.id);
      const lock = st.lock;
      if (!lock || lock.serverRunId === this.serverRunId) continue;
      let killed = false;
      if (lock.pid && lock.pidStarted && this.procs.pidStarted(lock.pid) === lock.pidStarted) {
        killed = this.procs.killGroup(lock.pid);
      }
      this.store.setState(emp.id, {
        lock: null,
        redeliver: [...new Set([...st.redeliver, ...lock.items])],
      });
      this.store.enqueue(emp.id, { source: "recovery", from: "office", text: RECOVERY_TEXT });
      for (const p of this.store.permissionRequests()) {
        if (p.from === emp.id && p.status === "open") this.store.savePermission({ ...p, status: "expired", answeredAt: nowIso() });
      }
      if (st.waitingOn?.startsWith("perm-")) this.store.setState(emp.id, { waitingOn: null });
      this.store.log("recovered", { employee: emp.id, turn: lock.turnId, fromRun: lock.serverRunId, killedLeftover: killed });
      n++;
    }
    return n;
  }

  start(): void {
    this.stopping = false;
    // Claude Code's skills folder is made again from the office's set: a new version's starters and a restored office's own.
    try { syncSkills(this.store); } catch (e) { this.store.log("skills-problem", { error: String((e as Error)?.message ?? e).slice(0, 300) }); }
    const n = this.recover();
    this.store.log("server-start", { run: this.serverRunId, recovered: n });
    // One round that throws (a full disk, a damaged file) must not end the server: say so and try again next round.
    const round = () => { try { this.tick(); } catch (e) { console.error(`[office] a round failed: ${String((e as Error)?.stack ?? e).slice(0, 1000)}`); } };
    round();
    this.timer = setInterval(round, this.pollMs);
  }

  /** Stop taking turns and cut the running ones. Their locks stay, so the next start recovers them. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const all = [...this.running.values()];
    for (const r of all) this.cut(r, "stop");
    await Promise.allSettled(all.map((r) => r.done));
    await this.runtime.close?.();
    this.store.log("server-stop", { run: this.serverRunId, cut: all.length });
  }

  runningIds(): string[] {
    return [...this.running.keys()];
  }

  /** The usage limit holding this employee's plan, if one is reached and not yet reset. Each engine has one login, so one plan. */
  planHold(emp: Employee, now = Date.now()): PlanHold | null {
    const hold = this.store.planHolds()[emp.engine ?? "claude"];
    return hold && Date.parse(hold.until) > now ? hold : null;
  }

  /** Is a backup holding new turns? A hold left by a backup that was killed is removed, or no turn would ever start again. */
  private held(now: number): boolean {
    const file = this.store.p("hold.json");
    if (!fs.existsSync(file)) return false;
    let hold: { since?: string; pid?: number } = {};
    try { hold = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* damaged: treated as stale below */ }
    let alive = false;
    if (hold.pid) { try { process.kill(hold.pid, 0); alive = true; } catch { /* gone */ } }
    const age = now - (Date.parse(hold.since ?? "") || 0);
    if (alive && age < 30 * 60_000) return true;
    if (!hold.pid && age < 15 * 60_000) return true; // a hold from an older version, without a pid
    fs.rmSync(file, { force: true });
    this.store.log("hold-removed", { why: "the backup that set it is gone", since: hold.since ?? null });
    return false;
  }

  /** Work tokens used in the last 24 hours, by one employee or by the whole office. */
  tokensUsed(employeeId?: string): number {
    return this.budget.used(employeeId);
  }

  /** An employee's token budget for 24 hours: its own number, else the office's number for everyone. 0: none. */
  budgetOf(emp: Employee): number {
    return emp.tokensPerDay ?? this.store.settings().budgetEmployeeTokens;
  }

  /** Every ten minutes: trim notes, remove temps that went quiet or used too much, tidy the task list. */
  housekeeping(now: number): void {
    const store = this.store;
    const set = store.settings();
    upkeep(store, (id) => this.running.has(id) || Boolean(store.state(id).lock));
    for (const temp of store.employees()) {
      if (temp.kind !== "temp" || temp.status !== "active" || this.running.has(temp.id)) continue;
      const st = store.state(temp.id);
      if (st.lock) continue;
      let why = "";
      if (set.tempMaxTokens > 0 && this.budget.used(temp.id) >= set.tempMaxTokens) why = `it used more than its limit of ${set.tempMaxTokens} tokens`;
      // Quiet time is not counted while the floor is paused or held, or its plan is at its limit, nor from before this server started.
      else if (!store.pause() && !this.held(now) && !this.planHold(temp, now) && !st.waitingOn && store.queue(temp.id).every((i) => i.quiet)
        && now - Math.max(Date.parse(st.lastTurnAt ?? temp.createdAt), this.startedAt) >= set.tempIdleMs) {
        why = `it did nothing for ${Math.round(set.tempIdleMs / 60_000)} minutes without reporting done`;
      }
      if (why) retireTemp(store, temp, why);
    }
    // The event log is cut into parts so it never grows without end; the newest five parts are kept.
    try {
      const file = store.p("log.jsonl");
      if (fs.statSync(file).size > 20 * 1024 * 1024) {
        fs.renameSync(file, store.p(`log-${new Date(now).toISOString().replace(/[:.]/g, "-")}.jsonl`));
        const parts = fs.readdirSync(store.root).filter((n) => /^log-.*\.jsonl$/.test(n)).sort();
        for (const old of parts.slice(0, -5)) fs.rmSync(store.p(old), { force: true });
        store.log("log-rotated", { kept: Math.min(parts.length, 5) });
      }
    } catch { /* no log yet */ }
    // Done tasks leave the list after a while; they are kept in tasks-archive.jsonl.
    const tasks = store.tasks();
    const old = tasks.filter((t) => t.status === "done" && now - Date.parse(t.updatedAt) >= set.taskDoneKeepDays * 24 * 3600_000);
    if (old.length) {
      for (const t of old) fs.appendFileSync(store.p("tasks-archive.jsonl"), `${JSON.stringify(t)}\n`);
      store.saveTasks(tasks.filter((t) => !old.includes(t)));
      store.log("tasks-archived", { count: old.length });
    }
  }

  /** Who may not start a turn now because of a token budget. Tells the manager and the owner once per crossing. */
  private overBudget(): { office: boolean; employees: Set<string> } {
    const store = this.store;
    const set = store.settings();
    const office = set.budgetOfficeTokens > 0 && this.budget.used() >= set.budgetOfficeTokens;
    if (office !== this.officeOverTold) {
      this.officeOverTold = office;
      store.log(office ? "budget-office-over" : "budget-office-clear", { used: this.budget.used(), limit: set.budgetOfficeTokens });
      if (office) {
        sendMessage(store, "office", {
          to: "owner", type: "note", work: "budget", subject: "The office reached its token budget",
          body: `The office used ${this.budget.used()} tokens in the last 24 hours; the budget is ${set.budgetOfficeTokens}. Employees take no new turns until the use falls under the budget, except when you write to one yourself. Change the budget in Settings.`,
        });
      }
    }
    const employees = new Set<string>();
    for (const emp of store.employees()) {
      if (emp.status !== "active") continue;
      const limit = this.budgetOf(emp);
      const over = limit > 0 && this.budget.used(emp.id) >= limit;
      if (over) employees.add(emp.id);
      if (over !== Boolean(store.state(emp.id).overBudget)) {
        store.setState(emp.id, { overBudget: over });
        store.log(over ? "budget-over" : "budget-clear", { employee: emp.id, used: this.budget.used(emp.id), limit });
        if (over) tellManager(store, emp, `${emp.name} reached its token budget`, `${emp.name} (${emp.id}) used ${this.budget.used(emp.id)} tokens in the last 24 hours; its budget is ${limit}. It takes no new turns until its use falls under the budget, except on the owner's word. Its mail is kept.`);
      }
    }
    return { office, employees };
  }

  /** Cut an employee's running turn on the owner's word. True when a turn was running. */
  interrupt(employeeId: string): boolean {
    const r = this.running.get(employeeId);
    if (!r) return false;
    this.cut(r, "owner");
    return true;
  }

  /** Cut an employee's running turn and wait until it has fully ended. */
  async endTurn(employeeId: string): Promise<void> {
    const r = this.running.get(employeeId);
    if (!r) return;
    this.cut(r, "owner");
    await r.done.catch(() => {});
  }

  private cut(r: Running, why: Cut): void {
    r.cut ??= why;
    r.abort.abort();
  }

  /** One round: the owner's commands, schedules, stalls, then start whoever is ready while run slots are free. */
  tick(): void {
    if (this.stopping) return;
    const store = this.store;
    const set = store.settings();
    const now = Date.now();

    if (this.runtime.keep && now - this.keptAt >= 4000) {
      this.keptAt = now;
      this.keepTerminals();
    }

    for (const c of store.takeControls()) {
      if (!store.employee(c.employee)) continue;
      if (c.type === "interrupt") this.interrupt(c.employee);
      else if (c.type === "cut-for-backup") { const r = this.running.get(c.employee); if (r) this.cut(r, "backup"); }
      else if (c.type === "compact") store.setState(c.employee, { compactDue: true });
      else if (c.type === "clear") store.setState(c.employee, { clearDue: true });
      store.log("owner-command", { type: c.type, employee: c.employee, by: "owner" });
    }

    this.fireSchedules(now);

    if (now - this.upkeepAt >= 10 * 60_000) {
      this.upkeepAt = now;
      try { this.housekeeping(now); } catch (e) { store.log("engine-error", { error: String((e as Error)?.stack ?? e).slice(0, 2000) }); }
    }

    for (const [id, r] of this.running) {
      if (r.cut || now - r.lastEventAt < set.stallMs) continue;
      if (store.state(id).waitingOn?.startsWith("perm-")) { r.lastEventAt = now; continue; } // waiting on the owner is not a stall
      this.cut(r, "stall");
    }

    if (this.held(now)) return; // a backup is being made: no new turns until it is done

    const pause = store.pause();
    if (pause) {
      if (Date.parse(pause.until) > now) return;
      store.setPause(null);
      store.log("floor-resumed", { after: pause.reason });
    }

    // A plan's usage limit holds only the employees on that plan, until its reset.
    const holds = store.planHolds();
    for (const [eng, hold] of Object.entries(holds) as [EngineName, PlanHold][]) {
      if (Date.parse(hold.until) > now) continue;
      store.setPlanHold(eng, null);
      delete holds[eng];
      store.log("plan-resumed", { engine: eng, after: hold.reason });
    }

    const over = this.overBudget();
    const ready: { emp: Employee; mode: Mode; oldest: string; owner: boolean }[] = [];
    for (const emp of store.employees()) {
      if (emp.status !== "active" || this.running.has(emp.id)) continue;
      const st = store.state(emp.id);
      if (st.lock) continue; // never double run
      if (holds[emp.engine ?? "claude"]) continue; // its plan is at its usage limit: its mail waits for the reset
      if (st.clearDue || st.compactDue) {
        ready.push({ emp, mode: st.clearDue ? "clear" : "compact", oldest: "", owner: true });
        continue;
      }
      if (st.waitingOn) continue; // held on a question to the owner; its mail waits
      const q = store.queue(emp.id);
      if (q.every((i) => i.quiet)) continue; // nothing, or only notices that wait for the next wake
      if (st.retryAt && Date.parse(st.retryAt) > now) continue;
      const owner = q.some((i) => i.source === "owner");
      if (!owner && (over.office || over.employees.has(emp.id))) continue; // over a token budget: only the owner's word starts a turn
      ready.push({ emp, mode: "work", oldest: q[0]!.time, owner });
    }
    // The owner's words go first, then whoever has waited longest.
    ready.sort((a, b) => Number(b.owner) - Number(a.owner) || a.oldest.localeCompare(b.oldest));
    for (const r of ready) {
      if (this.running.size >= set.runSlots) break;
      this.startTurn(r.emp, r.mode);
    }
  }

  private beatCheckedAt = 0;

  private fireSchedules(now: number): void {
    const store = this.store;
    const list = store.schedules();
    const state = store.scheduleState();
    let changed = false;
    // The floor heartbeat, looked at twice a minute.
    if (now - this.beatCheckedAt >= 30_000) {
      this.beatCheckedAt = now;
      const fm = store.employees().find((e) => e.isFloorManager);
      const text = fm && !this.planHold(fm, now) ? heartbeatDue(store, fm, new Set(this.running.keys()), Date.parse(state.heartbeat ?? "") || 0, now) : null;
      if (fm && text) {
        state.heartbeat = new Date(now).toISOString();
        changed = true;
        store.enqueue(fm.id, { source: "schedule", from: "heartbeat", text });
        store.log("heartbeat", { employee: fm.id });
      }
    }
    for (const s of list) {
      const last = Date.parse(state[s.id] ?? s.createdAt);
      if (now - last < s.everyMinutes * 60_000) continue;
      state[s.id] = new Date(now).toISOString();
      changed = true;
      const emp = store.employee(s.employee);
      if (!emp || emp.status !== "active") continue;
      // If the last firing is still unread, a second copy adds nothing.
      if (store.queue(emp.id).some((i) => i.source === "schedule" && i.from === s.id)) continue;
      if (s.kind === "standup") {
        // A stand-up on a floor where nobody has worked since the last one would only spend a turn.
        if (!floorMoved(store, emp, last)) continue;
        store.enqueue(emp.id, { source: "schedule", from: s.id, text: `${s.text}\n\n${digest(store, emp, last)}` });
        continue;
      }
      store.enqueue(emp.id, { source: "schedule", from: s.id, text: s.text });
    }
    if (changed) store.saveScheduleState(state);
  }

  /** Wait until nothing runs and nothing is ready to run. For tests and one-shot runs. */
  async settle(timeoutMs = 10_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      this.tick();
      if (this.running.size === 0) {
        const paused = this.store.pause();
        const waiting = !paused && this.store.employees().some((e) => {
          if (e.status !== "active" || this.planHold(e)) return false;
          const st = this.store.state(e.id);
          if (st.compactDue || st.clearDue) return true;
          if (this.store.queue(e.id).every((i) => i.quiet)) return false;
          return !st.waitingOn && !(st.retryAt && Date.parse(st.retryAt) > Date.now());
        });
        if (!waiting) return;
      }
      if (Date.now() > end) throw new Error("engine did not settle in time");
      await Promise.race([...[...this.running.values()].map((r) => r.done), new Promise((r) => setTimeout(r, 20))]);
    }
  }

  private startTurn(emp: Employee, mode: Mode): void {
    const entry: Running = { abort: new AbortController(), done: Promise.resolve(), cut: null, trip: null, lastEventAt: Date.now(), runtime: runsAs(emp) };
    this.running.set(emp.id, entry);
    const run = mode === "work" ? this.runTurn(emp, entry) : this.runHousekeeping(emp, entry, mode);
    entry.done = run
      .catch((e) => {
        // A fault in the engine itself: free the employee and wait before the next try.
        this.store.log("engine-error", { employee: emp.id, error: String(e?.stack ?? e).slice(0, 2000) });
        const cur = this.store.state(emp.id);
        this.store.setState(emp.id, {
          lock: null, lastError: String(e?.message ?? e), failures: cur.failures + 1, compactDue: false, clearDue: false,
          retryAt: new Date(Date.now() + this.retryBaseMs).toISOString(),
          redeliver: [...new Set([...cur.redeliver, ...(cur.lock?.items ?? [])])],
        });
      })
      .finally(() => { this.running.delete(emp.id); });
  }

  /** Everything a runtime needs to open this employee's session, apart from the words of a turn. */
  private spec(emp: Employee, resume: string | null, work = ensureWorkspace(this.store, emp), tools = [...officeTools(this.store, emp), ...teamTools(this.store, emp)]): SessionSpec {
    const store = this.store;
    const level = levelFor(store, emp);
    const servers = serversFor(store, emp);
    return {
      employeeId: emp.id,
      servers,
      skillsOff: skillsOffFor(store, emp),
      runtime: runsAs(emp),
      engine: emp.engine ?? "claude",
      cwd: work.cwd,
      extraDirs: work.cwd === store.employeeDir(emp.id) ? [] : [store.employeeDir(emp.id)],
      permissions: level,
      askPermission: (tool, input, sig) => askPermission(store, emp, tool, input, sig, undefined, level),
      checkTool: (tool, input) => {
        const v = boundary(store, emp, tool, input, work.cwd);
        if (v.kind === "pass") return null;
        if (v.kind === "deny") store.log("boundary-denied", { employee: emp.id, tool });
        return v.kind === "deny" ? { decision: "deny", reason: v.message } : { decision: "ask", reason: v.why };
      },
      configDir: store.claudeHome(),
      resume,
      model: emp.model,
      allowedTools: [...new Set([...BASE_TOOLS, ...commandRules(store.settings().allowedCommands), ...tools.map((t) => toolId(t.name)), ...Object.keys(servers).map((n) => `mcp__${n}`), ...emp.allowedTools])],
      tools,
      standing: this.standing(emp),
    };
  }

  /** Employees that run as a terminal have it open all the time, so the owner can look in and type. */
  private keepTerminals(): void {
    const specs: SessionSpec[] = [];
    for (const emp of this.store.employees()) {
      // A turn keeps the way of running it began with: switched to a terminal during an SDK turn, the terminal opens when that turn ends.
      const kind = this.running.get(emp.id)?.runtime ?? runsAs(emp);
      if (emp.status !== "active" || kind !== "terminal") continue;
      try { specs.push(this.spec(emp, this.running.has(emp.id) ? this.store.state(emp.id).sessionId : this.liveSession(emp.id))); }
      catch (e) { this.store.log("terminal-problem", { employee: emp.id, error: String((e as Error)?.message ?? e).slice(0, 300) }); }
    }
    this.runtime.keep!(specs);
  }

  /** What happened in a live terminal outside a turn the office started: the owner typed there. */
  private loose(id: string, e: LooseEvent): void {
    const store = this.store;
    if (!store.employee(id)) return;
    const st = store.state(id);
    const rec = (ev: RecordEvent) => { store.record(id, store.state(id).sessionId, ev); this.onEvent?.(id, ev); };
    const turn = () => {
      let t = this.typedTurn.get(id);
      if (!t) { t = { id: newId("t"), since: Date.now() }; this.typedTurn.set(id, t); }
      return { t: nowIso(), turn: t.id };
    };
    switch (e.type) {
      case "session":
        if (st.sessionId !== e.sessionId) {
          if (!st.sessionId) store.adoptNewSessionRecord(id, e.sessionId);
          store.setState(id, { sessionId: e.sessionId, ...(st.sessionId ? { pastSessions: [...st.pastSessions, st.sessionId] } : {}) });
          store.log("terminal-session", { employee: id, session: e.sessionId });
        }
        break;
      case "typed":
        this.typedTurn.delete(id);
        rec({ ...turn(), type: "wake", sources: ["owner"], items: [], text: `--- Typed into the terminal by the owner ---\n${e.text}`, attachments: [] });
        store.log("terminal-typed", { employee: id });
        break;
      case "text": rec({ ...turn(), type: "text", text: e.text }); break;
      case "tool_use": rec({ ...turn(), type: "tool_use", id: e.id, name: e.name, input: e.input }); break;
      case "tool_result": {
        const truncated = e.content.length > MAX_RESULT_CHARS;
        rec({ ...turn(), type: "tool_result", id: e.id, content: truncated ? e.content.slice(0, MAX_RESULT_CHARS) : e.content, isError: e.isError, truncated });
        break;
      }
      case "compacted":
        rec({ ...turn(), type: "compacted", preTokens: e.preTokens, postTokens: e.postTokens });
        store.setState(id, { lastCompactAt: nowIso(), ...(e.postTokens != null ? { contextTokens: e.postTokens } : {}) });
        break;
      case "idle": {
        if (e.contextTokens != null) { store.setState(id, { contextTokens: e.contextTokens }); break; }
        const t = this.typedTurn.get(id);
        if (!t) break;
        this.typedTurn.delete(id);
        rec({ t: nowIso(), turn: t.id, type: "turn_ended", result: "", costUsd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: store.state(id).contextTokens, durationMs: Date.now() - t.since });
        store.setState(id, { lastTurnAt: nowIso() });
        break;
      }
      case "problem":
        store.log("terminal-problem", { employee: id, error: e.text.slice(0, 300) });
        break;
      case "model":
        // Changed inside the terminal with /model: the employee's setting follows, so every page shows the same.
        if (store.employee(id)?.model !== e.model) {
          store.updateEmployee(id, { model: e.model });
          store.log("terminal-model", { employee: id, model: e.model });
        }
        break;
      case "level": {
        // Changed inside the terminal with Shift+Tab: this employee's own level follows, so every page shows the same.
        const emp = store.employee(id);
        if (emp && levelFor(store, emp) !== e.permissions) {
          store.updateEmployee(id, { permissions: e.permissions });
          store.log("terminal-level", { employee: id, permissions: e.permissions });
        }
        break;
      }
      default:
        break;
    }
  }

  /** A session whose transcript is gone cannot be resumed: forget it and keep the old id listed. */
  private liveSession(id: string): string | null {
    const st = this.store.state(id);
    // A session the open terminal is on is alive: one begun there (/clear) has no transcript until its first prompt.
    if (st.sessionId && this.runtime.holds?.(id) === st.sessionId) return st.sessionId;
    // OpenCode keeps its sessions in the employee's database, not one file each: its runtime asks OpenCode, and
    // starts a new session when the old one is gone.
    if (st.sessionId && this.store.employee(id)?.engine === "opencode") return st.sessionId;
    if (st.sessionId && !fs.existsSync(this.store.transcript(id, st.sessionId))) {
      this.store.log("session-lost", { employee: id, session: st.sessionId });
      this.store.setState(id, { sessionId: null, pastSessions: [...st.pastSessions, st.sessionId] });
      return null;
    }
    return st.sessionId;
  }

  private standing(emp: Employee): string {
    const boss = emp.reportsTo === "owner" ? "the owner" : (this.store.employee(emp.reportsTo)?.name ?? emp.reportsTo);
    return [standingText(emp, boss), houseText(this.store.settings().houseRules), leadText(emp, reportsOf(this.store, emp.id).length > 0), tempText(this.store, emp)].filter(Boolean).join("\n\n");
  }

  /** Is the context big enough to compact, and has enough time passed since the last one? */
  private wantsCompact(emp: Employee, contextTokens: number | null): boolean {
    if (contextTokens == null) return false;
    const set = this.store.settings();
    const bar = /\[1m\]/i.test(emp.model) ? set.compactAt1m : set.compactAt200k;
    if (contextTokens < bar) return false;
    const last = this.store.state(emp.id).lastCompactAt;
    return !last || Date.now() - Date.parse(last) >= set.compactEveryMs;
  }

  /** A compact of the context, or the last turn before a clear. Neither reads the queue. */
  private async runHousekeeping(emp: Employee, entry: Running, mode: "compact" | "clear"): Promise<void> {
    const store = this.store;
    const id = emp.id;
    const sessionId = this.liveSession(id);
    if (!sessionId) {
      store.setState(id, { compactDue: false, clearDue: false });
      return;
    }
    const turnId = newId("t");
    const started = Date.now();
    const lock: Lock = { serverRunId: this.serverRunId, turnId, pid: null, pidStarted: null, items: [], since: nowIso() };
    store.setState(id, { lock });
    const rec = (e: RecordEvent) => { store.record(id, sessionId, e); this.onEvent?.(id, e); };
    const stamp = () => ({ t: nowIso(), turn: turnId });
    const work = ensureWorkspace(store, emp);
    let compacted = false;
    if (mode === "clear") rec({ ...stamp(), type: "wake", sources: ["office"], items: [], text: `--- Notice from The Office: clear ---\n${CLEAR_TEXT}`, attachments: [] });
    store.log(`${mode}-start`, { employee: id, turn: turnId });

    const full = this.spec(emp, sessionId, work);
    const outcome = await this.runtime.runTurn({
      // A live terminal keeps its tools, so that it is not started again for this one turn.
      ...(full.runtime === "terminal" ? full : { ...full, allowedTools: mode === "compact" ? [] : BASE_TOOLS, tools: [] }),
      prompt: mode === "compact" ? `/compact ${KEEP_NOTE}` : `[The Office] Your folder: ${store.employeeDir(id)}\n\n${CLEAR_TEXT}`,
      signal: entry.abort.signal,
    }, (e) => {
      entry.lastEventAt = Date.now();
      if (e.type === "spawned") { lock.pid = e.pid; lock.pidStarted = this.procs.pidStarted(e.pid); store.setState(id, { lock }); }
      else if (e.type === "compacted") { compacted = true; rec({ ...stamp(), type: "compacted", preTokens: e.preTokens, postTokens: e.postTokens }); }
      else if (e.type === "text" && mode === "clear") rec({ ...stamp(), type: "text", text: e.text });
      else if (e.type === "tool_use" && mode === "clear") rec({ ...stamp(), type: "tool_use", id: e.id, name: e.name, input: e.input });
    });

    store.logUsage({ employee: id, turn: turnId, session: sessionId, ok: outcome.ok, kind: mode, costUsd: outcome.costUsd, ...outcome.usage, durationMs: Date.now() - started });
    this.budget.add(id, outcome.usage);
    if (entry.cut === "stop") return; // the lock stays; the next start recovers
    const cur = store.state(id);
    if (mode === "compact") {
      const done = outcome.ok && compacted;
      store.setState(id, {
        lock: null, compactDue: false, lastCompactAt: nowIso(),
        ...(done ? { contextTokens: outcome.contextTokens } : {}),
      });
      store.log(done ? "compacted" : "compact-failed", { employee: id, contextTokens: outcome.contextTokens, error: done ? undefined : (outcome.error ?? "no compaction was reported").slice(0, 300) });
      return;
    }
    // Clear: the old session is kept and listed; the next wake starts a fresh one.
    rec({ ...stamp(), type: "turn_ended", result: "Session cleared by The Office.", costUsd: outcome.costUsd, usage: outcome.usage, contextTokens: outcome.contextTokens, durationMs: Date.now() - started });
    store.setState(id, {
      lock: null, clearDue: false, compactDue: false, sessionId: null, contextTokens: null, lastClearAt: nowIso(),
      pastSessions: [...cur.pastSessions, sessionId],
    });
    try { writeLastSession(store, id, sessionId, cur.pastSessions); }
    catch (e) { store.log("upkeep-failed", { employee: id, error: String((e as Error)?.message ?? e).slice(0, 300) }); }
    store.log("cleared", { employee: id, session: sessionId, handoffUpdated: outcome.ok });
  }

  private async runTurn(emp: Employee, entry: Running): Promise<void> {
    const store = this.store;
    const id = emp.id;
    const items = store.queue(id);
    if (!items.length) return;
    const set = store.settings();
    const turnId = newId("t");
    const started = Date.now();
    let sessionId = this.liveSession(id);
    const st = store.state(id);
    const resumed = sessionId !== null;
    const work = ensureWorkspace(store, emp);

    const lock: Lock = {
      serverRunId: this.serverRunId, turnId, pid: null, pidStarted: null,
      items: items.map((i) => i.id), since: nowIso(),
    };
    store.setState(id, { lock });

    const rec = (e: RecordEvent) => {
      store.record(id, sessionId, e); // written before anyone is told
      this.onEvent?.(id, e);
    };
    const stamp = () => ({ t: nowIso(), turn: turnId });

    const nameOf = (x: string) => (x === "owner" ? "the owner" : x === "office" ? "The Office" : (store.employee(x)?.name ?? x));
    // A very long item is kept as a file, and the wake carries its start and the path.
    const shown = items.map((it) => {
      if (it.text.length <= MAX_ITEM_CHARS) return it;
      const file = path.join(store.employeeDir(id), "uploads", `wake-${it.id}.txt`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, it.text);
      return { ...it, text: `${it.text.slice(0, 3000)}\n\n[This is the start. The whole text (${it.text.length} characters) is in ${file}; read that file before you act on it.]` };
    });
    const body = wakeBody(shown, st.redeliver, nameOf);
    const tools = [...officeTools(store, emp), ...teamTools(store, emp)];
    // The floor is told in full on a new session, after a compaction, and when it changed; else in one line.
    const floorNow = { floor: floorLines(emp, store.employees()), roster: roster(store, emp), mark: rosterMark(store, emp) };
    const toldBefore = resumed && st.floorTold && !(st.lastCompactAt && st.lastCompactAt > st.floorTold.at) ? st.floorTold : null;
    const floor = floorPart(floorNow, toldBefore, isLead(store, emp));
    rec({
      ...stamp(), type: "wake",
      sources: [...new Set(items.map((i) => i.source))],
      items: lock.items,
      text: body,
      attachments: items.flatMap((i) => i.attachments),
    });
    store.log("turn-start", { employee: id, turn: turnId, items: lock.items, resumed });

    const guard = new TurnGuard(set);
    let limit: { resetsAt: number | null } | null = null;
    const emit = (e: RuntimeEvent) => {
      entry.lastEventAt = Date.now();
      switch (e.type) {
        case "spawned":
          lock.pid = e.pid;
          lock.pidStarted = this.procs.pidStarted(e.pid);
          store.setState(id, { lock });
          break;
        case "session":
          if (sessionId !== e.sessionId) {
            const past = sessionId ? [...store.state(id).pastSessions, sessionId] : undefined;
            if (!sessionId) store.adoptNewSessionRecord(id, e.sessionId);
            sessionId = e.sessionId;
            store.setState(id, { sessionId, ...(past ? { pastSessions: past } : {}) });
          }
          rec({ ...stamp(), type: "turn_started", sessionId: e.sessionId, model: e.model, resumed });
          break;
        case "text":
          rec({ ...stamp(), type: "text", text: e.text });
          break;
        case "tool_use":
          rec({ ...stamp(), type: "tool_use", id: e.id, name: e.name, input: e.input });
          break;
        case "tool_result": {
          const truncated = e.content.length > MAX_RESULT_CHARS;
          rec({ ...stamp(), type: "tool_result", id: e.id, content: truncated ? e.content.slice(0, MAX_RESULT_CHARS) : e.content, isError: e.isError, truncated });
          break;
        }
        case "compacted": // Claude Code's own compact, when the window was nearly full
          rec({ ...stamp(), type: "compacted", preTokens: e.preTokens, postTokens: e.postTokens });
          store.setState(id, { lastCompactAt: nowIso() });
          break;
        case "limit":
          if (e.reached) limit = { resetsAt: e.resetsAt };
          store.log("plan-limit", { employee: id, reached: e.reached, resetsAt: e.resetsAt, kind: e.kind });
          break;
        case "usage":
          break;
      }
      if (!entry.cut) {
        const trip = guard.see(e);
        if (trip) { entry.trip = trip; this.cut(entry, "guard"); }
      }
    };

    const outcome: TurnOutcome = await this.runtime.runTurn({
      ...this.spec(emp, sessionId, work, tools),
      prompt: wakePrompt(body, store.employeeDir(id), floor, nowIso(), work, !resumed),
      signal: entry.abort.signal,
    }, emit);

    const durationMs = Date.now() - started;
    store.logUsage({ employee: id, turn: turnId, session: outcome.sessionId, ok: outcome.ok, costUsd: outcome.costUsd, ...outcome.usage, durationMs });
    this.budget.add(id, outcome.usage);
    const cur = store.state(id);
    const again = [...new Set([...cur.redeliver, ...lock.items])];

    if (entry.cut === "stop") {
      // The server is stopping. Keep the lock: the next start sees it and sends a recovery wake.
      rec({ ...stamp(), type: "turn_failed", error: "interrupted: the server stopped", interrupted: true });
      store.log("turn-cut", { employee: id, turn: turnId });
      return;
    }

    if (entry.cut === "backup") {
      // Cut so that a backup could be made. Same as a crash for the employee: a recovery notice, and its mail again.
      rec({ ...stamp(), type: "turn_failed", error: "interrupted: a backup was being made", interrupted: true });
      store.setState(id, { lock: null, lastTurnAt: nowIso(), redeliver: again });
      store.enqueue(id, { source: "recovery", from: "office", text: RECOVERY_TEXT });
      store.log("turn-cut", { employee: id, turn: turnId, why: "backup" });
      return;
    }

    if (entry.cut === "owner") {
      // The owner cut it. What it was woken with counts as seen; it waits for the next word.
      rec({ ...stamp(), type: "turn_failed", error: "interrupted by the owner", interrupted: true });
      store.markDelivered(id, lock.items);
      store.setState(id, { lock: null, lastTurnAt: nowIso(), contextTokens: outcome.contextTokens ?? cur.contextTokens });
      store.log("turn-interrupted", { employee: id, turn: turnId, by: "owner" });
      return;
    }

    if (entry.cut === "guard" && entry.trip) {
      const trip = entry.trip;
      const level = cur.guardLevel + 1;
      const stopNow = level >= 3;
      rec({ ...stamp(), type: "turn_failed", error: `cut by a guardrail: ${trip.detail}`, interrupted: true });
      rec({ ...stamp(), type: "guard", rule: trip.rule, level, text: stopNow ? `Stopped: ${trip.detail}.` : guardNotice(level, trip.detail) });
      store.setState(id, { lock: null, lastTurnAt: nowIso(), lastError: `guardrail (${trip.rule}): ${trip.detail}`, guardLevel: stopNow ? 0 : level, redeliver: again });
      store.log("guardrail", { employee: id, turn: turnId, rule: trip.rule, level, detail: trip.detail });
      const step = stopNow ? "stopped" : level === 1 ? "warned" : "restricted";
      if (stopNow) {
        store.updateEmployee(id, { status: "stopped" });
        store.log("employee-stopped", { employee: id, reason: `guardrail (${trip.rule})`, by: "office" });
      } else {
        store.enqueue(id, { source: "office", from: "guardrail", text: guardNotice(level, trip.detail) });
      }
      const text = `${emp.name} (${emp.id}) was ${step} by a guardrail: ${trip.detail}.${stopNow ? " It takes no more turns until the owner starts it again. Its mail is kept." : ""}`;
      tellManager(store, emp, `${emp.name} was ${step} by a guardrail`, text);
      if (stopNow && emp.reportsTo !== "owner") {
        sendMessage(store, "office", { to: "owner", type: "note", work: `employee-${emp.id}`, subject: `${emp.name} was stopped by a guardrail`, body: text });
      }
      return;
    }

    if (!(outcome.ok && !entry.cut) && (outcome.limited || limit)) {
      // The plan's usage limit. Nobody's fault: hold the employees on this plan, keep every queue, resume after the reset.
      // Employees on another engine have another login and plan, so they carry on.
      const eng = emp.engine ?? "claude";
      const resetsAt = (outcome.limited ?? limit)?.resetsAt ?? null;
      const until = new Date(resetsAt ? resetsAt + 30_000 : Date.now() + 15 * 60_000).toISOString();
      const reason = `${PLAN_NAME[eng]}'s usage limit was reached`;
      rec({ ...stamp(), type: "turn_failed", error: `${reason}; ${ENGINE_FOLK[eng]} wait until ${until}`, interrupted: true });
      store.setState(id, { lock: null, lastTurnAt: nowIso(), redeliver: again });
      store.setPlanHold(eng, { until, reason, employee: id });
      store.log("plan-limit-hold", { engine: eng, until, employee: id });
      return;
    }

    if (outcome.ok && !entry.cut) {
      rec({ ...stamp(), type: "turn_ended", result: outcome.result, costUsd: outcome.costUsd, usage: outcome.usage, contextTokens: outcome.contextTokens, durationMs });
      store.markDelivered(id, lock.items);
      store.setState(id, {
        lock: null, contextTokens: outcome.contextTokens, lastTurnAt: nowIso(), lastError: null,
        turns: cur.turns + 1, failures: 0, retryAt: null,
        guardLevel: Math.max(0, cur.guardLevel - 1), // a clean turn steps the guardrail level back down
        redeliver: cur.redeliver.filter((x) => !lock.items.includes(x)),
        compactDue: cur.compactDue || this.wantsCompact(emp, outcome.contextTokens),
        floorTold: { floor: floorNow.floor, roster: floorNow.mark, at: new Date(started).toISOString() }, // a compaction during the turn counts as after it
      });
      store.log("turn-end", { employee: id, turn: turnId, costUsd: outcome.costUsd, durationMs });
      if (emp.kind === "temp") {
        const max = store.settings().tempMaxTokens;
        // Unread mail that would start a turn is answered first, so nothing is left unread in a removed temp.
        if (tempDone(store, emp) && store.queue(id).every((i) => i.quiet)) retireTemp(store, emp);
        else if (max > 0 && this.budget.used(id) >= max) retireTemp(store, emp, `it used more than its limit of ${max} tokens`);
      }
      return;
    }

    // Failed or stalled: keep the items, wait longer each time, and stop the employee after too many in a row.
    const stalled = entry.cut === "stall";
    const error = stalled ? `stalled: the turn produced nothing for ${Math.round(set.stallMs / 60_000)} minutes and was cut` : (outcome.error ?? "unknown error");
    rec({ ...stamp(), type: "turn_failed", error, interrupted: stalled });
    const failures = cur.failures + 1;
    const wait = Math.min(this.retryBaseMs * 2 ** (failures - 1), 10 * 60_000);
    store.setState(id, {
      lock: null, lastTurnAt: nowIso(), lastError: error, failures,
      retryAt: new Date(Date.now() + wait).toISOString(),
      redeliver: again,
    });
    store.log(stalled ? "turn-stalled" : "turn-failed", { employee: id, turn: turnId, error: error.slice(0, 500), failures });
    if (failures >= MAX_FAILURES) {
      store.updateEmployee(id, { status: "stopped" });
      tellManager(store, emp, `${emp.name} was stopped by the office`,
        `${emp.name} (${emp.id}) failed ${failures} turns in a row and was stopped. Last error: ${error.slice(0, 300)}\nIts mail is kept. The owner can start it again.`);
      store.log("employee-stopped", { employee: id, reason: `${failures} failed turns in a row`, by: "office" });
    } else if (stalled) {
      tellManager(store, emp, `${emp.name} stalled`, `${emp.name} (${emp.id}) ran a turn that produced nothing for ${Math.round(set.stallMs / 60_000)} minutes. The office cut it and will try again. Check on its work.`);
    }
  }
}
