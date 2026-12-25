// Each OpenCode employee's own `opencode serve`: started by the office in the employee's working copy, on
// 127.0.0.1 with a fresh password, checked, and stopped. Its process id and start time are written down, so a
// server an earlier run of the office left behind is ended, and never a process that merely got the same id.
// The turn that uses a server is the OpenCode runtime's (step 3 of docs/opencode-plan.md).
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { realProcs, type Procs } from "../engine/proc.ts";
import { sessionEnv } from "./claude.ts";
import {
  OPENCODE_TESTED, SERVE_ARGS, makeHome, npmInstallPlugin, opencodeBin, opencodeHomeOf, opencodePaths, pluginInstalled, serverEnv, writeBareConfig, writeConfig,
  writeGuard,
} from "./opencode-home.ts";

/** A running server: where it listens and how to get in. The password is held here only, never written down. */
export interface OpenCodeServer {
  employeeId: string;
  url: string;
  password: string;
  pid: number;
  version: string;
  /** Settled when the process has ended, for whatever reason. */
  exited: Promise<void>;
}

export interface ServerSpec {
  employeeId: string; cwd: string; configDir: string; model: string;
  /** More for the server's environment: the way back to the office for its guard. OpenCode's own settings win. */
  env?: Record<string, string>;
  /** The employee's standing text, written to its standing file. */
  standing?: string;
  /** The owner's outside tool servers for this employee, in Claude Code's form. */
  servers?: Record<string, Record<string, unknown>>;
  /** Skills switched off for this employee. */
  skillsOff?: string[];
  /** A server that runs no turn (the Settings page's): a settings file with nothing of an employee's. */
  bare?: boolean;
}

export interface ServersOptions {
  bin?: () => string | null;
  procs?: Procs;
  /** Installs the plugin package into OpenCode's config folder; npm by default. */
  install?: (dir: string) => Promise<void>;
  /** How long a server may take to say where it listens and answer its health check. */
  startMs?: number;
  /** How long a server may take to end after SIGTERM before it is killed. */
  stopMs?: number;
  /** A server's log is moved aside (to .1) past this size. */
  logCap?: number;
}

interface Running extends OpenCodeServer {
  child: ChildProcess;
  pidFile: string;
  stopping: Promise<void> | null;
}

/** The header OpenCode's server checks: user "opencode" and the password it was started with. */
export const authHeader = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

/**
 * One call to an OpenCode server, on a connection of its own (node:http with no agent), never through fetch.
 * `--port 0` gives 4096 whenever it is free, so one server after another has the same address; after the office had
 * read and closed one server's event stream through fetch, the next server's event stream was reset (ECONNRESET) on
 * the real 1.19.6 (17 Dec), even with `connection: close`, until about 5 s had passed. Through node:http with no agent,
 * and from a new process, it was not: the state was fetch's own pool, in the office's process.
 * Resolves with the response once its head is in; its body is read by the caller.
 */
export function ocRequest(url: string, o: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : Buffer.from(o.body);
    const q = http.request(url, {
      method: o.method ?? "GET", agent: false, signal: o.signal,
      headers: { ...o.headers, ...(data ? { "content-length": String(data.length) } : {}) },
    }, resolve);
    q.on("error", reject);
    q.end(data);
  });
}

/** A response's whole body, as text. */
export async function bodyText(res: http.IncomingMessage): Promise<string> {
  let text = "";
  res.setEncoding("utf8");
  for await (const c of res) text += c;
  return text;
}

const LISTENING = /opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/;

export class OpenCodeServers {
  /** Something went wrong with an employee's server outside a call: it stopped by itself, or a setup step failed. */
  onProblem?: ((employeeId: string, text: string) => void) | undefined;

  private readonly running = new Map<string, Running>();
  private readonly starting = new Map<string, Promise<OpenCodeServer>>();
  /** The plugin package install, once per opencode-home in this run of the office. */
  private readonly installs = new Map<string, Promise<void>>();
  private closed = false;

  /** Where the `opencode` program is (the terminal view runs the same one). */
  readonly bin: () => string | null;
  private readonly procs: Procs;
  private readonly install: (dir: string) => Promise<void>;
  private readonly startMs: number;
  private readonly stopMs: number;
  private readonly logCap: number;

  constructor(o: ServersOptions = {}) {
    this.bin = o.bin ?? opencodeBin;
    this.procs = o.procs ?? realProcs;
    this.install = o.install ?? npmInstallPlugin;
    this.startMs = o.startMs ?? 30_000;
    this.stopMs = o.stopMs ?? 10_000;
    this.logCap = o.logCap ?? 1024 * 1024;
  }

  /** The employee's running server, if there is one and it is not being stopped. */
  get(employeeId: string): OpenCodeServer | undefined {
    const r = this.running.get(employeeId);
    return r && !r.stopping ? r : undefined;
  }

  /** The employees with a running server, with its process id. */
  pids(): Record<string, number> {
    return Object.fromEntries([...this.running.values()].filter((r) => !r.stopping).map((r) => [r.employeeId, r.pid]));
  }

  /**
   * The employee's server, started if it is not running. One start at a time for each employee: two callers at
   * once get the same server. Throws when it cannot start, or starts on an OpenCode the office has not tried.
   */
  start(spec: ServerSpec): Promise<OpenCodeServer> {
    const id = spec.employeeId;
    const busy = this.starting.get(id);
    if (busy) return busy;
    const p = this.startNow(spec).finally(() => { if (this.starting.get(id) === p) this.starting.delete(id); });
    this.starting.set(id, p);
    return p;
  }

  private async startNow(spec: ServerSpec): Promise<OpenCodeServer> {
    const id = spec.employeeId;
    const had = this.running.get(id);
    if (had?.stopping) await had.stopping;
    else if (had) return had;
    if (this.closed) throw new Error("the office is stopping");
    const bin = this.bin();
    if (!bin) throw new Error("OpenCode is not installed for the office's server (no `opencode` program found; OFFICE_OPENCODE can name it).");

    const home = opencodeHomeOf(spec.configDir);
    const p = opencodePaths(home, id);
    makeHome(p);
    await this.pluginOnce(p.pluginDir, id);
    // The owner's own skills are in the data folder, beside claude-home.
    if (spec.bare) writeBareConfig(p);
    else writeConfig(p, { model: spec.model, cwd: spec.cwd, servers: spec.servers ?? {}, skillsOff: spec.skillsOff ?? [], ownSkills: path.join(path.dirname(spec.configDir), "skills") }, spec.standing ?? "");
    writeGuard(p);
    await this.endLeftover(p.pidFile);
    if (this.closed) throw new Error("the office is stopping");

    const password = crypto.randomBytes(24).toString("base64url");
    const log = this.logTo(p.logFile);
    const child = spawn(bin, SERVE_ARGS, { cwd: spec.cwd, env: serverEnv({ ...sessionEnv(id, spec.configDir), ...spec.env }, p, password), stdio: ["ignore", "pipe", "pipe"], detached: true });
    const exited = new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once("exit", () => r()); });
    child.once("error", () => { /* no process: the start check says so */ });
    let tail = "";
    let out = "";
    let url = "";
    let heard: (u: string) => void = () => {};
    const said = new Promise<string>((r) => { heard = r; });
    child.stdout!.on("data", (d) => {
      log(d);
      if (url) return;
      out = (out + String(d)).slice(-2000);
      const m = LISTENING.exec(out);
      if (m) { url = m[1]!; heard(url); }
    });
    child.stderr!.on("data", (d) => { log(d); tail = (tail + String(d)).slice(-1000); });
    const pid = child.pid ?? 0;
    if (pid) fs.writeFileSync(p.pidFile, JSON.stringify({ pid, started: this.procs.pidStarted(pid) }), { mode: 0o600 });
    log(`--- ${new Date().toISOString()} the office started opencode serve, pid ${pid || "none"}\n`);

    const server: Running = { employeeId: id, url: "", password, pid, version: "", exited, child, pidFile: p.pidFile, stopping: null };
    const tailText = () => (tail.trim() ? `: ${tail.trim().slice(-400)}` : "");
    try {
      if (!pid) throw new Error("OpenCode's server did not start");
      const until = Date.now() + this.startMs;
      const where = await Promise.race([
        said,
        exited.then(() => { throw new Error(`OpenCode's server ended at once${tailText()}`); }),
        new Promise<never>((_, no) => setTimeout(() => no(new Error(`OpenCode's server did not say where it listens within ${Math.round(this.startMs / 1000)} s${tailText()}`)), this.startMs).unref()),
      ]);
      server.url = where;
      const health = await this.healthBy(server, until, exited);
      if (health.version !== OPENCODE_TESTED) {
        throw new Error(`OpenCode ${health.version || "(no version)"} is installed; the office was built and tried with ${OPENCODE_TESTED} only. Install that one: Settings, Engines, or office engines install opencode.`);
      }
      server.version = health.version;
    } catch (e) {
      await this.end(server);
      throw e;
    }
    this.running.set(id, server);
    // A server that ends by itself (a crash) leaves nothing behind that a later start would trust.
    void exited.then(() => {
      if (server.stopping || this.running.get(id) !== server) return;
      this.running.delete(id);
      removePidFile(server.pidFile, server.pid);
      log(`--- ${new Date().toISOString()} opencode serve ended by itself (exit ${child.exitCode ?? child.signalCode})\n`);
      this.onProblem?.(id, `OpenCode's server stopped by itself${tailText()}`);
    });
    return server;
  }

  /** Ask a server whether it is well, and which version it is. Throws when it does not answer, or refuses. */
  async health(server: OpenCodeServer): Promise<{ healthy: boolean; version: string }> {
    const res = await ocRequest(`${server.url}/global/health`, { headers: { authorization: authHeader(server.password) }, signal: AbortSignal.timeout(5_000) });
    const text = await bodyText(res);
    if (res.statusCode !== 200) throw new Error(`OpenCode's server answered ${res.statusCode} to its health check`);
    const body = JSON.parse(text) as { healthy?: unknown; version?: unknown };
    return { healthy: body?.healthy === true, version: typeof body?.version === "string" ? body.version : "" };
  }

  /** The health check, tried again until the server answers well or the start time is up. */
  private async healthBy(server: OpenCodeServer, until: number, exited: Promise<void>): Promise<{ healthy: boolean; version: string }> {
    let last = "";
    let gone = false;
    void exited.then(() => { gone = true; });
    for (;;) {
      if (gone) throw new Error("OpenCode's server ended during its health check");
      try {
        const h = await this.health(server);
        if (h.healthy) return h;
        last = "it says it is not healthy";
      } catch (e) {
        last = String((e as Error)?.message ?? e);
      }
      if (Date.now() > until) throw new Error(`OpenCode's server did not pass its health check: ${last}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Stop an employee's server and wait until it is gone; its process id file goes with it. */
  async stop(employeeId: string): Promise<void> {
    await this.starting.get(employeeId)?.catch(() => {});
    const r = this.running.get(employeeId);
    if (!r) return;
    await this.end(r);
  }

  /** Stop every server; no new one starts after this. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.starting.values()]);
    await Promise.allSettled([...this.running.keys()].map((id) => this.stop(id)));
  }

  /**
   * End the servers an earlier run of the office left running in this opencode-home (it was killed, or crashed),
   * each only when its process is surely that server. Returns the employees whose server was ended.
   */
  async endLeftovers(home: string): Promise<string[]> {
    const run = path.join(home, "run");
    let names: string[] = [];
    try { names = fs.readdirSync(run).filter((n) => n.endsWith(".pid")); } catch { return []; }
    const ended: string[] = [];
    for (const n of names) {
      const id = n.slice(0, -4);
      if (this.running.has(id) || this.starting.has(id)) continue; // this run's own
      if (await this.endLeftover(path.join(run, n))) ended.push(id);
    }
    return ended;
  }

  /** SIGTERM to the server's group, SIGKILL when it has not ended in time. */
  private end(r: Running): Promise<void> {
    r.stopping ??= (async () => {
      const gone = (ms: number) => Promise.race([r.exited.then(() => true), new Promise<boolean>((ok) => setTimeout(() => ok(false), ms).unref())]);
      const sig = (s: NodeJS.Signals) => { try { if (r.pid) process.kill(-r.pid, s); } catch { /* gone */ } };
      if (r.child.exitCode === null && r.child.signalCode === null) {
        sig("SIGTERM");
        if (!(await gone(this.stopMs))) { sig("SIGKILL"); await gone(5_000); }
      }
      if (this.running.get(r.employeeId) === r) this.running.delete(r.employeeId);
      removePidFile(r.pidFile, r.pid);
    })();
    return r.stopping;
  }

  /** A server an earlier run of the office left for this employee is ended, when it is surely that one. */
  private async endLeftover(pidFile: string): Promise<boolean> {
    let old: { pid?: number; started?: string | null } = {};
    try { old = JSON.parse(fs.readFileSync(pidFile, "utf8")); } catch { /* none, or unreadable */ }
    fs.rmSync(pidFile, { force: true });
    if (!old.pid || !old.started || this.procs.pidStarted(old.pid) !== old.started) return false;
    this.procs.killGroup(old.pid);
    for (let i = 0; i < 100 && this.procs.pidStarted(old.pid) === old.started; i++) await new Promise((r) => setTimeout(r, 50));
    return true;
  }

  /** The plugin package, installed once before the first server in this opencode-home starts. A failure is told, not fatal: OpenCode then tries itself. */
  private pluginOnce(dir: string, employeeId: string): Promise<void> {
    let p = this.installs.get(dir);
    if (!p) {
      p = (pluginInstalled(dir) ? Promise.resolve() : this.install(dir)).catch((e) => {
        this.onProblem?.(employeeId, `OpenCode's plugin package could not be installed (OpenCode will try itself, from npm): ${String((e as Error)?.message ?? e).slice(0, 400)}`);
      });
      this.installs.set(dir, p);
    }
    return p;
  }

  /** Appends a server's output to its own log, moved aside to .1 once it passes the cap. */
  private logTo(file: string): (chunk: Buffer | string) => void {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* new */ }
    return (chunk) => {
      try {
        if (size > this.logCap) { fs.renameSync(file, `${file}.1`); size = 0; }
        fs.appendFileSync(file, chunk, { mode: 0o600 });
        size += Buffer.byteLength(chunk);
      } catch { /* a log that cannot be written does not stop the server */ }
    };
  }
}

/** Remove a process id file, unless it names another process by now (a newer server's). */
function removePidFile(file: string, pid: number): void {
  try {
    const now = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number };
    if (now.pid !== pid) return;
  } catch { /* unreadable: removed */ }
  fs.rmSync(file, { force: true });
}
