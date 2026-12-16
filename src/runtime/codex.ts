// The Codex runtime: an employee whose engine is Codex runs its turns through `codex app-server`, in the background.
// The only file, with codex-home.ts and codex-rpc.ts, that knows Codex.
//
// How a turn works:
//   - one `codex app-server` process per turn, in its own process group, with CODEX_HOME = the office's codex-home;
//   - the thread is started or resumed with the employee's standing text as developer instructions;
//   - the office's file boundary is a PreToolUse hook (written in codex-home/config.toml), which reaches this
//     server through the same bridge the terminal uses (bridge-client.mjs); the office tools are its tool server;
//   - what the boundary asks about, and what Codex's own sandbox wants to step outside of, goes to the owner;
//   - the sandbox lets the employee write only in its working copy, its own folder, and the parts of the
//     project's .git that a commit in that working copy needs (gitWritable).
// An employee set to run as a terminal has instead one long-lived app-server of its own (a host), listening on a
// socket (codex-sock.ts) that Codex's terminal app can view. Its turns go to that host over a WebSocket; nothing
// else is started for it, since Codex lets only one process write a thread.
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionEnv } from "./claude.ts";
import WebSocket from "ws";
import { CodexRpc, socketLine } from "./codex-rpc.ts";
import { codexBin, isLoggedIn, prepareCodexHome, sandboxProblem } from "./codex-home.ts";
import { checkSocket, cleanSocket, linkOf, makeRunDir, pidFileOf } from "./codex-sock.ts";
import { realProcs, type Procs } from "../engine/proc.ts";
import { STARTER_DIR } from "../skills.ts";
import type { LooseEvent, Runtime, RuntimeEvent, SessionSpec, TurnOutcome, TurnRequest } from "./types.ts";

const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "bridge-client.mjs");

/** The office's codex-home, beside Claude Code's folder in the data folder. */
export const codexHomeOf = (configDir: string) => path.join(path.dirname(configDir), "codex-home");

/**
 * What git writes outside a working copy when it commits there. A project's working copy is a git worktree: its
 * index, HEAD and rebase state are in the repository's .git/worktrees/<name>, and new objects, branches and their
 * logs in .git/objects, refs and logs. Codex's sandbox keeps a .git read-only, so without these a Codex employee
 * cannot commit. The rest of .git stays read-only: its config and hooks, which would run for everyone. So does
 * the file packed-refs: deleting a branch is a step outside the sandbox, answered by the employee's level.
 */
export function gitWritable(cwd: string): string[] {
  let gitdir: string;
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(cwd, ".git"), "utf8"));
    if (!m) return [];
    gitdir = path.resolve(cwd, m[1]!.trim());
  } catch { return []; } // no .git file: not a worktree (a plain folder, or a repository's own checkout)
  let common: string;
  try { common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim()); } catch { return []; }
  return [gitdir, ...["objects", "refs", "logs"].map((d) => path.join(common, d))].filter((d) => fs.existsSync(d));
}

/** A Claude model name means nothing to Codex: its own default is used then. */
export const codexModel = (model: string): string | null => (!model || /^(claude|opus|sonnet|haiku|fable)/i.test(model) ? null : model);

/** Outside tool servers, from Claude Code's form into Codex's. */
export function codexServers(servers: Record<string, Record<string, unknown>>): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, s] of Object.entries(servers)) {
    if (typeof s.command === "string") out[name] = { command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}) };
    else if (typeof s.url === "string") out[name] = { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) };
  }
  return out;
}

const hasSkill = (dir: string, name: string) => fs.existsSync(path.join(dir, name, "SKILL.md"));
const folders = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };

/**
 * The office's skills for a Codex turn. Codex reads them where they are kept (the starters beside the code, the
 * owner's own in the data folder), not from Claude Code's folder, which no employee may read. Left off: the ones
 * switched off for this employee; a starter the owner's own skill of that name replaces; and Codex's own bundled
 * skills, which sit in codex-home where no employee may read.
 */
export function codexSkills(skillsOff: string[], home: string, ownDir: string, starterDir = STARTER_DIR): { roots: string[]; off: string } {
  const roots = [starterDir, ownDir].filter((d) => fs.existsSync(d));
  const off: string[] = skillsOff.map((n) => `{name=${JSON.stringify(n)},enabled=false}`);
  for (const n of folders(starterDir)) if (hasSkill(starterDir, n) && hasSkill(ownDir, n)) off.push(`{path=${JSON.stringify(path.join(starterDir, n, "SKILL.md"))},enabled=false}`);
  const bundled = path.join(home, "skills", ".system");
  for (const n of folders(bundled)) if (hasSkill(bundled, n)) off.push(`{path=${JSON.stringify(path.join(bundled, n, "SKILL.md"))},enabled=false}`);
  return { roots, off: `skills.config=[${off.join(",")}]` };
}

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

/** Texts of an MCP tool result's content blocks. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : `[${b?.type ?? "block"}]`)).join("\n");
}

interface Live { key: string; req: TurnRequest }

/** An employee's own long-lived app-server, for an employee that runs as a terminal. */
interface Host {
  employeeId: string;
  child: ChildProcess;
  link: string;
  /** The key its hooks and tool server show the bridge, for its whole life. */
  key: string;
  /** What its hooks are judged by between the office's turns. */
  req: TurnRequest;
  /** Ends its between-turns questions to the owner when it stops. */
  abort: AbortController;
  /** Resolves when its socket is there and checked. */
  started: Promise<void>;
  /** Its socket is there and checked. */
  up: boolean;
  exited: Promise<void>;
  /** An office turn is running on it. */
  turn: boolean;
  stopping: Promise<void> | null;
}

/** How long a host may take to make its socket. */
const HOST_START_MS = 30_000;

export class CodexRuntime implements Runtime {
  private bridge: http.Server | null = null;
  private bridgeUrl = "";
  /** Employees in a turn now, with the key their hooks and tool server must show. */
  private readonly live = new Map<string, Live>();
  /** codex-home made ready in this server run (settings written, hooks trusted). */
  private prepared: Promise<void> | null = null;
  /** Each terminal employee's own app-server, by employee. */
  private readonly hosts = new Map<string, Host>();
  private closed = false;
  onLoose?: ((employeeId: string, e: LooseEvent) => void) | undefined;

  private readonly bin: () => string | null;
  private readonly sandbox: () => string | null;
  private readonly procs: Procs;

  constructor(bin: () => string | null = codexBin, sandbox: () => string | null = () => sandboxProblem(), procs: Procs = realProcs) {
    this.bin = bin;
    this.sandbox = sandbox;
    this.procs = procs;
  }

  /** The program, or why Codex cannot run now. */
  private canRun(home: string): { bin: string } | { error: string } {
    const bin = this.bin();
    if (!bin) return { error: "Codex is not installed for the office's server (no `codex` program found; OFFICE_CODEX can name it)." };
    if (!isLoggedIn(home)) return { error: `Codex is not logged in for the office. The owner runs once: CODEX_HOME=${home} ${bin} login --device-auth` };
    const noSandbox = this.sandbox();
    if (noSandbox) return { error: noSandbox };
    return { bin };
  }

  /** The bridge is up, and codex-home holds the office's settings with its hooks trusted. */
  private async prepare(home: string, bin: string, env: Record<string, string>): Promise<void> {
    await this.ready();
    this.prepared ??= prepareCodexHome(home, bin, process.execPath, CLIENT, env).catch((e) => { this.prepared = null; throw e; });
    await this.prepared;
  }

  /** The environment an app-server of the office runs with: Codex's folder, and the way back to the office. */
  private codexEnv(env: Record<string, string>, home: string, key: string): Record<string, string> {
    return Object.assign(env, { CODEX_HOME: home, OFFICE_BRIDGE_URL: this.bridgeUrl, OFFICE_BRIDGE_KEY: key });
  }

  // ---- hosts: one long-lived app-server for each employee that runs as a terminal ----

  /** Exactly these employees (Codex, as a terminal) have their app-server running; the others' are stopped. */
  keep(specs: SessionSpec[]): void {
    if (this.closed) return;
    const want = new Map(specs.map((s) => [s.employeeId, s]));
    for (const h of [...this.hosts.values()]) if (!want.has(h.employeeId) && !h.turn) void this.stopHost(h.employeeId);
    for (const s of want.values()) {
      if (this.hosts.has(s.employeeId)) continue;
      this.startHost(s).catch((e) => this.onLoose?.(s.employeeId, { type: "problem", text: String((e as Error)?.message ?? e) }));
    }
  }

  /** The employee's host, started if it is not running. Throws when it cannot start or its socket fails the checks. */
  private async startHost(spec: SessionSpec): Promise<Host> {
    const had = this.hosts.get(spec.employeeId);
    if (had && !had.stopping) { await had.started; return had; }
    if (had?.stopping) await had.stopping;
    if (this.closed) throw new Error("the office is stopping");
    const home = codexHomeOf(spec.configDir);
    const can = this.canRun(home);
    if ("error" in can) throw new Error(can.error);
    const env = sessionEnv(spec.employeeId, spec.configDir);
    await this.prepare(home, can.bin, env);
    if (this.hosts.has(spec.employeeId)) return this.startHost(spec); // started meanwhile
    makeRunDir(home);
    const link = linkOf(home, spec.employeeId);
    const pidFile = pidFileOf(home, spec.employeeId);
    await this.endLeftover(pidFile);
    cleanSocket(link);

    const key = crypto.randomBytes(24).toString("hex");
    const abort = new AbortController();
    const req: TurnRequest = { ...spec, prompt: "", signal: abort.signal };
    const skills = codexSkills(spec.skillsOff, home, path.join(path.dirname(spec.configDir), "skills"));
    const child = spawn(can.bin, ["app-server", "--listen", `unix://${link}`, "-c", skills.off], { cwd: spec.cwd, env: this.codexEnv(env, home, key), stdio: ["ignore", "ignore", "pipe"], detached: true });
    let tail = "";
    child.stderr!.on("data", (d) => { tail = (tail + String(d)).slice(-1000); });
    child.once("error", () => { /* the exit, or the start check, says so */ });
    const exited = new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once("exit", () => r()); });
    if (child.pid) fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid, started: this.procs.pidStarted(child.pid) }), { mode: 0o600 });

    const host: Host = { employeeId: spec.employeeId, child, link, key, req, abort, started: Promise.resolve(), up: false, exited, turn: false, stopping: null };
    host.started = (async () => {
      const until = Date.now() + HOST_START_MS;
      for (;;) {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw new Error(`Codex's app-server ended at once${tail ? `: ${tail.slice(-400)}` : ""}`);
        const r = checkSocket(link);
        if ("target" in r) { host.up = true; return; }
        // A folder open to others does not close by waiting; a socket may still be on its way.
        if (Date.now() > until || /socket folder/.test(r.problem)) throw new Error(`Codex's app-server made no socket the office can trust: ${r.problem}`);
        await new Promise((ok) => setTimeout(ok, 50));
      }
    })();
    this.hosts.set(spec.employeeId, host);
    this.live.set(spec.employeeId, { key, req });
    // A host that ends by itself (a crash) leaves nothing behind that a later start would trust.
    void exited.then(() => {
      if (host.stopping || this.hosts.get(spec.employeeId) !== host) return;
      this.hosts.delete(spec.employeeId);
      if (this.live.get(spec.employeeId)?.key === key) this.live.delete(spec.employeeId);
      abort.abort();
      cleanSocket(link);
      fs.rmSync(pidFile, { force: true });
      this.onLoose?.(spec.employeeId, { type: "problem", text: `Codex's app-server stopped by itself${tail ? `: ${tail.slice(-300)}` : ""}` });
    });
    try {
      await host.started;
    } catch (e) {
      await this.stopHost(spec.employeeId);
      throw e;
    }
    return host;
  }

  /** An app-server an earlier run of the office left running for this employee is ended, when it is surely that one. */
  private async endLeftover(pidFile: string): Promise<void> {
    let old: { pid?: number; started?: string | null } = {};
    try { old = JSON.parse(fs.readFileSync(pidFile, "utf8")); } catch { /* none, or unreadable */ }
    fs.rmSync(pidFile, { force: true });
    if (!old.pid || !old.started || this.procs.pidStarted(old.pid) !== old.started) return;
    this.procs.killGroup(old.pid);
    for (let i = 0; i < 100 && this.procs.pidStarted(old.pid) === old.started; i++) await new Promise((r) => setTimeout(r, 50));
  }

  /** Stop an employee's host and wait until its process is gone; its socket, link and process id file go with it. */
  private stopHost(employeeId: string): Promise<void> {
    const h = this.hosts.get(employeeId);
    if (!h) return Promise.resolve();
    h.stopping ??= (async () => {
      h.abort.abort();
      const pid = h.child.pid;
      const gone = (ms: number) => Promise.race([h.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);
      const sig = (s: NodeJS.Signals) => { try { if (pid) process.kill(-pid, s); } catch { /* gone */ } };
      sig("SIGTERM");
      if (!(await gone(10_000))) { sig("SIGKILL"); await gone(5_000); }
      if (this.hosts.get(employeeId) === h) this.hosts.delete(employeeId);
      if (this.live.get(employeeId)?.key === h.key) this.live.delete(employeeId);
      cleanSocket(h.link);
      fs.rmSync(h.link.replace(/\.sock$/, ".pid"), { force: true });
    })();
    return h.stopping;
  }

  /** The employees whose host is running with its socket checked, with its process id. */
  hostPids(): Record<string, number> {
    return Object.fromEntries([...this.hosts.values()].filter((h) => h.up && !h.stopping && h.child.pid).map((h) => [h.employeeId, h.child.pid!]));
  }

  async runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    const out: TurnOutcome = {
      ok: false, sessionId: req.resume, result: "", error: null, costUsd: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null,
    };
    const home = codexHomeOf(req.configDir);
    const can = this.canRun(home);
    if ("error" in can) { out.error = can.error; return out; }
    const bin = can.bin;

    const env = sessionEnv(req.employeeId, req.configDir);
    try {
      await this.prepare(home, bin, env);
    } catch (e) {
      out.error = `Codex could not be made ready: ${String((e as Error)?.message ?? e).slice(0, 500)}`;
      return out;
    }

    // As a terminal: the turn goes to the employee's own app-server, which Codex's terminal app may be viewing.
    // In the background: one app-server for this turn, once a host of the employee's is gone (it holds the thread).
    // The owner's own skills are in the data folder, beside claude-home.
    const skills = codexSkills(req.skillsOff, home, path.join(path.dirname(req.configDir), "skills"));
    let host: Host | null = null;
    if (req.runtime === "terminal") {
      try { host = await this.startHost(req); }
      catch (e) { out.error = String((e as Error)?.message ?? e).slice(0, 600); return out; }
    } else {
      await this.stopHost(req.employeeId);
    }

    let stderrTail = "";
    let rpc: CodexRpc;
    /** The turn's line to Codex is gone: the process, or the connection to the host. */
    let lineEnded: Promise<void>;
    /** Let go of Codex at the end of the turn, and wait for it. */
    let release: () => Promise<void>;
    /** Stop Codex's work for a cut turn: the process, or for a host only the connection. */
    let stop: () => void;
    let key: string;
    if (host) {
      key = host.key;
      const checked = checkSocket(host.link);
      if ("problem" in checked) { out.error = checked.problem; return out; }
      const ws = new WebSocket(`ws+unix://${checked.target}:/`);
      try { await new Promise<void>((ok, no) => { ws.once("open", () => ok()); ws.once("error", no); }); }
      catch (e) { out.error = `could not reach Codex's app-server: ${String((e as Error)?.message ?? e)}`; return out; }
      rpc = new CodexRpc(socketLine(ws));
      const closed = new Promise<void>((r) => { if (ws.readyState === ws.CLOSED) r(); else ws.once("close", () => r()); });
      lineEnded = Promise.race([closed, host.exited]);
      stop = () => ws.close();
      release = async () => { ws.close(); await Promise.race([closed, new Promise((r) => setTimeout(r, 5_000).unref())]); };
      host.turn = true;
      if (host.child.pid) emit({ type: "spawned", pid: host.child.pid });
    } else {
      key = crypto.randomBytes(24).toString("hex");
      const child = spawn(bin, ["app-server", "-c", skills.off], { cwd: req.cwd, env: this.codexEnv(env, home, key), stdio: ["pipe", "pipe", "pipe"], detached: true });
      child.stderr!.on("data", (d) => { stderrTail = (stderrTail + String(d)).slice(-2000); });
      if (child.pid) emit({ type: "spawned", pid: child.pid });
      rpc = new CodexRpc(child);
      const kill = (sig: NodeJS.Signals = "SIGTERM") => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ } };
      // Codex holds the thread until its process is gone: the next turn's resume is refused ("already has an active
      // writer") while it lives. So a turn ends only when its Codex has exited.
      const exited = new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once("exit", () => r()); });
      const gone = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);
      lineEnded = exited;
      stop = () => kill();
      release = async () => { kill(); if (!(await gone(10_000))) { kill("SIGKILL"); await gone(5_000); } };
    }
    this.live.set(req.employeeId, { key, req });

    let threadId: string | null = null;
    let turnId: string | null = null;
    const finals: string[] = [];
    let lastText = "";
    let limitNote = 0;
    let resetsAt: number | null = null;
    let finished!: () => void;
    const done = new Promise<void>((r) => { finished = r; });
    void lineEnded.then(() => finished());

    const onAbort = () => {
      if (threadId && turnId) rpc.request("turn/interrupt", { threadId, turnId }, 5_000).catch(() => {});
      setTimeout(() => stop(), 5_000).unref();
      out.error ??= "the turn was cut";
      finished();
    };
    if (req.signal.aborted) onAbort();
    req.signal.addEventListener("abort", onAbort, { once: true });

    // Codex wants to go past its sandbox, or past the office's rules: the owner decides, as for Claude.
    const ask = async (tool: string, input: Record<string, unknown>) => (await req.askPermission(tool, input, req.signal)).allow;
    rpc.onRequest.set("item/commandExecution/requestApproval", async (p) =>
      ({ decision: (await ask("Bash", { command: String(p?.command ?? ""), ...(p?.reason ? { reason: p.reason } : {}) })) ? "accept" : "decline" }));
    rpc.onRequest.set("item/fileChange/requestApproval", async (p) =>
      ({ decision: (await ask("Edit", { file_path: String(p?.grantRoot ?? req.cwd), ...(p?.reason ? { reason: p.reason } : {}) })) ? "accept" : "decline" }));
    rpc.onRequest.set("mcpServer/elicitation/request", () => ({ action: "decline", content: null, _meta: null }));
    rpc.onRequest.set("item/tool/requestUserInput", () => ({ answers: {} }));

    rpc.onNotify = (method, p) => {
      if (p?.threadId && threadId && p.threadId !== threadId) return;
      switch (method) {
        case "item/started": {
          const it = p.item ?? {};
          if (it.type === "commandExecution") emit({ type: "tool_use", id: it.id, name: "Bash", input: { command: it.command } });
          else if (it.type === "fileChange") emit({ type: "tool_use", id: it.id, name: "apply_patch", input: { files: (it.changes ?? []).map((c: any) => `${c.kind?.type ?? c.kind ?? "update"} ${c.path}`) } });
          else if (it.type === "mcpToolCall") emit({ type: "tool_use", id: it.id, name: `mcp__${it.server}__${it.tool}`, input: it.arguments ?? {} });
          else if (it.type === "webSearch") emit({ type: "tool_use", id: it.id, name: "WebSearch", input: { query: it.query ?? "" } });
          break;
        }
        case "item/completed": {
          const it = p.item ?? {};
          if (it.type === "agentMessage" && it.text) {
            emit({ type: "text", text: it.text });
            lastText = it.text;
            if (it.phase === "final_answer") finals.push(it.text);
          } else if (it.type === "commandExecution") {
            const failed = it.status !== "completed" || (it.exitCode ?? 0) !== 0;
            emit({ type: "tool_result", id: it.id, content: String(it.aggregatedOutput || (it.status !== "completed" ? `(${it.status ?? "not run"})` : "")), isError: failed });
          } else if (it.type === "fileChange") {
            emit({ type: "tool_result", id: it.id, content: `${it.status}: ${(it.changes ?? []).map((c: any) => c.path).join(", ")}`, isError: it.status !== "completed" });
          } else if (it.type === "mcpToolCall") {
            emit({ type: "tool_result", id: it.id, content: it.error ? String(it.error.message ?? "") : contentText(it.result?.content), isError: Boolean(it.error) || it.status === "failed" });
          } else if (it.type === "contextCompaction") {
            emit({ type: "compacted", preTokens: out.contextTokens ?? 0, postTokens: null });
          }
          break;
        }
        case "hook/completed": {
          // A call the office's hook refused never becomes an item: say so in the record.
          if (p.run?.status !== "blocked") break;
          const why = (p.run.entries ?? []).map((x: any) => String(x?.text ?? "")).filter(Boolean).join(" ");
          emit({ type: "text", text: `[The office refused a tool call${why ? `: ${why}` : ""}]` });
          break;
        }
        case "thread/tokenUsage/updated": {
          const last = p.tokenUsage?.last;
          if (!last) break;
          const cached = last.cachedInputTokens ?? 0;
          out.usage.input += Math.max(0, (last.inputTokens ?? 0) - cached);
          out.usage.cacheRead += cached;
          out.usage.cacheWrite += last.cacheWriteInputTokens ?? 0;
          out.usage.output += last.outputTokens ?? 0;
          out.contextTokens = (last.inputTokens ?? 0) + (last.outputTokens ?? 0);
          if (last.outputTokens) emit({ type: "usage", outputTokens: last.outputTokens });
          break;
        }
        case "account/rateLimits/updated": {
          const rl = p.rateLimits ?? {};
          const windows = [rl.primary, rl.secondary].filter(Boolean);
          const top = windows.sort((a: any, b: any) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0))[0];
          resetsAt = typeof top?.resetsAt === "number" ? top.resetsAt * 1000 : resetsAt;
          const reached = Boolean(rl.rateLimitReachedType) || (top?.usedPercent ?? 0) >= 100;
          const pct = Math.floor(top?.usedPercent ?? 0);
          if (reached) { out.limited = { resetsAt }; emit({ type: "limit", reached: true, resetsAt, kind: rl.limitId ?? "codex" }); }
          else if (pct >= 90 && pct > limitNote) { limitNote = pct; emit({ type: "limit", reached: false, resetsAt, kind: rl.limitId ?? "codex" }); }
          break;
        }
        case "error": {
          if (p.willRetry) break;
          const info = p.error?.codexErrorInfo;
          out.error = `codex: ${p.error?.message ?? "an error"}`;
          if (info === "usageLimitExceeded" || info === "rateLimitExceeded") out.limited = { resetsAt };
          break;
        }
        case "turn/completed": {
          const t = p.turn ?? {};
          if (turnId && t.id && t.id !== turnId) break;
          if (t.status === "completed") { out.ok = true; out.error = null; delete out.limited; }
          else out.error ??= t.error?.message ? `codex: ${t.error.message}` : `the turn ended ${t.status ?? "without a result"}`;
          finished();
          break;
        }
        default:
          break;
      }
    };

    try {
      await rpc.request("initialize", { clientInfo: { name: "the-office", version: "1" }, capabilities: { experimentalApi: true } }, 60_000);
      rpc.notify("initialized");
      if (skills.roots.length) await rpc.request("skills/extraRoots/set", { extraRoots: skills.roots }, 60_000);
      const model = codexModel(req.model);
      const writable = [req.cwd, ...req.extraDirs, ...gitWritable(req.cwd)];
      const servers = codexServers(req.servers);
      const opts = {
        cwd: req.cwd,
        // Always on-request: a step outside the sandbox is the office's question, answered by the employee's level
        // ("all" says yes without asking). "never" would refuse such steps, not allow them.
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        developerInstructions: req.standing,
        ...(model ? { model } : {}),
        config: {
          // Network and reading are as open as a Claude employee's at every level; the office's hook keeps the
          // login, keys and colleagues' folders out of reach the same way for both engines.
          sandbox_workspace_write: { writable_roots: writable, network_access: true },
          web_search: "disabled",
          // Codex reads a project's AGENTS.md; a project written for Claude employees has a CLAUDE.md instead.
          project_doc_fallback_filenames: ["CLAUDE.md"],
          ...(Object.keys(servers).length ? { mcp_servers: servers } : {}),
        },
      };
      const r = req.resume
        ? await rpc.request("thread/resume", { threadId: req.resume, ...opts }, 120_000)
        : await rpc.request("thread/start", opts, 120_000);
      threadId = String(r?.thread?.id ?? "");
      if (!threadId) throw new Error("codex started no thread");
      out.sessionId = threadId;
      emit({ type: "session", sessionId: threadId, model: String(r?.model ?? model ?? "codex"), login: "codex" });

      if (req.prompt.startsWith("/compact")) {
        // The office's compaction: Codex's own, on the thread. Its end is the compaction item, or the turn it runs in.
        await rpc.request("thread/compact/start", { threadId }, 60_000);
        const timer = setTimeout(() => { out.error ??= "the compaction did not end in time"; finished(); }, 10 * 60_000);
        const was = rpc.onNotify;
        rpc.onNotify = (m, p) => {
          was(m, p);
          if (m === "item/completed" && p?.item?.type === "contextCompaction") { out.ok = true; out.error = null; finished(); }
        };
        await done;
        clearTimeout(timer);
      } else {
        const t = await rpc.request("turn/start", {
          threadId,
          input: [{ type: "text", text: req.prompt }],
          sandboxPolicy: { type: "workspaceWrite", writableRoots: writable, networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        }, 120_000);
        turnId = t?.turn?.id ?? null;
        await done;
      }
      out.result = finals.join("\n\n") || lastText;
      if (!out.ok && !out.error) out.error = `codex ended without a result${stderrTail ? `\n${stderrTail.slice(-600)}` : ""}`;
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 600);
      out.ok = false;
      out.error = stderrTail ? `${msg}\n${stderrTail.slice(-600)}` : msg;
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      await release();
      if (host) {
        host.turn = false;
        // Between the office's turns the host's hooks are judged as before the turn.
        if (this.hosts.get(req.employeeId) === host) this.live.set(req.employeeId, { key: host.key, req: host.req });
        else if (this.live.get(req.employeeId)?.key === key) this.live.delete(req.employeeId);
      } else if (this.live.get(req.employeeId)?.key === key) {
        this.live.delete(req.employeeId);
      }
    }
    return out;
  }

  // ---- the bridge: the office's hook and tool server inside Codex reach the office here ----

  private async ready(): Promise<void> {
    if (this.bridge) return;
    const server = http.createServer((q, s) => void this.onBridge(q, s));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.unref();
    this.bridge = server;
    this.bridgeUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  private async onBridge(q: http.IncomingMessage, s: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => { s.writeHead(status, { "content-type": "application/json" }); s.end(JSON.stringify(body)); };
    try {
      const id = String(q.headers["x-office-employee"] ?? "");
      const key = String(q.headers["x-office-key"] ?? "");
      const live = this.live.get(id);
      if (!live || key.length !== live.key.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(live.key))) return reply(403, { error: "not allowed" });
      const chunks: Buffer[] = [];
      for await (const c of q) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const req = live.req;
      if (q.url === "/hook") return reply(200, { output: await this.onHook(req, body) });
      if (q.url === "/tools") {
        return reply(200, {
          tools: req.tools.map((t) => ({
            name: t.name, description: t.description,
            inputSchema: {
              type: "object",
              properties: Object.fromEntries(Object.entries(t.params).map(([k, p]) => [k, { type: p.type, description: p.description, ...(p.enum ? { enum: p.enum } : {}) }])),
              required: Object.entries(t.params).filter(([, p]) => !p.optional).map(([k]) => k),
            },
          })),
        });
      }
      if (q.url === "/tool") {
        const tool = req.tools.find((t) => t.name === body.name);
        if (!tool) return reply(200, { text: `No such office tool: ${body.name}`, isError: true });
        try { return reply(200, await tool.run(body.args ?? {})); }
        catch (e) { return reply(200, { text: `The office tool failed: ${String((e as Error)?.message ?? e)}`, isError: true }); }
      }
      reply(404, { error: "no such route" });
    } catch (e) {
      reply(400, { error: String((e as Error)?.message ?? e) });
    }
  }

  /** The office's file boundary, before every tool call. Codex hooks can allow or deny, not ask: a question goes to the owner here, and the hook waits. */
  private async onHook(req: TurnRequest, ev: Record<string, any>): Promise<unknown> {
    if (ev.hook_event_name !== "PreToolUse") return {};
    const tool = String(ev.tool_name ?? "");
    const input = (ev.tool_input && typeof ev.tool_input === "object" ? ev.tool_input : {}) as Record<string, unknown>;
    // Codex's own file edits (apply_patch) come as patch text: each file it names is judged as a write to that file.
    const patch = patchText(input);
    const base = typeof ev.cwd === "string" && ev.cwd ? ev.cwd : req.cwd;
    // The call itself is always judged; a patch it carries (apply_patch, or one fed to the shell) adds its files.
    const each = [req.checkTool?.(tool, input), ...(patch === null ? [] : patchFiles(patch).map((f) => req.checkTool?.("Write", { file_path: path.resolve(base, f) })))];
    const v = each.find((x) => x?.decision === "deny") ?? each.find(Boolean);
    if (!v) {
      // At "ask", a shell command off the everyday list is the owner's question, as it is for a Claude employee;
      // Codex alone would run it in its sandbox without asking. The office's rules pass the everyday ones.
      if (tool === "Bash" && req.permissions === "ask") {
        const d = await req.askPermission(tool, input, req.signal);
        return d.allow ? {} : deny(d.message);
      }
      return {};
    }
    if (v.decision === "deny") return deny(v.reason);
    const d = await req.askPermission(tool, input, req.signal);
    return d.allow ? {} : deny(d.message);
  }

  /** Stop every host and wait for each process to be gone, then the bridge. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.hosts.keys()].map((id) => this.stopHost(id)));
    this.bridge?.close();
    this.bridge = null;
  }
}

/** The patch text of a Codex file edit, wherever the hook input carries it; null when the call is not a patch. */
export function patchText(input: Record<string, unknown>): string | null {
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.includes("*** Begin Patch")) return v;
    if (Array.isArray(v)) for (const w of v) if (typeof w === "string" && w.includes("*** Begin Patch")) return w;
  }
  return null;
}

/** Every file a patch adds, changes, deletes or moves to. */
export function patchFiles(patch: string): string[] {
  const out: string[] = [];
  for (const line of patch.split("\n")) {
    const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(line);
    if (m) out.push(m[1]!);
  }
  return [...new Set(out)];
}
