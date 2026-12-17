// OpenCode employees' turns (step 3 of docs/opencode-plan.md): each turn on the employee's own `opencode serve`,
// started for the turn and stopped after it. The session is created, or carried on by its id (OpenCode keeps it
// in the employee's database); the prompt goes in with an id the office chose and the model; the server's event
// stream becomes the office's record, tokens and cost. Shapes are the real 1.19.6's (docs/opencode-trial.md and
// the recordings in test/fixtures/opencode/).
// The boundary (step 4): the office's guard (opencode-guard.mjs), loaded by every server, sends each tool call to
// this runtime's bridge before it runs; the office judges it as the employee whose server it is, with the same
// boundary as for Claude and Codex, and the call runs only on its yes. No turn goes to a server whose guard has not
// said hello.
// The levels (step 5): the employee's level is given to OpenCode as its own rules (opencodePermission). What they
// leave to "ask" comes as permission.asked, and the office answers it as it answers a Claude employee's question
// (askPermission: the boundary, the everyday commands, what the owner allowed for good, then the owner), with a
// message on every no so the turn goes on. A call the owner already allowed in the guard is not asked again.
// Tools, skills, standing text (step 6): the employee's settings file, written at each server start, lists the
// office's tool server (the bridge client, which reaches this runtime's /tools and /tool), the owner's outside tool
// servers, the office's skills less the ones switched off, and the standing text with the project's AGENTS.md.
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { patchFiles } from "./codex.ts";
import { authHeader, bodyText, ocRequest, OpenCodeServers, type OpenCodeServer } from "./opencode-server.ts";
import { mcpSafe, opencodeHomeOf, opencodeModel, opencodePermission } from "./opencode-home.ts";
import { ANSWERED_IN_TERMINAL, runTool, toolList, type LooseEvent, type Runtime, type RuntimeEvent, type TurnOutcome, type TurnRequest } from "./types.ts";

/** How long a cut turn may go on after OpenCode was asked to stop it, before its server is stopped. */
const CUT_GRACE_MS = 5_000;
/** How long a turn waits, once its session is asked for, for the guard of its server to say hello. */
const HELLO_MS = 10_000;

/** A turn whose server's guard never said hello is not sent. */
export const NO_GUARD =
  "The office's guard did not load in OpenCode, so no turn was sent (opencode-home/config/opencode/plugins/office-guard.js).";

/**
 * Said with a no that came without words. OpenCode ends the turn on a reject without a message, so the office's
 * reject always has one.
 */
export const NOT_ALLOWED = "The office did not allow this. Find another way, or ask your manager.";

/** What the owner runs to log OpenCode in for the office. */
export const loginHelp = (home: string) => `OpenCode has no login for the office. Run: XDG_DATA_HOME=${home}/data opencode auth login`;

// OpenCode's ids: a prefix, 12 hex digits of (milliseconds × 4096 + a counter), 14 random base-62 characters.
// Checked against the recordings (msg_283048770001… was made at 1797494441840 ms).
let lastMs = 0;
let counter = 0;
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export function opencodeId(prefix: string, now = Date.now()): string {
  if (now !== lastMs) { lastMs = now; counter = 0; }
  counter++;
  const v = (BigInt(now) * 4096n + BigInt(counter)) & 0xffffffffffffn;
  const rand = [...crypto.randomBytes(14)].map((b) => B62[b % 62]).join("");
  return `${prefix}_${v.toString(16).padStart(12, "0")}${rand}`;
}

/** OpenCode's tool names as the office's record knows them (Claude's); the office's own tools as Claude names them. */
const TOOL_NAMES: Record<string, string> = {
  bash: "Bash", read: "Read", edit: "Edit", write: "Write", glob: "Glob", grep: "Grep", list: "LS",
  webfetch: "WebFetch", websearch: "WebSearch", todowrite: "TodoWrite", todoread: "TodoRead", task: "Task", skill: "Skill",
};
export const toolName = (tool: string): string => TOOL_NAMES[tool] ?? (tool.startsWith("office_") ? `mcp__office__${tool.slice(7)}` : tool);

/**
 * One OpenCode tool call as the office's boundary judges it (boundary.ts knows Claude's tool names and input
 * shapes). A patch is judged as a write to each file it names, from the working copy; a shell command given a folder
 * to run in, as run after `cd` there. An MCP tool `<server>_<tool>` is named `mcp__<server>__<tool>`, as for Claude.
 */
export function officeCalls(tool: string, args: Record<string, unknown>, cwd: string, servers: string[] = []): OfficeCall[] {
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  switch (tool) {
    case "bash": {
      const dir = str(args.workdir) ? path.resolve(cwd, str(args.workdir)) : "";
      const command = dir && dir !== path.resolve(cwd) ? `cd '${dir.replace(/'/g, `'\\''`)}' && ${str(args.command)}` : str(args.command);
      return [{ tool: "Bash", input: { command, ...(str(args.description) ? { description: str(args.description) } : {}) } }];
    }
    case "read":
      return [{ tool: "Read", input: { file_path: str(args.filePath) } }];
    case "edit":
      return [{ tool: "Edit", input: { file_path: str(args.filePath), old_string: str(args.oldString), new_string: str(args.newString) } }];
    case "write":
      return [{ tool: "Write", input: { file_path: str(args.filePath), content: str(args.content) } }];
    case "apply_patch": {
      const patch = str(args.patchText);
      return [{ tool: "apply_patch", input: args }, ...patchFiles(patch).map((f) => ({ tool: "Write", input: { file_path: path.resolve(cwd, f), content: patch } }))];
    }
    case "glob":
      return [{ tool: "Glob", input: { pattern: str(args.pattern), ...(str(args.path) ? { path: str(args.path) } : {}) } }];
    case "grep":
      return [{ tool: "Grep", input: { pattern: str(args.pattern), ...(str(args.path) ? { path: str(args.path) } : {}), ...(str(args.include) ? { glob: str(args.include) } : {}) } }];
    default: {
      if (tool.startsWith("office_")) return [{ tool: toolName(tool), input: args }];
      // The longest server name first: "files" and "files_extra" both start "files_".
      for (const s of [...servers].sort((a, b) => b.length - a.length)) {
        const safe = mcpSafe(s);
        if (tool.startsWith(`${safe}_`)) return [{ tool: `mcp__${s}__${tool.slice(safe.length + 1)}`, input: args }];
      }
      return [{ tool: toolName(tool), input: args }];
    }
  }
}

/** What the office answers the guard for one tool call. */
export type GuardAnswer = { allow: true } | { allow: false; message: string };

/** One OpenCode call as the office judges it. */
export type OfficeCall = { tool: string; input: Record<string, unknown> };

/** A turn the bridge is open to: its guard proves itself with the key its server was started with. */
interface Live {
  key: string;
  req: TurnRequest;
  /** Settled when this server start's guard said hello. */
  hello: Promise<void>;
  said(): void;
  /** Each call the guard sent, by call id: how the office judged it, and whether the owner already said yes to it. */
  calls: Map<string, { calls: OfficeCall[]; ownerYes: boolean }>;
}

/** The office's tools that only read: OpenCode asks about them only for a place outside the working copy. */
const READS = new Set(["Read", "Glob", "Grep"]);

/** An OpenCode permission question as a call the office judges, when the guard never sent that call. */
function callOfAsk(ask: Record<string, any>, cwd: string): OfficeCall {
  const m = (ask.metadata ?? {}) as Record<string, unknown>;
  const first = String((ask.patterns ?? [])[0] ?? "");
  switch (ask.permission) {
    case "bash": return { tool: "Bash", input: { command: typeof m.command === "string" ? m.command : (ask.patterns ?? []).join(" && ") } };
    case "edit": return { tool: "Edit", input: { file_path: path.resolve(cwd, typeof m.filepath === "string" ? m.filepath : first) } };
    case "external_directory": return { tool: "Read", input: { file_path: typeof m.filepath === "string" ? m.filepath : first.replace(/\/\*$/, "") } };
    case "read": return { tool: "Read", input: { file_path: typeof m.filepath === "string" ? m.filepath : first } };
    default: return { tool: toolName(String(ask.permission ?? "")), input: { ...m, patterns: ask.patterns ?? [] } };
  }
}

const blankOutcome = (sessionId: string | null): TurnOutcome => ({
  ok: false, sessionId, result: "", error: null, costUsd: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null,
});

/** What the follower asks of the server while it follows: replies to OpenCode's questions. */
export interface Replies {
  /** A permission question (the whole permission.asked body): the office answers it. */
  permission(ask: Record<string, any>): void;
  /** OpenCode says a permission question was answered (by the office, or by another client first). */
  replied(id: string): void;
  question(id: string): void;
}

/**
 * Follows one turn of `sessionId` on the server's event stream into the office's events and the outcome: the
 * model's words, its tool calls and their results, tokens and cost (a subagent's too), compaction, errors.
 * `ended` is called once the session is idle after the office's own message went in.
 */
export function followTurn(out: TurnOutcome, emit: (e: RuntimeEvent) => void, sessionId: string, messageId: string, replies: Replies, ended: () => void) {
  const mine = new Set([sessionId]); // the turn's session and its subagents'
  const assistants = new Set<string>(); // the turn's own assistant messages
  const texts = new Map<string, Map<string, string>>(); // assistant message -> its text parts, in order
  let lastAssistant: string | null = null;
  const said = new Set<string>(); // text parts already in the record
  const calls = new Map<string, boolean>(); // call id -> has its result
  const steps = new Set<string>(); // step-finish parts already counted
  // The turn has begun once OpenCode shows the office's own message (or reports an error after it was sent): a
  // session.idle before that is not this turn's end.
  let sentYet = false;
  let started = false;
  let over = false;
  return {
    result(): string {
      if (lastAssistant) {
        const own = [...(texts.get(lastAssistant)?.values() ?? [])].filter(Boolean).join("\n\n");
        if (own) return own;
      }
      const all = [...texts.values()].flatMap((m) => [...m.values()]).filter(Boolean);
      return all.at(-1) ?? "";
    },
    /** The office's prompt is on its way. The turn starts when OpenCode shows it. */
    sent(): void { sentYet = true; },
    event(e: { type?: string; properties?: any }): void {
      if (over) return;
      const p = e.properties ?? {};
      switch (e.type) {
        case "session.created":
        case "session.updated": {
          const info = p.info ?? {};
          if (info.parentID && mine.has(info.parentID) && info.id) mine.add(info.id);
          break;
        }
        case "message.updated": {
          const info = p.info ?? {};
          if (info.sessionID !== sessionId) break;
          if (info.role === "user" && info.id === messageId) started = true;
          if (info.role === "assistant" && info.id) { assistants.add(info.id); lastAssistant = info.id; }
          break;
        }
        case "message.part.updated": {
          const part = p.part ?? {};
          if (!mine.has(part.sessionID)) break;
          if (part.type === "step-finish" && part.id && !steps.has(part.id)) {
            steps.add(part.id);
            const t = part.tokens ?? {};
            const output = (t.output ?? 0) + (t.reasoning ?? 0);
            out.usage.input += t.input ?? 0;
            out.usage.output += output;
            out.usage.cacheRead += t.cache?.read ?? 0;
            out.usage.cacheWrite += t.cache?.write ?? 0;
            out.costUsd += typeof part.cost === "number" ? part.cost : 0;
            if (part.sessionID === sessionId) out.contextTokens = t.total ?? (t.input ?? 0) + output + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
            if (output) emit({ type: "usage", outputTokens: output });
            break;
          }
          // The record shows the turn's own session; a subagent's work shows as its task call and result.
          if (part.sessionID !== sessionId || !assistants.has(part.messageID)) break;
          if (part.type === "text" && part.id && !part.synthetic) {
            let m = texts.get(part.messageID);
            if (!m) { m = new Map(); texts.set(part.messageID, m); }
            m.set(part.id, String(part.text ?? ""));
            if (part.time?.end && part.text && !said.has(part.id)) { said.add(part.id); emit({ type: "text", text: String(part.text) }); }
          } else if (part.type === "tool" && part.callID) {
            const st = part.state ?? {};
            const known = calls.has(part.callID);
            if (!known && st.status !== "pending") {
              calls.set(part.callID, false);
              emit({ type: "tool_use", id: part.callID, name: toolName(String(part.tool ?? "")), input: st.input ?? {} });
            }
            if ((st.status === "completed" || st.status === "error") && calls.get(part.callID) === false) {
              calls.set(part.callID, true);
              const failed = st.status === "error";
              emit({ type: "tool_result", id: part.callID, content: String((failed ? st.error : st.output) ?? ""), isError: failed });
            }
          }
          break;
        }
        case "session.compacted":
          if (p.sessionID === sessionId) emit({ type: "compacted", preTokens: out.contextTokens ?? 0, postTokens: null });
          break;
        case "session.error": {
          if (p.sessionID && p.sessionID !== sessionId) break; // a subagent's error reaches the turn as its task's result
          if (sentYet) started = true;
          const err = p.error ?? {};
          const name = String(err.name ?? "error");
          const msg = String(err.data?.message ?? "").slice(0, 600);
          if (name === "MessageAbortedError") out.error ??= "the turn was cut";
          else out.error = `opencode: ${name}${msg ? `: ${msg}` : ""}`;
          break;
        }
        case "permission.asked":
          if (mine.has(p.sessionID) && p.id) replies.permission(p);
          break;
        case "permission.replied":
          if (mine.has(p.sessionID) && p.requestID) replies.replied(String(p.requestID));
          break;
        case "question.asked":
          if (mine.has(p.sessionID) && p.id) replies.question(String(p.id));
          break;
        case "session.idle":
          if (p.sessionID === sessionId && started) { over = true; ended(); }
          break;
        default:
          break;
      }
    },
  };
}

/** A small client for one server: JSON in, JSON out, the password on every call, a connection of its own each (ocRequest). */
function client(server: OpenCodeServer) {
  const headers = { authorization: authHeader(server.password), "content-type": "application/json" };
  return async (method: string, route: string, body?: unknown, ms = 30_000): Promise<{ status: number; json: any }> => {
    const signal = AbortSignal.timeout(ms);
    const res = await ocRequest(`${server.url}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    const text = await bodyText(res);
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.statusCode ?? 0, json };
  };
}

/**
 * The server's event stream, one parsed event at a time to `on`. `connected` settles on the server's first event
 * (so nothing the prompt causes is missed); `closed` when the stream ends for any reason other than `stop`.
 */
function openEvents(server: OpenCodeServer, on: (e: any) => void): { connected: Promise<void>; closed: Promise<string>; stop(): void } {
  const ctl = new AbortController();
  let hello: () => void = () => {};
  const connected = new Promise<void>((r) => { hello = r; });
  const closed = (async (): Promise<string> => {
    try {
      const res = await ocRequest(`${server.url}/event`, { headers: { authorization: authHeader(server.password), accept: "text/event-stream" }, signal: ctl.signal });
      if (res.statusCode !== 200) { res.resume(); return `OpenCode's event stream answered ${res.statusCode}`; }
      res.setEncoding("utf8");
      let buf = "";
      for await (const chunk of res as AsyncIterable<string>) {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
          if (!data) continue;
          let e: any;
          try { e = JSON.parse(data); } catch { continue; }
          hello();
          on(e);
        }
      }
      return "OpenCode's event stream closed";
    } catch (e) {
      return ctl.signal.aborted ? "" : `OpenCode's event stream failed: ${why(e)}`;
    }
  })();
  return { connected, closed, stop: () => ctl.abort() };
}

/** An error's words, with the code of what caused it when it names one (an error's own words can be bare). */
function why(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const cause = err?.cause ? err.cause.code ?? err.cause.message : "";
  return `${String(err?.message ?? e)}${cause ? ` (${cause})` : ""}`;
}

export interface OpenCodeOptions {
  servers?: OpenCodeServers;
  /** How long a cut turn may go on after OpenCode was asked to stop it. */
  cutGraceMs?: number;
  /** How long a turn waits for its server's guard to say hello. */
  helloMs?: number;
}

export class OpenCodeRuntime implements Runtime {
  onLoose?: ((employeeId: string, e: LooseEvent) => void) | undefined;
  private readonly servers: OpenCodeServers;
  private readonly cutGraceMs: number;
  private readonly helloMs: number;
  /** Servers an earlier run of the office left behind, ended once per opencode-home before the first turn there. */
  private readonly leftovers = new Map<string, Promise<void>>();
  /** The bridge the guards reach the office by: on 127.0.0.1, started with the first turn. */
  private bridge: Promise<{ server: http.Server; url: string }> | null = null;
  /** The turns the bridge is open to, by employee. */
  private readonly live = new Map<string, Live>();

  constructor(o: OpenCodeOptions = {}) {
    this.servers = o.servers ?? new OpenCodeServers();
    this.cutGraceMs = o.cutGraceMs ?? CUT_GRACE_MS;
    this.helloMs = o.helloMs ?? HELLO_MS;
    this.servers.onProblem = (id, text) => this.onLoose?.(id, { type: "problem", text });
  }

  /** The bridge's address, started if it is not running. */
  private ready(): Promise<string> {
    this.bridge ??= new Promise<{ server: http.Server; url: string }>((resolve, reject) => {
      const server = http.createServer((q, s) => void this.onBridge(q, s));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      });
    }).catch((e) => { this.bridge = null; throw e; });
    return this.bridge.then((b) => b.url);
  }

  /** A call from a guard: its hello, or a tool call to judge. Only the key of a live turn's server gets in. */
  private async onBridge(q: http.IncomingMessage, s: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      if (s.headersSent) return;
      s.writeHead(status, { "content-type": "application/json" });
      s.end(JSON.stringify(body));
    };
    try {
      const live = this.live.get(String(q.headers["x-office-employee"] ?? ""));
      const key = Buffer.from(String(q.headers["x-office-key"] ?? ""));
      if (q.method !== "POST" || !live || key.length !== Buffer.byteLength(live.key) || !crypto.timingSafeEqual(key, Buffer.from(live.key))) {
        return reply(403, { error: "not allowed" });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of q) {
        size += (c as Buffer).length;
        if (size > 8 * 1024 * 1024) return reply(413, { error: "too large" });
        chunks.push(c as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (q.url === "/hello") { live.said(); return reply(200, { ok: true }); }
      if (q.url === "/hook") {
        // The guard gone before the office answered (its server stopped): nobody waits for this answer any more.
        const gone = new AbortController();
        s.on("close", () => { if (!s.writableEnded) gone.abort(); });
        return reply(200, await this.onHook(live, body ?? {}, AbortSignal.any([live.req.signal, gone.signal])));
      }
      // The office's tool server inside OpenCode (bridge-client.mjs mcp): the turn's office tools.
      if (q.url === "/tools") return reply(200, { tools: toolList(live.req.tools) });
      if (q.url === "/tool") return reply(200, await runTool(live.req.tools, body?.name, body?.args ?? {}));
      reply(404, { error: "no such route" });
    } catch (e) {
      reply(400, { error: String((e as Error)?.message ?? e) });
    }
  }

  /**
   * The office's answer to one tool call, the same boundary as for Claude and Codex: a refusal is final, a question
   * goes to the owner (a colleague's folder, a write outside the data folder), anything else may run. The call is
   * judged as the turn's employee: the guard sends no session, so a subagent's calls are judged the same way.
   */
  private async onHook(live: Live, body: Record<string, unknown>, signal: AbortSignal): Promise<GuardAnswer> {
    const req = live.req;
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
    const calls = officeCalls(String(body.tool ?? ""), args, req.cwd, Object.keys(req.servers));
    // Kept for OpenCode's own question about the same call, which comes after this (by its call id).
    const seen = { calls, ownerYes: false };
    if (typeof body.callID === "string" && body.callID) live.calls.set(body.callID, seen);
    const each = calls.map((c) => ({ c, v: req.checkTool?.(c.tool, c.input) ?? null }));
    const no = each.find((x) => x.v?.decision === "deny");
    if (no) return { allow: false, message: no.v!.reason };
    for (const { c, v } of each) {
      if (v?.decision !== "ask") continue;
      const d = await req.askPermission(c.tool, c.input, signal);
      if (!d.allow) return { allow: false, message: d.message };
      seen.ownerYes = true;
    }
    return { allow: true };
  }

  /**
   * The office's answer to one of OpenCode's own permission questions: the question the level leaves open, answered
   * as for a Claude employee (askPermission), never twice for one call. A no always carries words: OpenCode ends
   * the turn on a reject without them.
   */
  private async answer(live: Live, ask: Record<string, any>, signal: AbortSignal): Promise<GuardAnswer> {
    const req = live.req;
    const no = (message: string): GuardAnswer => ({ allow: false, message: message || NOT_ALLOWED });
    // The same call over and over: the owner says whether it may go on (a no ends the turn, as OpenCode does).
    if (ask.permission === "doom_loop") {
      const d = await req.askPermission("doom_loop", { tool: ask.metadata?.tool, input: ask.metadata?.input }, signal);
      return d.allow ? { allow: true } : no(d.message);
    }
    const callID = typeof ask.tool?.callID === "string" ? ask.tool.callID : "";
    const seen = callID ? live.calls.get(callID) : undefined;
    // The owner already said yes to this very call, when the guard put it to them.
    if (seen?.ownerYes) return { allow: true };
    const all = seen?.calls ?? [callOfAsk(ask, req.cwd)];
    // A patch is its files: the call itself is no question of its own.
    const calls = all.length > 1 ? all.filter((c) => c.tool !== "apply_patch") : all;
    // At "auto" reading anywhere the boundary lets it is no question (Codex's "auto" reads anywhere too).
    if (ask.permission === "external_directory" && req.permissions === "auto" && calls.every((c) => READS.has(c.tool))) return { allow: true };
    for (const c of calls) {
      const d = await req.askPermission(c.tool, c.input, signal);
      if (!d.allow) return no(d.message);
    }
    return { allow: true };
  }

  private leftoversOnce(home: string): Promise<void> {
    let p = this.leftovers.get(home);
    if (!p) {
      p = this.servers.endLeftovers(home).then(() => {}, () => {});
      this.leftovers.set(home, p);
    }
    return p;
  }

  /**
   * One turn, in the background: the employee's server is started for it and stopped after it. A terminal-set
   * OpenCode employee runs this way too until the Terminal (step 7).
   */
  async runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    const out = blankOutcome(req.resume);
    if (req.prompt.startsWith("/compact")) {
      out.error = "OpenCode compacts its own sessions when they fill; the office's compaction of an OpenCode session comes later";
      return out;
    }
    const home = opencodeHomeOf(req.configDir);
    await this.leftoversOnce(home);
    if (req.signal.aborted) { out.error = "the turn was cut"; return out; }
    let url: string;
    try { url = await this.ready(); } catch (e) {
      out.error = `The office's bridge for OpenCode could not start: ${String((e as Error)?.message ?? e).slice(0, 300)}`;
      return out;
    }
    // A key for this server start only: the guard proves with it that it runs in this employee's server.
    let said: () => void = () => {};
    const live: Live = { key: crypto.randomBytes(24).toString("hex"), req, hello: new Promise<void>((r) => { said = r; }), said: () => said(), calls: new Map() };
    this.live.set(req.employeeId, live);
    const env = {
      OFFICE_BRIDGE_URL: url, OFFICE_BRIDGE_KEY: live.key,
      // The level, as OpenCode's own rules; merged over every other setting. The employee's own folder is not "outside".
      OPENCODE_PERMISSION: JSON.stringify(opencodePermission(req.permissions, req.extraDirs, Object.keys(req.servers), req.skillsOff)),
    };
    try {
      return await this.turn(req, emit, out, home, env, live);
    } finally {
      if (this.live.get(req.employeeId) === live) this.live.delete(req.employeeId);
    }
  }

  private async turn(req: TurnRequest, emit: (e: RuntimeEvent) => void, out: TurnOutcome, home: string, env: Record<string, string>, live: Live): Promise<TurnOutcome> {
    let server: OpenCodeServer;
    try {
      server = await this.servers.start({
        employeeId: req.employeeId, cwd: req.cwd, configDir: req.configDir, model: req.model, env,
        standing: req.standing, servers: req.servers, skillsOff: req.skillsOff,
      });
    } catch (e) {
      out.error = `OpenCode could not be started: ${String((e as Error)?.message ?? e).slice(0, 600)}`;
      return out;
    }
    emit({ type: "spawned", pid: server.pid });
    const api = client(server);

    let finished!: () => void;
    const done = new Promise<void>((r) => { finished = r; });
    let sessionId: string | null = null;
    let sent = false;
    let cut = false;
    let graceTimer: NodeJS.Timeout | null = null;
    const onAbort = () => {
      cut = true;
      out.error = "the turn was cut";
      if (!sent || !sessionId) { finished(); return; }
      void api("POST", `/session/${encodeURIComponent(sessionId)}/abort`, undefined, 5_000).catch(() => {});
      // Not quiet in time: the server is stopped, which ends whatever it was doing.
      graceTimer = setTimeout(finished, this.cutGraceMs);
      graceTimer.unref();
    };
    // OpenCode's questions the office is still answering, by id; all of them end with the turn.
    const asking = new Map<string, AbortController>();
    const answering = new Set<Promise<unknown>>();
    const turnOver = new AbortController();
    const replies: Replies = {
      permission: (ask) => {
        const id = String(ask.id);
        if (asking.has(id)) return;
        const ctl = new AbortController();
        asking.set(id, ctl);
        const p = this.answer(live, ask, AbortSignal.any([req.signal, turnOver.signal, ctl.signal]))
          .catch((e): GuardAnswer => ({ allow: false, message: `${NOT_ALLOWED} (${why(e).slice(0, 200)})` }))
          .then((a) => {
            asking.delete(id);
            if (ctl.signal.aborted || turnOver.signal.aborted) return; // answered elsewhere, or the turn is over
            const body = a.allow ? { reply: "once" } : { reply: "reject", message: a.message || NOT_ALLOWED };
            return api("POST", `/permission/${encodeURIComponent(id)}/reply`, body);
          })
          .catch(() => {})
          .finally(() => answering.delete(p));
        answering.add(p);
      },
      // Answered first by another client (the terminal): the office's own question about it is closed.
      replied: (id) => { asking.get(id)?.abort(ANSWERED_IN_TERMINAL); },
      question: (id) => { void api("POST", `/question/${encodeURIComponent(id)}/reject`, {}).catch(() => {}); },
    };
    let follow: ReturnType<typeof followTurn> | null = null;
    const events = openEvents(server, (e) => follow?.event(e));

    try {
      const model = opencodeModel(req.model) ?? (await this.defaultModel(api, home));
      const slash = model.indexOf("/");
      const providerID = model.slice(0, slash);
      const modelID = model.slice(slash + 1);

      if (req.resume) {
        const had = await api("GET", `/session/${encodeURIComponent(req.resume)}`);
        if (had.status === 200 && had.json?.id === req.resume) sessionId = req.resume;
        else if (had.status !== 404) throw new Error(`OpenCode answered ${had.status} when asked for session ${req.resume}`);
      }
      if (!sessionId) {
        // A title of the office's own, so OpenCode makes no model call to give one.
        const made = await api("POST", "/session", { title: `The Office: ${req.employeeId}` });
        if (made.status !== 200 || typeof made.json?.id !== "string") throw new Error(`OpenCode did not start a session (${made.status})`);
        sessionId = made.json.id as string;
        if (req.resume) emit({ type: "text", text: `[OpenCode had no session ${req.resume}; a new one was started]` });
      }
      out.sessionId = sessionId;
      emit({ type: "session", sessionId, model, login: "opencode" });

      // OpenCode loads its plugins with the first request for the folder, and the guard says hello while it loads:
      // by now it has, or it is not in place and the turn is not sent.
      let timer: NodeJS.Timeout | undefined;
      const greeted = await Promise.race([
        live.hello.then(() => true),
        new Promise<boolean>((r) => { timer = setTimeout(() => r(false), this.helloMs); timer.unref(); }),
        server.exited.then(() => false),
      ]);
      clearTimeout(timer);
      if (!greeted) throw new Error(NO_GUARD);

      const messageId = opencodeId("msg");
      follow = followTurn(out, emit, sessionId, messageId, replies, () => finished());
      await Promise.race([events.connected, events.closed.then((why) => { throw new Error(why || "OpenCode's event stream closed"); })]);
      if (req.signal.aborted) onAbort();
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (!cut) {
        // Counted as sent before the call returns: a cut while it is on its way asks OpenCode to stop.
        sent = true;
        follow.sent();
        const r = await api("POST", `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
          messageID: messageId, model: { providerID, modelID }, parts: [{ type: "text", text: req.prompt }],
        });
        if (r.status !== 204 && r.status !== 200) throw new Error(`OpenCode refused the prompt (${r.status}): ${JSON.stringify(r.json).slice(0, 300)}`);
      }
      await Promise.race([
        done,
        server.exited.then(() => { if (!cut) throw new Error("OpenCode's server stopped during the turn"); }),
        events.closed.then((why) => { if (!cut) throw new Error(why || "OpenCode's event stream closed"); }),
      ]);
      out.result = follow.result();
      if (!cut && !out.error) out.ok = true;
      if (!out.ok && !out.error) out.error = "OpenCode ended the turn without a result";
    } catch (e) {
      out.ok = false;
      out.error = cut ? "the turn was cut" : (out.error ?? why(e).slice(0, 600));
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
      // A question still waiting on the owner is closed with the turn, not left on the Asks page: by the time the
      // turn is over, each one has been closed (the owner's question notices within a poll).
      turnOver.abort();
      if (answering.size) {
        let t: NodeJS.Timeout | undefined;
        await Promise.race([Promise.allSettled([...answering]), new Promise((r) => { t = setTimeout(r, 3_000); t.unref(); })]);
        clearTimeout(t);
      }
      events.stop();
      await this.servers.stop(req.employeeId);
    }
    return out;
  }

  /** The model OpenCode would use by default: the first connected provider's. None means no login. */
  private async defaultModel(api: ReturnType<typeof client>, home: string): Promise<string> {
    const r = await api("GET", "/config/providers");
    const def = r.status === 200 ? (r.json?.default ?? {}) : {};
    const [provider, model] = Object.entries(def as Record<string, unknown>)[0] ?? [];
    if (!provider || typeof model !== "string" || !model) throw new Error(loginHelp(home));
    return `${provider}/${model}`;
  }

  async close(): Promise<void> {
    await this.servers.close();
    const b = await this.bridge?.catch(() => null);
    this.bridge = null;
    b?.server.close();
  }
}
