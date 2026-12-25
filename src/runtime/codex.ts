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
import { attachViewer, LAST_OUT_CHARS, newScreen, type Pty, type Shown, type TerminalViews, type Viewer } from "./pty-view.ts";
import { STARTER_DIR } from "../skills.ts";
import { runTool, toolList, type LooseEvent, type Runtime, type RuntimeEvent, type SessionSpec, type TurnOutcome, type TurnRequest } from "./types.ts";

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

interface Live {
  key: string;
  req: TurnRequest;
  /** Aborted when the office turn this is for ends: a question still open from it is no longer waited for. */
  ends?: AbortController;
}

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
  /** What the host was started with; a host that no longer fits is started again when it is idle. */
  launchKey: string;
  /** The office's one connection to it, open for the host's whole life. Every office turn runs on it. */
  rpc: CodexRpc | null;
  /** Resolves when that connection closes. */
  rpcClosed: Promise<void>;
  /** The thread the office's connection has open, and the model Codex named for it. */
  thread: string | null;
  model: string;
  /** The office turn running now, whose events it follows. turnId is null until turn/start has answered. */
  office: { turnId: string | null; all: boolean; follow: Follow; held: [string, any][] } | null;
  /** Turns the office did not start (typed in the terminal app, or an office turn that was cut), by turn id. */
  others: Map<string, Follow>;
  /** When each turn in `others` was last heard from, and by which event. */
  heard: Map<string, { at: number; method: string }>;
  /** Called when a turn in `others` ends. */
  quiet: (() => void)[];
  /** Its thread has a turn written, so Codex's terminal app can open it (a thread with no turn cannot be resumed). */
  shown: boolean;
}

/** Codex's terminal app, viewing an employee's host: what the Terminal tab shows. */
interface View extends Shown {
  host: Host;
  thread: string;
  spawnedAt: number;
}

/** Follows one Codex turn's notifications. */
interface Follow { notify(method: string, p: any): void }

/** The turn a notification belongs to, when it names one. */
const turnOf = (method: string, p: any): string | undefined =>
  method === "turn/started" || method === "turn/completed" ? p?.turn?.id : typeof p?.turnId === "string" ? p.turnId : undefined;

/** The text of a user message item (what was typed). */
const userText = (it: any): string =>
  typeof it?.text === "string" ? it.text : Array.isArray(it?.content) ? it.content.map((c: any) => (c?.type === "text" ? String(c.text ?? "") : "")).join("") : "";

/**
 * Follows a Codex turn's notifications into the office's events and its outcome: tool calls and their results,
 * the model's words, tokens, the plan's limits, errors. `ended` is called when the turn is over. `typed` is told
 * the words of a user message, for a turn someone typed in the terminal app.
 */
function followTurn(out: TurnOutcome, emit: (e: RuntimeEvent) => void, ended: () => void, typed?: (text: string) => void): Follow & { result(): string } {
  const finals: string[] = [];
  let lastText = "";
  let limitNote = 0;
  let resetsAt: number | null = null;
  return {
    result: () => finals.join("\n\n") || lastText,
    notify: (method, p) => {
      switch (method) {
        case "item/started": {
          const it = p.item ?? {};
          if (it.type === "userMessage") typed?.(userText(it));
          else if (it.type === "commandExecution") emit({ type: "tool_use", id: it.id, name: "Bash", input: { command: it.command } });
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
          if (t.status === "completed") { out.ok = true; out.error = null; delete out.limited; }
          else out.error ??= t.error?.message ? `codex: ${t.error.message}` : `the turn ended ${t.status ?? "without a result"}`;
          ended();
          break;
        }
        default:
          break;
      }
    },
  };
}

const blankOutcome = (sessionId: string | null): TurnOutcome => ({
  ok: false, sessionId, result: "", error: null, costUsd: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null,
});

/** How long a cut office turn on a host may go on after it was asked to stop, before the host is stopped. */
const CUT_GRACE_MS = 5_000;

/** How long a turn the office did not start may go with no event before the office's next turn stops waiting for it.
 * Long, because a command that prints nothing (a quiet build or test run) sends no event until it ends (owner, 16 Dec). */
const TYPED_QUIET_MS = 15 * 60_000;

/** The folders a turn may write in: the working copy, the extra ones, and what a git commit there needs. */
const writableOf = (spec: SessionSpec) => [spec.cwd, ...spec.extraDirs, ...gitWritable(spec.cwd)];

/** How the office opens a thread for this employee: thread/start's and thread/resume's settings. */
function threadOpts(spec: SessionSpec): Record<string, unknown> {
  const model = codexModel(spec.model);
  const servers = codexServers(spec.servers);
  return {
    cwd: spec.cwd,
    // Always on-request: a step outside the sandbox is the office's question, answered by the employee's level
    // ("all" says yes without asking). "never" would refuse such steps, not allow them.
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    developerInstructions: spec.standing,
    ...(model ? { model } : {}),
    config: {
      // Network and reading are as open as a Claude employee's at every level; the office's hook keeps the
      // login, keys and colleagues' folders out of reach the same way for both engines.
      sandbox_workspace_write: { writable_roots: writableOf(spec), network_access: true },
      web_search: "disabled",
      // Codex reads a project's AGENTS.md; a project written for Claude employees has a CLAUDE.md instead.
      project_doc_fallback_filenames: ["CLAUDE.md"],
      ...(Object.keys(servers).length ? { mcp_servers: servers } : {}),
    },
  };
}

/** Codex's questions on a connection: going past its sandbox goes to the owner, as for Claude; the rest is declined. */
function answerQuestions(rpc: CodexRpc, req: () => TurnRequest | null): void {
  const ask = async (tool: string, input: Record<string, unknown>) => {
    const r = req();
    return r ? (await r.askPermission(tool, input, r.signal)).allow : false;
  };
  rpc.onRequest.set("item/commandExecution/requestApproval", async (p) =>
    ({ decision: (await ask("Bash", { command: String(p?.command ?? ""), ...(p?.reason ? { reason: p.reason } : {}) })) ? "accept" : "decline" }));
  rpc.onRequest.set("item/fileChange/requestApproval", async (p) =>
    ({ decision: (await ask("Edit", { file_path: String(p?.grantRoot ?? req()?.cwd ?? ""), ...(p?.reason ? { reason: p.reason } : {}) })) ? "accept" : "decline" }));
  rpc.onRequest.set("mcpServer/elicitation/request", () => ({ action: "decline", content: null, _meta: null }));
  rpc.onRequest.set("item/tool/requestUserInput", () => ({ answers: {} }));
}

/** The sandbox of one turn the office starts. */
/**
 * The employee's working folder, untrusted for Codex: an app-server setting (`-c`), so it holds over a trust saved in
 * Codex's config.toml. Codex loads a folder's own `.codex` settings (its config, hooks) only when the folder is
 * trusted; an employee can write those files, so they must not change how Codex runs it. And Codex's terminal app,
 * joined with --remote, asks "Trust this folder?" (blocking the Terminal tab) unless a trust level is saved for the
 * folder: untrusted counts as saved. The office sets the approval policy and the sandbox itself, on every thread
 * and turn, so these do not change. Seen on Codex 0.180.0.
 */
export const untrustedFolder = (cwd: string): string => `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`;

const sandboxOf = (spec: SessionSpec) => ({ type: "workspaceWrite", writableRoots: writableOf(spec), networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false });

/** What a host is started with: when this changes, the host is started again (as a Claude terminal is). */
const hostKey = (s: SessionSpec) =>
  JSON.stringify([s.cwd, s.model, s.standing, s.extraDirs, s.permissions, [...s.skillsOff].sort(), Object.keys(s.servers).sort(), s.tools.map((t) => t.name)]);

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
  /** Hosts being started, by employee. */
  private readonly starting = new Map<string, Promise<Host>>();
  /** Codex's terminal app viewing each host, by employee. */
  private readonly views = new Map<string, View>();
  /** Views that ended at once, so they are not started again in a tight circle. */
  private readonly quickExits = new Map<string, { n: number; until: number }>();
  private spawnPty: ((file: string, args: string[], o: Record<string, unknown>) => Pty) | null = null;
  private closed = false;
  onLoose?: ((employeeId: string, e: LooseEvent) => void) | undefined;
  /** How long a turn typed in the terminal may go unheard before an office turn stops waiting for it. */
  typedQuietMs = TYPED_QUIET_MS;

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
    const idle = (h: Host) => !h.turn && h.others.size === 0;
    for (const h of [...this.hosts.values()]) if (!want.has(h.employeeId) && idle(h)) void this.stopHost(h.employeeId);
    for (const s of want.values()) {
      const h = this.hosts.get(s.employeeId);
      // Started with other settings (standing text, model, level, tools): started again once it is idle.
      if (h && !h.stopping && h.launchKey !== hostKey(s) && idle(h)) {
        void this.stopHost(s.employeeId).then(() => { if (!this.closed && !this.hosts.has(s.employeeId)) this.keep([...want.values()]); });
        continue;
      }
      if (h) { if (h.up && !h.stopping) this.showHost(h); continue; }
      this.startHost(s).then((nh) => this.showHost(nh)).catch((e) => this.onLoose?.(s.employeeId, { type: "problem", text: String((e as Error)?.message ?? e) }));
    }
  }

  /**
   * The employee's host, started if it is not running. Throws when it cannot start or its socket fails the checks.
   * One start at a time for each employee: keep and a turn asking at once get the same host, never two.
   */
  private startHost(spec: SessionSpec): Promise<Host> {
    const id = spec.employeeId;
    const busy = this.starting.get(id);
    if (busy) return busy;
    const p = this.startHostNow(spec).finally(() => { if (this.starting.get(id) === p) this.starting.delete(id); });
    this.starting.set(id, p);
    return p;
  }

  private async startHostNow(spec: SessionSpec): Promise<Host> {
    const had = this.hosts.get(spec.employeeId);
    if (had && !had.stopping) { await had.started; return had; }
    if (had?.stopping) await had.stopping;
    if (this.closed) throw new Error("the office is stopping");
    const home = codexHomeOf(spec.configDir);
    const can = this.canRun(home);
    if ("error" in can) throw new Error(can.error);
    const env = sessionEnv(spec.employeeId, spec.configDir);
    await this.prepare(home, can.bin, env);
    if (this.hosts.has(spec.employeeId)) return this.startHostNow(spec); // started meanwhile
    makeRunDir(home);
    const link = linkOf(home, spec.employeeId);
    const pidFile = pidFileOf(home, spec.employeeId);
    await this.endLeftover(pidFile);
    cleanSocket(link);

    const key = crypto.randomBytes(24).toString("hex");
    const abort = new AbortController();
    const req: TurnRequest = { ...spec, prompt: "", signal: abort.signal };
    const skills = codexSkills(spec.skillsOff, home, path.join(path.dirname(spec.configDir), "skills"));
    // The sandbox's extra folders are the app-server's own setting: the terminal app refuses them with --remote,
    // and the turns typed there use the app-server's. The office's turns name them on each turn as well.
    const roots = ["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(writableOf(spec))}`, "-c", "sandbox_workspace_write.network_access=true"];
    const child = spawn(can.bin, ["app-server", "--listen", `unix://${link}`, "-c", skills.off, "-c", untrustedFolder(spec.cwd), ...roots], { cwd: spec.cwd, env: this.codexEnv(env, home, key), stdio: ["ignore", "ignore", "pipe"], detached: true });
    let tail = "";
    child.stderr!.on("data", (d) => { tail = (tail + String(d)).slice(-1000); });
    child.once("error", () => { /* the exit, or the start check, says so */ });
    const exited = new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once("exit", () => r()); });
    if (child.pid) fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid, started: this.procs.pidStarted(child.pid) }), { mode: 0o600 });

    const host: Host = {
      employeeId: spec.employeeId, child, link, key, req, abort, started: Promise.resolve(), up: false, exited, turn: false, stopping: null,
      launchKey: hostKey(spec), rpc: null, rpcClosed: Promise.resolve(), thread: null, model: "", office: null, others: new Map(), heard: new Map(), quiet: [], shown: false,
    };
    host.started = (async () => {
      const until = Date.now() + HOST_START_MS;
      let target = "";
      for (;;) {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw new Error(`Codex's app-server ended at once${tail ? `: ${tail.slice(-400)}` : ""}`);
        const r = checkSocket(link);
        if ("target" in r) { target = r.target; break; }
        // A folder open to others does not close by waiting; a socket may still be on its way.
        if (Date.now() > until || /socket folder/.test(r.problem)) throw new Error(`Codex's app-server made no socket the office can trust: ${r.problem}`);
        await new Promise((ok) => setTimeout(ok, 50));
      }
      await this.connect(host, target, spec, skills.roots);
      host.up = true;
    })();
    this.hosts.set(spec.employeeId, host);
    this.live.set(spec.employeeId, { key, req });
    // A host that ends by itself (a crash) leaves nothing behind that a later start would trust.
    void exited.then(() => {
      if (host.stopping || this.hosts.get(spec.employeeId) !== host) return;
      this.hosts.delete(spec.employeeId);
      if (this.live.get(spec.employeeId)?.key === key) this.live.delete(spec.employeeId);
      abort.abort();
      this.letGo(host);
      void this.stopView(spec.employeeId);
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

  /**
   * Open the office's one connection to a host, and the employee's thread on it when there is one. Everything
   * that happens on the thread comes to it: the office's turns, and the ones typed in Codex's terminal app.
   */
  private async connect(host: Host, target: string, spec: SessionSpec, roots: string[]): Promise<void> {
    const ws = new WebSocket(`ws+unix://${target}:/`);
    try { await new Promise<void>((ok, no) => { ws.once("open", () => ok()); ws.once("error", no); }); }
    catch (e) { throw new Error(`could not reach Codex's app-server: ${String((e as Error)?.message ?? e)}`); }
    ws.on("error", () => { /* the close says so */ });
    const rpc = new CodexRpc(socketLine(ws));
    host.rpc = rpc;
    host.rpcClosed = new Promise<void>((r) => { if (ws.readyState === ws.CLOSED) r(); else ws.once("close", () => r()); });
    // The connection lost while the host runs: nothing the office does reaches it any more, so it is stopped (and
    // started again when the employee is next needed).
    void host.rpcClosed.then(async () => {
      // A host that ended by itself closes the connection too: that is reported as its end.
      const ended = await Promise.race([host.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 1_000).unref())]);
      if (ended || host.stopping || this.hosts.get(host.employeeId) !== host) return;
      this.onLoose?.(host.employeeId, { type: "problem", text: "the office lost its connection to Codex's app-server; it is started again when needed" });
      void this.stopHost(host.employeeId);
    });
    // Questions go to whoever's turn it is: the office turn running now, or the employee's standing rules.
    answerQuestions(rpc, () => this.live.get(host.employeeId)?.req ?? null);
    rpc.onNotify = (method, p) => this.route(host, method, p);
    await rpc.request("initialize", { clientInfo: { name: "the-office", version: "1" }, capabilities: { experimentalApi: true } }, 60_000);
    rpc.notify("initialized");
    if (roots.length) await rpc.request("skills/extraRoots/set", { extraRoots: roots }, 60_000);
    if (spec.resume) {
      // A thread with no turn yet has nothing to resume: the office's first turn starts it.
      try { this.opened(host, await rpc.request("thread/resume", { threadId: spec.resume, ...threadOpts(spec) }, 120_000)); host.shown = Boolean(host.thread); }
      catch { /* opened by the next office turn */ }
    }
  }

  private opened(host: Host, r: any): void {
    host.thread = String(r?.thread?.id ?? "") || null;
    host.model = String(r?.model ?? codexModel(host.req.model) ?? "codex");
  }

  /**
   * Where a host's notification goes: to the office turn running now when it is that turn's, else to a turn the
   * office did not start. A turn the office has asked for but whose id it does not know yet holds what comes meanwhile.
   */
  private route(host: Host, method: string, p: any): void {
    if (p?.threadId && host.thread && p.threadId !== host.thread) return;
    const id = turnOf(method, p);
    const off = host.office;
    if (id === undefined) { off?.follow.notify(method, p); return; } // about no turn (the plan's limits)
    if (off && (off.all || off.turnId === id)) { off.follow.notify(method, p); return; }
    const other = host.others.get(id);
    if (other) { host.heard.set(id, { at: Date.now(), method }); other.notify(method, p); return; }
    if (off && off.turnId === null) { off.held.push([method, p]); return; }
    // Only a turn's start opens a typed turn. An event naming a turn that already ended (a late token count) would
    // otherwise open one that never ends, and the office's next turn would wait for it (seen live 16 Dec, 15 minutes).
    if (method !== "turn/started") return;
    const typed = this.looseTurn(host, id);
    host.others.set(id, typed);
    host.heard.set(id, { at: Date.now(), method });
    typed.notify(method, p);
  }

  /**
   * A turn on a host the office did not start: what is in it goes to the record as the owner's typing. A cut office
   * turn is followed only to know when it is over: the office already recorded it as ended.
   */
  private looseTurn(host: Host, turnId: string, cut = false): Follow {
    const id = host.employeeId;
    const out = blankOutcome(host.thread);
    const tell = (e: LooseEvent) => { if (!cut && this.hosts.get(id) === host) this.onLoose?.(id, e); };
    return followTurn(out, (e) => { if (e.type !== "usage" && e.type !== "limit") tell(e); }, () => {
      if (out.contextTokens != null) tell({ type: "idle", contextTokens: out.contextTokens });
      tell({ type: "idle" });
      host.others.delete(turnId);
      host.heard.delete(turnId);
      for (const w of host.quiet.splice(0)) w();
    }, (text) => tell({ type: "typed", text }));
  }

  /**
   * Turns the office did not start that Codex has said nothing about for typedQuietMs: the office stops waiting for
   * them, so a turn whose end never came cannot hold the employee's mail for ever. The drop is logged with the last
   * event heard, to find out why the end did not come. A typed turn still running keeps sending events.
   */
  private dropSilent(host: Host): void {
    const now = Date.now();
    for (const id of [...host.others.keys()]) {
      const h = host.heard.get(id);
      if (h && now - h.at < this.typedQuietMs) continue;
      if (!h) { host.heard.set(id, { at: now, method: "(none)" }); continue; }
      host.others.delete(id);
      host.heard.delete(id);
      this.onLoose?.(host.employeeId, { type: "problem", text: `the office stopped waiting for turn ${id}, which Codex had said nothing about for ${Math.round(this.typedQuietMs / 1000)} s (last event: ${h.method})` });
      this.onLoose?.(host.employeeId, { type: "idle" });
    }
    if (!host.others.size) for (const w of host.quiet.splice(0)) w();
  }

  /**
   * An office turn on a host was cut. It was asked to stop (turn/interrupt); whatever it still does is not the
   * office's turn any more. If it has not stopped in a few seconds, the host is stopped, which always ends it.
   */
  private cutOnHost(host: Host, turnId: string): void {
    if (host.office?.turnId === turnId) host.office = null;
    if (host.others.has(turnId)) return;
    host.others.set(turnId, this.looseTurn(host, turnId, true));
    host.heard.set(turnId, { at: Date.now(), method: "(cut)" });
    setTimeout(() => {
      if (!host.others.has(turnId) || host.stopping) return;
      this.onLoose?.(host.employeeId, { type: "problem", text: "a cut turn did not stop when Codex was asked to; its app-server was stopped" });
      void this.stopHost(host.employeeId);
    }, CUT_GRACE_MS).unref();
  }

  // ---- the view: Codex's terminal app, showing the host in the Terminal tab ----

  /** Open the host's view if it has none fitting it; a failure is reported, not thrown. */
  private showHost(host: Host): void {
    this.openView(host).catch((e) => this.onLoose?.(host.employeeId, { type: "problem", text: `Codex's terminal app did not start: ${String((e as Error)?.message ?? e).slice(0, 300)}` }));
  }

  /**
   * Codex's terminal app, run in a pseudo-terminal as a viewer of the employee's host (`--remote`) on its thread.
   * It runs no tools itself: what the owner types there becomes a turn on the host, under the office's hook and
   * sandbox. It is given the office's sandbox settings too, as the settings of the turns typed there.
   */
  private async openView(host: Host): Promise<void> {
    const id = host.employeeId;
    const fits = () => !this.closed && !host.stopping && host.up && host.shown && host.thread && this.hosts.get(id) === host;
    if (!fits()) return;
    const cur = this.views.get(id);
    if (cur && !cur.exited && cur.host === host && cur.thread === host.thread) return;
    const q = this.quickExits.get(id);
    if (q && q.until > Date.now()) return;
    const bin = this.bin();
    if (!bin) return;
    if (!this.spawnPty) {
      const pty = await import("@lydell/node-pty");
      this.spawnPty = (file, args, o) => pty.spawn(file, args, o as never) as unknown as Pty;
    }
    if (cur && !cur.exited) await this.stopView(id);
    if (!fits() || (this.views.get(id) && !this.views.get(id)!.exited)) return;
    const checked = checkSocket(host.link);
    if ("problem" in checked) throw new Error(checked.problem);
    const spec = host.req;
    // Codex's folder, so it reads the office's settings (no update offer); no key: it never speaks to the bridge.
    const env = this.codexEnv(sessionEnv(id, spec.configDir), codexHomeOf(spec.configDir), "");
    Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor" });
    const args = [
      "--remote", `unix://${checked.target}`, "-C", spec.cwd,
      // Inline, not full screen: the lines stay in the terminal's scrollback, so the Terminal tab scrolls with the
      // wheel or a finger as a Claude terminal does. Full screen, Codex keeps no lines above and the tab cannot scroll.
      "--no-alt-screen",
      // No sandbox or approval flags: Codex 0.177 refuses writable_roots with --remote ("Configure additional workspace
      // roots on the server") and -s/-a when resuming a remote thread. The app-server and the thread hold them.
      "resume", host.thread!,
    ];
    const old = this.views.get(id);
    const cols = old?.cols ?? 120;
    const rows = old?.rows ?? 36;
    const pty = this.spawnPty(bin, args, { name: "xterm-256color", cols, rows, cwd: spec.cwd, env });
    const v: View = {
      host, thread: host.thread!, spawnedAt: Date.now(), pty, exited: false, screen: newScreen(cols, rows), lastOut: "",
      viewers: old?.viewers ?? new Set(), owner: old?.owner ?? null, cols, rows,
    };
    if (old) old.screen.dispose();
    this.views.set(id, v);
    pty.onData((d) => this.printView(v, d));
    pty.onExit((e) => {
      v.exited = true;
      const quick = Date.now() - v.spawnedAt < 15_000;
      const qq = this.quickExits.get(id) ?? { n: 0, until: 0 };
      // A view that keeps ending at once is not started again in a tight circle.
      this.quickExits.set(id, quick ? { n: qq.n + 1, until: Date.now() + Math.min(120_000, 5_000 * 2 ** qq.n) } : { n: 0, until: 0 });
      // An app that ends at once ends with its reason on screen; the Terminal tab cannot show an ended app, so it is logged.
      if (quick && !host.stopping) {
        const plain = v.lastOut.replace(/\x1b\[[0-9;?<>$]*[a-zA-Z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[>=<][0-9;]*[a-zA-Z]?/g, " ").replace(/\s+/g, " ").trim();
        // Its own "Error: ..." line if it printed one, else the tail; short enough for the log's 300 characters.
        const at = plain.lastIndexOf("Error:");
        const said = (at >= 0 ? plain.slice(at) : plain.slice(-200)).slice(0, 200);
        this.onLoose?.(id, { type: "problem", text: `Codex's terminal app ended at once (exit code ${e.exitCode})${said ? `: ${said}` : ""}` });
      }
      this.printView(v, `\r\n\x1b[2m[The Office] Codex's terminal app ended (exit code ${e.exitCode}). It is started again while the employee runs as a terminal.\x1b[0m\r\n`);
    });
  }

  private printView(v: View, d: string): void {
    v.lastOut = (v.lastOut + d).slice(-LAST_OUT_CHARS);
    if (this.views.get(v.host.employeeId) === v) v.screen.write(d);
    for (const w of v.viewers) w.data(d);
  }

  /** End an employee's view and wait for it to be gone (a few seconds at most). */
  private async stopView(employeeId: string): Promise<void> {
    const v = this.views.get(employeeId);
    if (!v || v.exited) return;
    const gone = (ms: number) => new Promise<void>((r) => {
      const end = Date.now() + ms;
      const t = setInterval(() => { if (v.exited || Date.now() > end) { clearInterval(t); r(); } }, 20);
    });
    try { v.pty.kill("SIGTERM"); } catch { /* gone */ }
    await gone(3_000);
    if (!v.exited) { try { process.kill(v.pty.pid, "SIGKILL"); } catch { /* gone */ } await gone(2_000); }
  }

  /** Watch an employee's Codex terminal. Null when it has none running. */
  attach(employeeId: string, viewer: Viewer): ReturnType<TerminalViews["attach"]> {
    const v = this.views.get(employeeId);
    if (!v) return null;
    return attachViewer(v, () => this.views.get(employeeId) ?? v, viewer);
  }

  input(employeeId: string, data: string): void {
    const v = this.views.get(employeeId);
    if (v && !v.exited) v.pty.write(data);
  }

  has(employeeId: string): boolean {
    const v = this.views.get(employeeId);
    return Boolean(v && !v.exited);
  }

  /** The thread an employee's host has open, as the engine asks of a terminal. */
  holds(employeeId: string): string | null {
    const h = this.hosts.get(employeeId);
    return h && !h.stopping ? h.thread : null;
  }

  /** A host is gone: its connection closes, and nothing waits on its turns any more. */
  private letGo(h: Host): void {
    h.rpc?.close();
    h.others.clear();
    h.heard.clear();
    for (const w of h.quiet.splice(0)) w();
  }

  /** Stop an employee's host and wait until its process is gone; its socket, link and process id file go with it. */
  private stopHost(employeeId: string): Promise<void> {
    const h = this.hosts.get(employeeId);
    if (!h) return Promise.resolve();
    h.stopping ??= (async () => {
      h.abort.abort();
      await this.stopView(employeeId);
      const pid = h.child.pid;
      const gone = (ms: number) => Promise.race([h.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);
      const sig = (s: NodeJS.Signals) => { try { if (pid) process.kill(-pid, s); } catch { /* gone */ } };
      sig("SIGTERM");
      if (!(await gone(10_000))) { sig("SIGKILL"); await gone(5_000); }
      if (this.hosts.get(employeeId) === h) this.hosts.delete(employeeId);
      if (this.live.get(employeeId)?.key === h.key) this.live.delete(employeeId);
      this.letGo(h);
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
    const out = blankOutcome(req.resume);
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
    if (req.runtime === "terminal") return this.turnOnHost(req, emit, out);
    await this.stopHost(req.employeeId);

    // The owner's own skills are in the data folder, beside claude-home.
    const skills = codexSkills(req.skillsOff, home, path.join(path.dirname(req.configDir), "skills"));
    const key = crypto.randomBytes(24).toString("hex");
    const child = spawn(bin, ["app-server", "-c", skills.off, "-c", untrustedFolder(req.cwd)], { cwd: req.cwd, env: this.codexEnv(env, home, key), stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stderrTail = "";
    child.stderr!.on("data", (d) => { stderrTail = (stderrTail + String(d)).slice(-2000); });
    if (child.pid) emit({ type: "spawned", pid: child.pid });
    const rpc = new CodexRpc(child);
    const kill = (sig: NodeJS.Signals = "SIGTERM") => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ } };
    // Codex holds the thread until its process is gone: the next turn's resume is refused ("already has an active
    // writer") while it lives. So a turn ends only when its Codex has exited.
    const exited = new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once("exit", () => r()); });
    const gone = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);
    this.live.set(req.employeeId, { key, req });

    let threadId: string | null = null;
    let turnId: string | null = null;
    let finished!: () => void;
    const done = new Promise<void>((r) => { finished = r; });
    void exited.then(() => finished());
    const follow = followTurn(out, emit, () => finished());

    const onAbort = () => {
      if (threadId && turnId) rpc.request("turn/interrupt", { threadId, turnId }, 5_000).catch(() => {});
      setTimeout(() => kill(), 5_000).unref();
      out.error ??= "the turn was cut";
      finished();
    };
    if (req.signal.aborted) onAbort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    answerQuestions(rpc, () => req);
    rpc.onNotify = (method, p) => {
      if (p?.threadId && threadId && p.threadId !== threadId) return;
      const id = turnOf(method, p);
      if (method === "turn/completed" && turnId && id && id !== turnId) return;
      follow.notify(method, p);
    };

    try {
      await rpc.request("initialize", { clientInfo: { name: "the-office", version: "1" }, capabilities: { experimentalApi: true } }, 60_000);
      rpc.notify("initialized");
      if (skills.roots.length) await rpc.request("skills/extraRoots/set", { extraRoots: skills.roots }, 60_000);
      const opts = threadOpts(req);
      const r = req.resume
        ? await rpc.request("thread/resume", { threadId: req.resume, ...opts }, 120_000)
        : await rpc.request("thread/start", opts, 120_000);
      threadId = String(r?.thread?.id ?? "");
      if (!threadId) throw new Error("codex started no thread");
      out.sessionId = threadId;
      emit({ type: "session", sessionId: threadId, model: String(r?.model ?? codexModel(req.model) ?? "codex"), login: "codex" });
      if (req.prompt.startsWith("/compact")) {
        await this.compact(rpc, threadId, out, () => finished(), done, (wrap) => { const was = rpc.onNotify; rpc.onNotify = (m, p) => { was(m, p); wrap(m, p); }; });
      } else {
        const t = await rpc.request("turn/start", { threadId, input: [{ type: "text", text: req.prompt }], sandboxPolicy: sandboxOf(req) }, 120_000);
        turnId = t?.turn?.id ?? null;
        await done;
      }
      out.result = follow.result();
      if (!out.ok && !out.error) out.error = `codex ended without a result${stderrTail ? `\n${stderrTail.slice(-600)}` : ""}`;
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 600);
      out.ok = false;
      out.error = stderrTail ? `${msg}\n${stderrTail.slice(-600)}` : msg;
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      kill();
      if (!(await gone(10_000))) { kill("SIGKILL"); await gone(5_000); }
      if (this.live.get(req.employeeId)?.key === key) this.live.delete(req.employeeId);
    }
    return out;
  }

  /**
   * The office's compaction: Codex's own, on the thread. Its end is the compaction item, or the turn it runs in.
   * `listen` adds a listener for the connection's notifications.
   */
  private async compact(rpc: CodexRpc, threadId: string, out: TurnOutcome, finished: () => void, done: Promise<void>, listen: (f: (m: string, p: any) => void) => void): Promise<void> {
    listen((m, p) => { if (m === "item/completed" && p?.item?.type === "contextCompaction") { out.ok = true; out.error = null; finished(); } });
    await rpc.request("thread/compact/start", { threadId }, 60_000);
    const timer = setTimeout(() => { out.error ??= "the compaction did not end in time"; finished(); }, 10 * 60_000);
    await done;
    clearTimeout(timer);
  }

  /**
   * An office turn on the employee's own app-server, over the office's one connection to it. A turn someone typed
   * in the terminal app is let finish first. A cut turn is asked to stop; one that does not is ended by stopping
   * the host (cutOnHost).
   */
  private async turnOnHost(req: TurnRequest, emit: (e: RuntimeEvent) => void, out: TurnOutcome): Promise<TurnOutcome> {
    let host: Host;
    try { host = await this.startHost(req); }
    catch (e) { out.error = String((e as Error)?.message ?? e).slice(0, 600); return out; }
    host.turn = true;
    const ends = new AbortController();
    this.live.set(req.employeeId, { key: host.key, req, ends });
    try {
      if (host.child.pid) emit({ type: "spawned", pid: host.child.pid });
      // What the owner typed in the terminal app may still be running: wait for it to end.
      while (host.others.size && !host.stopping && !req.signal.aborted) {
        await Promise.race([new Promise<void>((r) => host.quiet.push(r)), new Promise((r) => setTimeout(r, Math.min(2_000, this.typedQuietMs)).unref())]);
        this.dropSilent(host);
      }
      if (req.signal.aborted) return { ...out, error: "interrupted" };
      if (host.stopping || !host.rpc) return { ...out, error: "Codex's app-server stopped" };
      const rpc = host.rpc;

      let finished!: () => void;
      const done = new Promise<void>((r) => { finished = r; });
      void Promise.race([host.rpcClosed, host.exited]).then(() => { out.error ??= "Codex's app-server stopped during the turn"; finished(); });
      const follow = followTurn(out, emit, () => finished());
      const office: NonNullable<Host["office"]> = { turnId: null, all: false, follow, held: [] };
      let turnId: string | null = null;
      const onAbort = () => {
        out.error ??= "the turn was cut";
        if (turnId) {
          if (host.thread) rpc.request("turn/interrupt", { threadId: host.thread, turnId }, 5_000).catch(() => {});
          this.cutOnHost(host, turnId);
        }
        finished();
      };
      if (req.signal.aborted) onAbort();
      req.signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (!host.thread || host.thread !== req.resume) {
          const opts = threadOpts(req);
          this.opened(host, req.resume
            ? await rpc.request("thread/resume", { threadId: req.resume, ...opts }, 120_000)
            : await rpc.request("thread/start", opts, 120_000));
          if (!host.thread) throw new Error("codex started no thread");
        }
        const threadId = host.thread;
        out.sessionId = threadId;
        emit({ type: "session", sessionId: threadId, model: host.model, login: "codex" });
        if (req.prompt.startsWith("/compact")) {
          office.all = true;
          host.office = office;
          await this.compact(rpc, threadId, out, () => finished(), done, (wrap) => { const f = follow.notify; follow.notify = (m, p) => { f(m, p); wrap(m, p); }; });
        } else if (!req.signal.aborted) {
          host.office = office;
          const t = await rpc.request("turn/start", { threadId, input: [{ type: "text", text: req.prompt }], sandboxPolicy: sandboxOf(req) }, 120_000);
          turnId = t?.turn?.id ?? null;
          if (host.office === office) {
            office.turnId = turnId;
            // What came before its id was known: this turn's, or a turn typed meanwhile.
            for (const [m, p] of office.held.splice(0)) this.route(host, m, p);
          }
          if (req.signal.aborted && turnId) onAbort();
          await done;
        }
        out.result = follow.result();
        if (!out.ok && !out.error) out.error = "codex ended without a result";
      } catch (e) {
        out.ok = false;
        out.error = String((e as Error)?.message ?? e).slice(0, 600);
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        if (host.office === office) host.office = null;
      }
      return out;
    } finally {
      // A question from this turn that is still open (its hook left running) closes with it, as for a Claude terminal.
      ends.abort();
      host.turn = false;
      if (host.thread && out.sessionId === host.thread && !host.stopping) { host.shown = true; this.showHost(host); }
      // Between the office's turns the host's hooks are judged by the employee's standing rules.
      if (this.hosts.get(req.employeeId) === host) this.live.set(req.employeeId, { key: host.key, req: host.req });
      else if (this.live.get(req.employeeId)?.key === host.key) this.live.delete(req.employeeId);
    }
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
      if (q.url === "/hook") {
        // The hook gone before the office answered (Codex ended the call): nobody waits for this answer any more.
        const gone = new AbortController();
        s.on("close", () => { if (!s.writableEnded) gone.abort(); });
        const signal = AbortSignal.any([req.signal, gone.signal, ...(live.ends ? [live.ends.signal] : [])]);
        return reply(200, { output: await this.onHook(req, body, signal) });
      }
      if (q.url === "/tools") return reply(200, { tools: toolList(req.tools) });
      if (q.url === "/tool") return reply(200, await runTool(req.tools, body.name, body.args ?? {}));
      reply(404, { error: "no such route" });
    } catch (e) {
      reply(400, { error: String((e as Error)?.message ?? e) });
    }
  }

  /** The office's file boundary, before every tool call. Codex hooks can allow or deny, not ask: a question goes to the owner here, and the hook waits. */
  private async onHook(req: TurnRequest, ev: Record<string, any>, signal: AbortSignal = req.signal): Promise<unknown> {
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
        const d = await req.askPermission(tool, input, signal);
        return d.allow ? {} : deny(d.message);
      }
      return {};
    }
    if (v.decision === "deny") return deny(v.reason);
    const d = await req.askPermission(tool, input, signal);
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
