// The engine: decides who runs next, runs turns, keeps the lock, and recovers after a crash.
import fs from "node:fs";
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Runtime, RuntimeEvent } from "../runtime/types.ts";
import type { Employee, Lock, RecordEvent } from "../types.ts";
import { realProcs, type Procs } from "./proc.ts";
import { RECOVERY_TEXT, floorLines, standingText, wakeBody, wakePrompt } from "./wake.ts";
import { officeTools } from "./mail.ts";
import { leadText, reportsOf, retireTemp, roster, teamTools, tellManager, tempDone, tempText } from "./team.ts";
import { ensureWorkspace } from "./projects.ts";
import { BASE_TOOLS, askPermission, commandRules } from "./permissions.ts";
import { toolId } from "../runtime/types.ts";

const MAX_RESULT_CHARS = 20_000;
const MAX_FAILURES = 5;

export interface EngineOptions {
  pollMs?: number;
  procs?: Procs;
  /** First wait after a failed turn; doubles each time, up to 10 minutes. */
  retryBaseMs?: number;
  onEvent?: (employeeId: string, event: RecordEvent) => void;
}

export class Engine {
  readonly serverRunId = newId("run");
  private readonly running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private readonly pollMs: number;
  private readonly procs: Procs;
  private readonly retryBaseMs: number;
  private readonly store: Store;
  private readonly runtime: Runtime;
  private readonly onEvent: EngineOptions["onEvent"];

  constructor(store: Store, runtime: Runtime, opts: EngineOptions = {}) {
    this.store = store;
    this.runtime = runtime;
    this.pollMs = opts.pollMs ?? 1000;
    this.procs = opts.procs ?? realProcs;
    this.retryBaseMs = opts.retryBaseMs ?? 30_000;
    this.onEvent = opts.onEvent;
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
    const n = this.recover();
    this.store.log("server-start", { run: this.serverRunId, recovered: n });
    this.tick();
    this.timer = setInterval(() => this.tick(), this.pollMs);
  }

  /** Stop taking turns and cut the running ones. Their locks stay, so the next start recovers them. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const all = [...this.running.values()];
    for (const r of all) r.abort.abort();
    await Promise.allSettled(all.map((r) => r.done));
    this.store.log("server-stop", { run: this.serverRunId, cut: all.length });
  }

  runningIds(): string[] {
    return [...this.running.keys()];
  }

  /** Start a turn for every idle employee with something waiting, while run slots are free. */
  tick(): void {
    if (this.stopping) return;
    const slots = this.store.settings().runSlots;
    const now = Date.now();
    const ready: { emp: Employee; oldest: string; owner: boolean }[] = [];
    for (const emp of this.store.employees()) {
      if (emp.status !== "active" || this.running.has(emp.id)) continue;
      const q = this.store.queue(emp.id);
      if (!q.length) continue;
      const st = this.store.state(emp.id);
      if (st.lock) continue; // held by this run's own bookkeeping; never double run
      if (st.waitingOn) continue; // held on a question to the owner; its mail waits
      if (st.retryAt && Date.parse(st.retryAt) > now) continue;
      ready.push({ emp, oldest: q[0]!.time, owner: q.some((i) => i.source === "owner") });
    }
    // The owner's words go first, then whoever has waited longest.
    ready.sort((a, b) => Number(b.owner) - Number(a.owner) || a.oldest.localeCompare(b.oldest));
    for (const r of ready) {
      if (this.running.size >= slots) break;
      this.startTurn(r.emp);
    }
  }

  /** Wait until nothing runs and nothing is ready to run. For tests and one-shot runs. */
  async settle(timeoutMs = 10_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      this.tick();
      if (this.running.size === 0) {
        const waiting = this.store.employees().some((e) => {
          if (e.status !== "active" || !this.store.queue(e.id).length) return false;
          const st = this.store.state(e.id);
          return !st.waitingOn && !(st.retryAt && Date.parse(st.retryAt) > Date.now());
        });
        if (!waiting) return;
      }
      if (Date.now() > end) throw new Error("engine did not settle in time");
      await Promise.race([...[...this.running.values()].map((r) => r.done), new Promise((r) => setTimeout(r, 20))]);
    }
  }

  private startTurn(emp: Employee): void {
    const abort = new AbortController();
    const entry = { abort, done: Promise.resolve() };
    this.running.set(emp.id, entry);
    entry.done = this.runTurn(emp, abort.signal)
      .catch((e) => {
        // A fault in the engine itself: free the employee and wait before the next try.
        this.store.log("engine-error", { employee: emp.id, error: String(e?.stack ?? e).slice(0, 2000) });
        const cur = this.store.state(emp.id);
        this.store.setState(emp.id, {
          lock: null, lastError: String(e?.message ?? e), failures: cur.failures + 1,
          retryAt: new Date(Date.now() + this.retryBaseMs).toISOString(),
          redeliver: [...new Set([...cur.redeliver, ...(cur.lock?.items ?? [])])],
        });
      })
      .finally(() => { this.running.delete(emp.id); });
  }

  private async runTurn(emp: Employee, signal: AbortSignal): Promise<void> {
    const store = this.store;
    const id = emp.id;
    const items = store.queue(id);
    if (!items.length) return;
    let st = store.state(id);
    const turnId = newId("t");
    const started = Date.now();

    // A session whose transcript is gone cannot be resumed: start a new one and keep the old id listed.
    let sessionId = st.sessionId;
    if (sessionId && !fs.existsSync(store.transcript(id, sessionId))) {
      store.log("session-lost", { employee: id, session: sessionId });
      st = store.setState(id, { sessionId: null, pastSessions: [...st.pastSessions, sessionId] });
      sessionId = null;
    }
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
    const body = wakeBody(items, st.redeliver, nameOf);
    const tools = [...officeTools(store, emp), ...teamTools(store, emp)];
    const floor = [floorLines(emp, store.employees()), roster(store, emp)].filter(Boolean).join("\n");
    rec({
      ...stamp(), type: "wake",
      sources: [...new Set(items.map((i) => i.source))],
      items: lock.items,
      text: body,
      attachments: items.flatMap((i) => i.attachments),
    });
    store.log("turn-start", { employee: id, turn: turnId, items: lock.items, resumed });

    const boss = emp.reportsTo === "owner" ? "the owner" : (store.employee(emp.reportsTo)?.name ?? emp.reportsTo);
    const emit = (e: RuntimeEvent) => {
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
      }
    };

    const outcome = await this.runtime.runTurn({
      employeeId: id,
      cwd: work.cwd,
      extraDirs: work.cwd === store.employeeDir(id) ? [] : [store.employeeDir(id)],
      askPermission: (tool, input, sig) => askPermission(store, emp, tool, input, sig),
      configDir: store.claudeHome(),
      prompt: wakePrompt(body, store.employeeDir(id), floor, nowIso(), work),
      resume: sessionId,
      model: emp.model,
      allowedTools: [...new Set([...BASE_TOOLS, ...commandRules(store.settings().allowedCommands), ...tools.map((t) => toolId(t.name)), ...emp.allowedTools])],
      tools,
      standing: [standingText(emp, boss), leadText(emp, reportsOf(store, id).length > 0), tempText(store, emp)].filter(Boolean).join("\n\n"),
      signal,
    }, emit);

    const durationMs = Date.now() - started;
    store.logUsage({ employee: id, turn: turnId, session: outcome.sessionId, ok: outcome.ok, costUsd: outcome.costUsd, ...outcome.usage, durationMs });

    if (signal.aborted) {
      // The server is stopping. Keep the lock: the next start sees it and sends a recovery wake.
      rec({ ...stamp(), type: "turn_failed", error: "interrupted: the server stopped", interrupted: true });
      store.log("turn-cut", { employee: id, turn: turnId });
      return;
    }

    if (outcome.ok) {
      rec({ ...stamp(), type: "turn_ended", result: outcome.result, costUsd: outcome.costUsd, usage: outcome.usage, contextTokens: outcome.contextTokens, durationMs });
      store.markDelivered(id, lock.items);
      const cur = store.state(id);
      store.setState(id, {
        lock: null, contextTokens: outcome.contextTokens, lastTurnAt: nowIso(), lastError: null,
        turns: cur.turns + 1, failures: 0, retryAt: null,
        redeliver: cur.redeliver.filter((x) => !lock.items.includes(x)),
      });
      store.log("turn-end", { employee: id, turn: turnId, costUsd: outcome.costUsd, durationMs });
      if (emp.kind === "temp" && tempDone(store, emp)) retireTemp(store, emp);
      return;
    }

    // Failed: keep the items, wait longer each time, and stop the employee after too many in a row.
    const error = outcome.error ?? "unknown error";
    rec({ ...stamp(), type: "turn_failed", error, interrupted: false });
    const cur = store.state(id);
    const failures = cur.failures + 1;
    const wait = Math.min(this.retryBaseMs * 2 ** (failures - 1), 10 * 60_000);
    store.setState(id, {
      lock: null, lastTurnAt: nowIso(), lastError: error, failures,
      retryAt: new Date(Date.now() + wait).toISOString(),
      redeliver: [...new Set([...cur.redeliver, ...lock.items])],
    });
    store.log("turn-failed", { employee: id, turn: turnId, error: error.slice(0, 500), failures });
    if (failures >= MAX_FAILURES) {
      store.updateEmployee(id, { status: "stopped" });
      tellManager(store, emp, `${emp.name} was stopped by the office`,
        `${emp.name} (${emp.id}) failed ${failures} turns in a row and was stopped. Last error: ${error.slice(0, 300)}\nIts mail is kept. The owner can start it again.`);
      store.log("employee-stopped", { employee: id, reason: `${failures} failed turns in a row`, by: "office" });
    }
  }
}
