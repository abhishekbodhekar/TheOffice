// The terminal runtime: an employee runs as a live Claude Code terminal that stays open between turns.
// The owner can watch it and type into it (slash commands included) from the browser.
//
// How a turn works here, compared with the SDK runtime:
//   - the wake text is pasted into the terminal and Enter is pressed;
//   - Claude Code's hooks tell the server when the prompt was taken, when a permission prompt opens, and
//     when the turn ends (src/runtime/bridge-client.mjs carries them);
//   - what was said and done is read from the session's own transcript file as it grows;
//   - the office tools are served to Claude Code by the same bridge.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANSWERED_IN_TERMINAL, type LooseEvent, type Runtime, type RuntimeEvent, type SessionSpec, type TurnOutcome, type TurnRequest } from "./types.ts";
import { blockText, sessionEnv } from "./claude.ts";
import { attachViewer, LAST_OUT_CHARS, newScreen, screenTail, type Pty, type Screen, type Viewer } from "./pty-view.ts";

export type { Viewer } from "./pty-view.ts";

/** True when the office runs as root (a server set up without its own user). */
const AS_ROOT = process.getuid?.() === 0;

interface Turn {
  emit: (e: RuntimeEvent) => void;
  finish: (over: Partial<TurnOutcome>) => void;
  out: TurnOutcome;
  /** Claude Code has taken the prompt. */
  accepted: boolean;
  /** The prompt is a slash command: it ends without a Stop hook. */
  slash: boolean;
  /** The transcript has reported a compaction during this turn. */
  compacted: boolean;
  /** The last words of a reply the transcript gave in this turn. */
  lastText: string;
}

/** The turn's last reply, as the Stop hook names it, is the one the transcript gave last (or ends with it). */
function sameReply(seen: string, named: string): boolean {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  const a = flat(seen);
  return a !== "" && flat(named).endsWith(a);
}

interface Term {
  id: string;
  spec: SessionSpec;
  launchKey: string;
  /** Permission questions of this terminal that still wait for the owner, with the call each one is about. */
  asking: Map<AbortController, { tool: string; input: Record<string, unknown> }>;
  /** The model the last reply came from, as the transcript names it. */
  liveModel: string | null;
  /** Claude Code's permission mode as the last hook named it; at the start, the mode the terminal was started in. */
  liveMode: string;
  pty: Pty;
  sessionId: string;
  /** A new session that no prompt has been given to yet. */
  fresh: boolean;
  /** Between a prompt being taken and its turn ending. */
  busy: boolean;
  exited: boolean;
  /** Resolves when Claude Code reports that the session has started. */
  started: Promise<void>;
  markStarted: () => void;
  turn: Turn | null;
  /** A copy of the terminal's screen, kept at its real size: what someone who opens the view later is shown. */
  screen: Screen;
  /** The last few thousand characters the terminal printed, to explain a failure. */
  lastOut: string;
  viewers: Set<Viewer>;
  /** The view whose size the terminal has. The other views draw at that size. */
  owner: Viewer | null;
  cols: number;
  rows: number;
  tail: { file: string; pos: number; rest: string; counted: Set<string> };
  waiters: (() => void)[];
  spawnedAt: number;
  /** A compaction was already reported from its hook: do not report it again when the transcript line comes. */
  skipBoundary: boolean;
  /** When the owner last pressed a key in the terminal's view. */
  keyAt: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The Claude Code program that ships with the SDK, so both runtimes run the same version. */
/** How long the owner must have pressed no key before what they left typed in the box is put aside for the office. */
const DRAFT_QUIET_MS = 2 * 60_000;

/**
 * The text in Claude Code's input box, from its screen: the row under a rule that begins with ❯, and the rows
 * after it up to the next rule. The grey hint shown in an empty box is dim, so it is not text.
 */
export function draftOf(lines: string[]): string {
  const i = boxAt(lines);
  if (i < 0) return "";
  const text = [lines[i]!.slice(1)];
  for (let j = i + 1; j < lines.length && !isRule(lines[j]!); j++) text.push(lines[j]!);
  return text.join("\n").trim();
}

const isRule = (l: string) => /^─{8,}/.test(l);

/**
 * The row of Claude Code's input box on its screen, or -1 when no box is shown. A picker or panel (/model, /help,
 * /usage, a menu) takes the box's place until it is closed (seen on 2.1.326: Esc closes it and the box is back).
 */
export function boxAt(lines: string[]): number {
  for (let i = lines.length - 1; i > 0; i--) if (lines[i]!.startsWith("❯") && isRule(lines[i - 1]!)) return i;
  return -1;
}

/**
 * What a browser's terminal sends by itself rather than the owner: focus in and out, and answers to the
 * terminal's queries (device attributes, cursor position, status, colours). Arrows, Esc and other keys are the owner's.
 */
export function isTerminalReply(data: string): boolean {
  return /^\x1b\[[IO]$/.test(data) || /^\x1b\[[?>=]?[\d;]*[cRn]$/.test(data) || /^\x1b[\]P_^]/.test(data);
}

export function claudeBinary(): string {
  if (process.env.OFFICE_CLAUDE_BIN) return process.env.OFFICE_CLAUDE_BIN;
  const require = createRequire(import.meta.url);
  const names = [`${process.platform}-${process.arch}`, `${process.platform}-${process.arch}-musl`];
  for (const n of names) {
    try {
      const file = path.join(path.dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-${n}/package.json`)), "claude");
      if (fs.existsSync(file)) return file;
    } catch { /* not this one */ }
  }
  throw new Error(`no Claude Code program for ${names[0]} in node_modules; set OFFICE_CLAUDE_BIN to one`);
}

export interface TerminalOptions {
  /** The program to run in the terminal. Tests pass a stand-in. */
  bin?: string;
  /** Extra arguments placed before the office's own. Tests use it to run a script with node. */
  binArgs?: string[];
}

export class TerminalRuntime implements Runtime {
  onLoose: ((employeeId: string, e: LooseEvent) => void) | undefined;
  private readonly terms = new Map<string, Term>();
  private readonly keys = new Map<string, string>();
  private readonly quickExits = new Map<string, { n: number; until: number }>();
  private bridge: http.Server | null = null;
  private bridgeUrl = "";
  private timer: NodeJS.Timeout | null = null;
  private spawnPty: ((file: string, args: string[], o: Record<string, unknown>) => Pty) | null = null;
  private closed = false;
  private readonly opts: TerminalOptions;
  /** How long the owner must have pressed no key before the office puts aside what they left typed in the box. */
  draftQuietMs = DRAFT_QUIET_MS;
  /** How long no box must be on the screen before the office takes it as covered (it may just be drawing). */
  coverSettleMs = 3_000;
  private readonly client = path.join(path.dirname(fileURLToPath(import.meta.url)), "bridge-client.mjs");

  constructor(opts: TerminalOptions = {}) {
    this.opts = opts;
  }

  // ---- the bridge: Claude Code's hooks and tool calls arrive here ----

  private async ready(): Promise<void> {
    if (this.bridge) return;
    const pty = await import("@lydell/node-pty");
    this.spawnPty = (file, args, o) => pty.spawn(file, args, o as never) as unknown as Pty;
    const server = http.createServer((req, res) => void this.onBridge(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.bridge = server;
    this.bridgeUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    this.timer = setInterval(() => { for (const t of this.terms.values()) if (!t.exited) this.readTail(t); }, 400);
    this.timer.unref();
  }

  private async onBridge(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const id = String(req.headers["x-office-employee"] ?? "");
      const key = String(req.headers["x-office-key"] ?? "");
      const known = this.keys.get(id);
      if (!known || key.length !== known.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(known))) return reply(403, { error: "not allowed" });
      const term = this.terms.get(id);
      if (!term) return reply(404, { error: "no such terminal" });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.url === "/hook") {
        // The hook gone before the office answered: Claude Code no longer waits for this answer.
        const gone = new AbortController();
        res.on("close", () => { if (!res.writableEnded) gone.abort(ANSWERED_IN_TERMINAL); });
        return reply(200, { output: await this.onHook(term, body, gone.signal) });
      }
      if (req.url === "/tools") {
        return reply(200, {
          tools: term.spec.tools.map((t) => ({
            name: t.name, description: t.description,
            inputSchema: {
              type: "object",
              properties: Object.fromEntries(Object.entries(t.params).map(([k, p]) => [k, { type: p.type, description: p.description, ...(p.enum ? { enum: p.enum } : {}) }])),
              required: Object.entries(t.params).filter(([, p]) => !p.optional).map(([k]) => k),
            },
          })),
        });
      }
      if (req.url === "/tool") {
        const tool = term.spec.tools.find((t) => t.name === body.name);
        if (!tool) return reply(200, { text: `No such office tool: ${body.name}`, isError: true });
        try { return reply(200, await tool.run(body.args ?? {})); }
        catch (e) { return reply(200, { text: `The office tool failed: ${String((e as Error)?.message ?? e)}`, isError: true }); }
      }
      reply(404, { error: "no such route" });
    } catch (e) {
      reply(400, { error: String((e as Error)?.message ?? e) });
    }
  }

  /** One hook event from a terminal's Claude Code. The return value is printed back to it. */
  private async onHook(t: Term, ev: Record<string, any>, gone?: AbortSignal): Promise<unknown> {
    const name = String(ev.hook_event_name ?? "");
    if (typeof ev.session_id === "string" && ev.session_id && ev.session_id !== t.sessionId) {
      // The owner started another session in the terminal (/clear or /resume).
      t.sessionId = ev.session_id;
      t.tail = { file: this.transcript(t.spec, ev.session_id), pos: 0, rest: "", counted: new Set() };
      t.fresh = false;
      this.say(t, { type: "session", sessionId: ev.session_id, model: t.spec.model, login: "terminal" });
    }
    this.seeMode(t, ev.permission_mode);
    if (name === "SessionStart") {
      t.markStarted();
    } else if (name === "UserPromptSubmit") {
      this.closeAsks(t); // a new prompt: any question of the last one was answered in the terminal
      t.busy = true;
      const first = t.fresh;
      t.fresh = false;
      if (t.turn && !t.turn.accepted) t.turn.accepted = true;
      else {
        // Typed into the terminal by the owner, not sent by the office.
        if (first) this.say(t, { type: "session", sessionId: t.sessionId, model: t.spec.model, login: "terminal" });
        this.say(t, { type: "typed", text: String(ev.prompt ?? "") });
      }
    } else if (name === "PreCompact") {
      if (t.turn?.slash) t.turn.accepted = true;
    } else if (name === "PostCompact") {
      // The transcript line with the token counts is written some seconds after this hook (about ten, as seen).
      const turn = t.turn;
      if (turn?.slash) {
        void (async () => {
          for (let i = 0; i < 120 && !turn.compacted && !t.exited && t.turn === turn; i++) {
            await sleep(250);
            this.readTail(t);
          }
          if (t.turn !== turn) return;
          if (!turn.compacted) {
            // The hook itself says the compaction is done; report it without the counts.
            t.skipBoundary = true;
            turn.emit({ type: "compacted", preTokens: turn.out.contextTokens ?? 0, postTokens: null });
          }
          this.endTurn(t, { ok: true, result: "compacted" });
        })();
      }
    } else if (name === "Stop") {
      this.readTail(t);
      const result = String(ev.last_assistant_message ?? "");
      // Claude Code writes the turn's last reply to its transcript just after this hook (about 0.2 s; seen on 2.1.326
      // and 2.1.358). Ended now, the turn would miss that line: its words would come after the turn's end and its
      // tokens would never be counted. So the tail is read on until that reply is in, for 2 s at most. The hook
      // itself is answered at once.
      const turn = t.turn;
      if (turn && result.trim() && !sameReply(turn.lastText, result)) {
        void (async () => {
          for (let i = 0; i < 40 && t.turn === turn && !t.exited && !sameReply(turn.lastText, result); i++) {
            await sleep(50);
            this.readTail(t);
          }
          if (t.turn === turn) this.endTurn(t, { ok: true, result });
        })();
      } else this.endTurn(t, { ok: true, result });
    } else if (name === "StopFailure") {
      // The turn ended on an error from Claude (the API failed, or a limit): it is over, and it did not succeed.
      this.readTail(t);
      const why = String(ev.error ?? ev.error_message ?? ev.reason ?? "Claude answered with an error").slice(0, 600);
      if (t.turn && /usage limit|limit reached|rate.?limit/i.test(why)) t.turn.out.limited ??= { resetsAt: null };
      this.endTurn(t, { ok: false, error: t.turn?.out.error ?? why });
    } else if (name === "PostToolUse" || name === "PostToolUseFailure") {
      // A call ran. If the office still holds a question about it, the owner said yes in the terminal: Claude Code
      // leaves the question's hook running then (seen on 2.1.326), so without this it would close only with the turn.
      this.ranCall(t, String(ev.tool_name ?? ""), (ev.tool_input ?? {}) as Record<string, unknown>);
    } else if (name === "PreToolUse") {
      const v = t.spec.checkTool?.(String(ev.tool_name ?? ""), (ev.tool_input ?? {}) as Record<string, unknown>);
      if (!v) return undefined;
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: v.decision, permissionDecisionReason: v.reason } };
    } else if (name === "PermissionRequest") {
      // The question ends with the owner's answer, its time limit, or the end of the turn or terminal it belongs to.
      const asking = new AbortController();
      const tool = String(ev.tool_name ?? "");
      const input = (ev.tool_input ?? {}) as Record<string, unknown>;
      t.asking.set(asking, { tool, input });
      this.markAsking(t);
      const signal = gone ? AbortSignal.any([asking.signal, gone]) : asking.signal;
      let d: Awaited<ReturnType<SessionSpec["askPermission"]>>;
      try { d = await t.spec.askPermission(tool, input, signal); }
      finally { t.asking.delete(asking); this.markAsking(t); }
      return {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: d.allow ? { behavior: "allow", ...(d.mode ? { updatedPermissions: [{ type: "setMode", mode: d.mode, destination: "session" }] } : {}) } : { behavior: "deny", message: d.message },
        },
      };
    }
    return undefined;
  }

  /**
   * Close the office's copy of questions the terminal no longer waits for. Claude Code shows its own prompt as
   * well; when the owner answers there, the office would otherwise hold the employee's mail until its time limit.
   */
  private closeAsks(t: Term): void {
    for (const a of t.asking.keys()) a.abort(ANSWERED_IN_TERMINAL);
    t.asking.clear();
    this.markAsking(t);
  }

  /** Close the open question about this call, if there is one: the same tool, and every field it asked about the same. */
  private ranCall(t: Term, tool: string, input: Record<string, unknown>): void {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    for (const [a, q] of t.asking) {
      if (q.tool !== tool || !Object.entries(q.input).every(([k, v]) => same(v, input[k]))) continue;
      a.abort(ANSWERED_IN_TERMINAL);
      t.asking.delete(a);
      this.markAsking(t);
      return;
    }
  }

  /** The file whose presence lets the after-call hooks through to the office; without it they cost a shell and nothing more. */
  private askFlag(spec: SessionSpec): string {
    return path.join(spec.configDir, `.office-asking-${spec.employeeId}`);
  }

  private markAsking(t: Term): void {
    const flag = this.askFlag(t.spec);
    try {
      if (t.asking.size) fs.writeFileSync(flag, "");
      else fs.rmSync(flag, { force: true });
    } catch { /* without the flag a yes in the terminal closes the question with the turn, as before */ }
  }

  /** Give an event to the running turn, or to the engine as something that happened between turns. */
  private say(t: Term, e: LooseEvent): void {
    if (t.turn && e.type !== "typed" && e.type !== "idle" && e.type !== "problem" && e.type !== "model" && e.type !== "level") t.turn.emit(e);
    else this.onLoose?.(t.id, e);
  }

  private endTurn(t: Term, over: Partial<TurnOutcome>): void {
    this.closeAsks(t); // the turn is over, so is any question it asked: the owner answered it in the terminal
    t.busy = false;
    const turn = t.turn;
    t.turn = null;
    if (turn) turn.finish(over);
    else this.onLoose?.(t.id, { type: "idle" });
    for (const w of t.waiters.splice(0)) w();
  }

  // ---- reading what was said and done from the transcript ----

  private transcript(spec: SessionSpec, sessionId: string): string {
    return path.join(spec.configDir, "projects", spec.employeeId, `${sessionId}.jsonl`);
  }

  private readTail(t: Term): void {
    let size: number;
    try { size = fs.statSync(t.tail.file).size; } catch { return; }
    if (size < t.tail.pos) { t.tail.pos = 0; t.tail.rest = ""; }
    if (size === t.tail.pos) return;
    const fd = fs.openSync(t.tail.file, "r");
    const buf = Buffer.allocUnsafe(size - t.tail.pos);
    try { fs.readSync(fd, buf, 0, buf.length, t.tail.pos); } finally { fs.closeSync(fd); }
    t.tail.pos = size;
    const text = t.tail.rest + buf.toString("utf8");
    const lines = text.split("\n");
    t.tail.rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      this.onLine(t, m);
    }
  }

  /**
   * The owner can change the model inside the terminal (/model). The transcript names the model of every reply,
   * so the office follows: the employee's setting is changed to match, and the terminal is not started again for it.
   */
  private seeModel(t: Term, id: unknown): void {
    if (typeof id !== "string" || !id.startsWith("claude") || id === t.liveModel) return;
    t.liveModel = id;
    const set = t.spec.model.replace(/\[1m\]/i, "").toLowerCase();
    const family = /^claude-(haiku|sonnet|opus)\b/.exec(id)?.[1];
    // The setting already means this model: the same name, a dated form of it, or the family's short name.
    if (id === set || id.startsWith(`${set}-`) || set.startsWith(`${id}-`) || (family && set === family)) return;
    const model = family ?? id;
    t.spec = { ...t.spec, model };
    t.launchKey = this.launchKey(t.spec);
    this.onLoose?.(t.id, { type: "model", model });
  }

  /** What /model prints when the owner switches: the office follows at once, before the next reply names the model. */
  private seeModelSwitch(t: Term, text: string): void {
    const name = /<local-command-stdout>Set model to `?([^`<\n]+)/.exec(text)?.[1];
    const family = name && /\b(haiku|sonnet|opus)\b/i.exec(name)?.[1]?.toLowerCase();
    if (!family) return; // another model: its full id comes with the next reply
    t.liveModel = null;
    if (t.spec.model.replace(/\[1m\]/i, "").toLowerCase() === family) return;
    t.spec = { ...t.spec, model: family };
    t.launchKey = this.launchKey(t.spec);
    this.onLoose?.(t.id, { type: "model", model: family });
  }

  /**
   * The owner can change the permission mode inside the terminal (Shift+Tab). Every hook names the mode in use,
   * so the office follows with the next one: the employee's level is changed to match, and the terminal is not
   * started again for it. Plan mode is not a level of the office: nothing changes for it.
   */
  private seeMode(t: Term, mode: unknown): void {
    if (typeof mode !== "string" || !mode || mode === t.liveMode) return;
    t.liveMode = mode;
    const level = mode === "bypassPermissions" ? "all" : mode === "auto" ? "auto" : mode === "acceptEdits" || mode === "default" ? "ask" : null;
    if (!level || level === t.spec.permissions) return;
    // Run by root, level "all" is a terminal in an asking mode whose questions the office answers itself.
    if (AS_ROOT && t.spec.permissions === "all" && level === "ask") return;
    t.spec = { ...t.spec, permissions: level };
    t.launchKey = this.launchKey(t.spec);
    this.onLoose?.(t.id, { type: "level", permissions: level });
  }

  private onLine(t: Term, m: any): void {
    if (m.isSidechain) return; // a subagent's own steps
    if (m.type === "user" && typeof m.message?.content === "string" && m.message.content.includes("Set model to")) this.seeModelSwitch(t, m.message.content);
    const out = t.turn?.out;
    if (m.type === "assistant" && m.message) {
      this.seeModel(t, m.message.model);
      const u = m.message.usage;
      const mid = String(m.message.id ?? m.uuid ?? "");
      if (u && !t.tail.counted.has(mid)) {
        // One model reply is written as several lines; count its tokens once.
        t.tail.counted.add(mid);
        const context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        if (out) {
          out.contextTokens = context;
          out.usage.input += u.input_tokens ?? 0;
          out.usage.output += u.output_tokens ?? 0;
          out.usage.cacheRead += u.cache_read_input_tokens ?? 0;
          out.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
        } else this.onLoose?.(t.id, { type: "idle", contextTokens: context });
        if (u.output_tokens) this.say(t, { type: "usage", outputTokens: u.output_tokens });
      }
      for (const b of m.message.content ?? []) {
        if (b.type === "text" && b.text) {
          if (t.turn) t.turn.lastText = b.text;
          this.say(t, { type: "text", text: b.text });
          if (m.isApiErrorMessage && out) {
            out.error = b.text.slice(0, 600);
            if (/usage limit|limit reached|rate limit/i.test(b.text)) out.limited ??= { resetsAt: null };
          }
        } else if (b.type === "tool_use") this.say(t, { type: "tool_use", id: b.id, name: b.name, input: b.input });
      }
    } else if (m.type === "user" && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) {
        if (b.type === "tool_result") this.say(t, { type: "tool_result", id: b.tool_use_id, content: blockText(b.content), isError: Boolean(b.is_error) });
        else if (b.type === "text" && /^\[Request interrupted by user/.test(b.text ?? "") && t.busy) {
          // Esc was pressed in the terminal. Claude Code runs no Stop hook for that.
          this.endTurn(t, { ok: false, error: "interrupted in the terminal" });
        }
      }
    } else if (m.type === "system" && m.subtype === "compact_boundary") {
      const c = m.compactMetadata ?? {};
      const post = typeof c.postTokens === "number" ? c.postTokens : null;
      if (out && post !== null) out.contextTokens = post;
      if (t.turn) t.turn.compacted = true;
      if (t.skipBoundary) {
        // Already reported from the hook; only the new size is news.
        t.skipBoundary = false;
        if (post !== null) this.onLoose?.(t.id, { type: "idle", contextTokens: post });
      } else this.say(t, { type: "compacted", preTokens: c.preTokens ?? 0, postTokens: post });
    }
  }

  // ---- starting and stopping a terminal ----

  private launchKey(spec: SessionSpec): string {
    // The servers may hold key values: only their fingerprint is kept.
    const servers = crypto.createHash("sha256").update(JSON.stringify(spec.servers)).digest("hex");
    return JSON.stringify([spec.cwd, spec.model, [...spec.allowedTools].sort(), spec.standing, spec.extraDirs, spec.permissions, spec.tools.map((x) => x.name), servers, [...spec.skillsOff].sort()]);
  }

  /** Claude Code asks a person a few things on its first start in a folder. The office has answered them. */
  private seed(spec: SessionSpec): void {
    const file = path.join(spec.configDir, ".claude.json");
    let cur: Record<string, any> = {};
    try { cur = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* not there yet */ }
    let cwd = spec.cwd;
    try { cwd = fs.realpathSync(spec.cwd); } catch { /* use it as given */ }
    // Trusted ahead of time: the folder it works in and every folder added to it, so the terminal never stops to ask.
    const dirs = [cwd, ...spec.extraDirs.map((d) => { try { return fs.realpathSync(d); } catch { return d; } })];
    const want = spec.permissions === "all" && !AS_ROOT;
    if (cur.hasCompletedOnboarding && dirs.every((d) => cur.projects?.[d]?.hasTrustDialogAccepted) && (!want || cur.bypassPermissionsModeAccepted)) return;
    const projects = { ...(cur.projects ?? {}) };
    for (const d of dirs) projects[d] = { ...(projects[d] ?? {}), hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
    const next = {
      ...cur, hasCompletedOnboarding: true, theme: cur.theme ?? "dark",
      ...(want ? { bypassPermissionsModeAccepted: true } : {}),
      projects,
    };
    fs.mkdirSync(spec.configDir, { recursive: true });
    const tmp = `${file}.${process.pid}.office.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, file);
  }

  private spawn(spec: SessionSpec): Term {
    const id = spec.employeeId;
    // A key of its own for every start: a hook still on its way from the program just stopped is refused,
    // so it cannot hand its session to the terminal that took its place.
    const key = crypto.randomBytes(24).toString("hex");
    this.keys.set(id, key);
    const sessionId = spec.resume ?? crypto.randomUUID();
    const bridgeEnv = { OFFICE_BRIDGE_URL: this.bridgeUrl, OFFICE_EMPLOYEE: id, OFFICE_BRIDGE_KEY: key };
    const hookCmd = `${shq(process.execPath)} ${shq(this.client)} hook`;
    const flag = this.askFlag(spec);
    fs.rmSync(flag, { force: true });
    const afterCmd = `if [ -e ${shq(flag)} ]; then exec ${hookCmd}; else cat >/dev/null; fi`;
    const hook = (extra: Record<string, unknown> = {}) => [{ hooks: [{ type: "command", command: hookCmd, ...extra }] }];
    const settings = {
      // The office's hooks are its file boundaries and how it knows a turn ended: nothing may switch them off.
      disableAllHooks: false,
      // Skills the owner switched off for this employee.
      ...(spec.skillsOff.length ? { permissions: { deny: spec.skillsOff.map((n) => `Skill(${n})`) } } : {}),
      hooks: {
        SessionStart: hook(), UserPromptSubmit: hook(), Stop: hook(), StopFailure: hook(), PreCompact: hook(), PostCompact: hook(),
        PermissionRequest: hook({ timeout: 24 * 3600 }), // waits for the owner
        // The office's file boundaries: looked at before every call that touches files, at every permission level.
        PreToolUse: [{ matcher: "Bash|Read|Write|Edit|MultiEdit|NotebookEdit|Glob|Grep", hooks: [{ type: "command", command: hookCmd }] }],
        // After a call: only while one of this terminal's questions is open (the flag file), to see a yes given in the terminal.
        PostToolUse: hook({ command: afterCmd }), PostToolUseFailure: hook({ command: afterCmd }),
      },
    };
    const mcp = { mcpServers: { ...spec.servers, office: { command: process.execPath, args: [this.client, "mcp"], env: bridgeEnv } } };
    // Given as a file, not on the command line: an outside server's settings may hold a key, and a command line can be read by any program.
    // The file is in the office's own Claude folder, which no employee may read.
    const mcpFile = path.join(spec.configDir, `.office-servers-${id}.json`);
    fs.mkdirSync(spec.configDir, { recursive: true });
    fs.writeFileSync(mcpFile, JSON.stringify(mcp), { mode: 0o600 });
    fs.chmodSync(mcpFile, 0o600);
    const args = [
      ...(this.opts.binArgs ?? []),
      ...(spec.resume ? ["--resume", spec.resume] : ["--session-id", sessionId]),
      "--model", spec.model,
      "--append-system-prompt", spec.standing,
      "--settings", JSON.stringify(settings),
      // Only the office's own Claude Code folder gives settings. A project's `.claude/settings.json` is a file the
      // employee can write in its working copy (and a cloned project can bring): it could add hooks, allow itself
      // commands, or switch the office's hooks off. The project's CLAUDE.md is still read.
      "--setting-sources", "user",
      "--mcp-config", mcpFile, "--strict-mcp-config",
      // Claude Code refuses to skip permissions when run by root: there the office answers every question itself, with yes.
      ...(spec.permissions === "all" && !AS_ROOT ? ["--dangerously-skip-permissions"]
        : ["--permission-mode", spec.permissions === "auto" ? "auto" : "acceptEdits", ...(spec.allowedTools.length ? ["--allowedTools", spec.allowedTools.join(",")] : [])]),
      ...spec.extraDirs.flatMap((d) => ["--add-dir", d]),
    ];
    const env = sessionEnv(id, spec.configDir);
    Object.assign(env, bridgeEnv, {
      TERM: "xterm-256color", COLORTERM: "truecolor",
      // Terminals use the office's own login (/login). The token is never passed: it would win over the login, and Remote Control refuses it.
      CLAUDE_CONFIG_DIR: spec.configDir,
      CLAUDE_CODE_PROJECT_DIR_NAME: id, // fixed transcript folder, not made from the path
      // For the live test scripts only, which cannot type /login: OFFICE_TERMINAL_TOKEN=1 hands the token to terminals.
      ...(process.env.OFFICE_TERMINAL_TOKEN === "1" && process.env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
    });
    this.seed(spec);
    const old = this.terms.get(id);
    const cols = old?.cols ?? 120;
    const rows = old?.rows ?? 36;
    const pty = this.spawnPty!(this.opts.bin ?? claudeBinary(), args, { name: "xterm-256color", cols, rows, cwd: spec.cwd, env });
    let markStarted = () => {};
    const started = new Promise<void>((r) => { markStarted = r; });
    const file = this.transcript(spec, sessionId);
    let pos = 0;
    try { pos = fs.statSync(file).size; } catch { /* a new session */ }
    const t: Term = {
      id, spec, launchKey: this.launchKey(spec), asking: new Map(), liveModel: null, pty,
      liveMode: spec.permissions === "all" && !AS_ROOT ? "bypassPermissions" : spec.permissions === "auto" ? "auto" : "acceptEdits", sessionId, fresh: !spec.resume, busy: false, exited: false,
      started, markStarted, turn: null, screen: newScreen(cols, rows), lastOut: "", viewers: old?.viewers ?? new Set(),
      owner: old?.owner ?? null, cols, rows,
      tail: { file, pos, rest: "", counted: new Set() }, waiters: [], spawnedAt: Date.now(), skipBoundary: false, keyAt: 0,
    };
    if (old) old.screen.dispose();
    this.terms.set(id, t);
    pty.onData((d) => this.print(t, d));
    pty.onExit((e) => {
      t.exited = true;
      for (const a of t.asking.keys()) a.abort();
      t.markStarted();
      this.readTail(t);
      const quick = Date.now() - t.spawnedAt < 15_000;
      const q = this.quickExits.get(id) ?? { n: 0, until: 0 };
      // A terminal that keeps dying at once is not started again in a tight circle.
      this.quickExits.set(id, quick ? { n: q.n + 1, until: Date.now() + Math.min(120_000, 5_000 * 2 ** q.n) } : { n: 0, until: 0 });
      const note = `\r\n\x1b[2m[The Office] This terminal session ended (exit code ${e.exitCode}). It is started again when the employee is next needed.\x1b[0m\r\n`;
      this.print(t, note);
      if (t.turn || t.busy) this.endTurn(t, { ok: false, error: `the terminal session ended (exit code ${e.exitCode})${this.screenTail(t)}` });
    });
    return t;
  }

  /** What the terminal printed: onto its screen copy and to everyone watching. */
  private print(t: Term, d: string): void {
    t.lastOut = (t.lastOut + d).slice(-LAST_OUT_CHARS);
    if (this.terms.get(t.id) === t) t.screen.write(d);
    for (const v of t.viewers) v.data(d);
  }

  /** The last readable lines of the terminal, to explain a failure. */
  private screenTail(t: Term): string {
    return screenTail(t.lastOut);
  }

  private kill(t: Term): void {
    if (t.exited) return;
    try { t.pty.kill("SIGTERM"); } catch { /* gone */ }
    const pid = t.pty.pid;
    setTimeout(() => { if (!t.exited) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }, 3000).unref();
  }

  /** The terminal for this session spec: the running one when it still fits, else a new one. */
  private open(spec: SessionSpec): Term | null {
    const cur = this.terms.get(spec.employeeId);
    if (cur && !cur.exited) {
      const sameSession = spec.resume ? cur.sessionId === spec.resume : cur.fresh;
      if (sameSession && cur.launchKey === this.launchKey(spec)) { cur.spec = spec; return cur; }
      if (cur.turn || cur.busy) return cur; // not now; it is replaced when it is idle
      this.kill(cur);
    }
    const q = this.quickExits.get(spec.employeeId);
    if (q && q.until > Date.now()) return null;
    return this.spawn(spec);
  }

  // ---- what the engine calls ----

  /** The session the employee's open terminal is on, or null with no terminal open. */
  holds(employeeId: string): string | null {
    const t = this.terms.get(employeeId);
    return t && !t.exited ? t.sessionId : null;
  }

  /** Keep a terminal open for each of these employees, and close the terminals of everyone else. */
  keep(specs: SessionSpec[]): void {
    if (this.closed) return;
    void this.ready().then(() => {
      if (this.closed) return;
      const want = new Set(specs.map((s) => s.employeeId));
      for (const t of this.terms.values()) {
        if (!want.has(t.id) && !t.turn) { this.kill(t); this.terms.delete(t.id); t.screen.dispose(); }
      }
      for (const s of specs) {
        const t = this.terms.get(s.employeeId);
        if (t && !t.exited && (t.turn || t.busy)) continue;
        try { this.open(s); } catch (e) { this.onLoose?.(s.employeeId, { type: "problem", text: String((e as Error)?.message ?? e) }); }
      }
    }, () => { /* reported when a turn is tried */ });
  }

  async runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    const out: TurnOutcome = {
      ok: false, sessionId: req.resume, result: "", error: null, costUsd: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null,
    };
    const { prompt, signal, ...spec } = req;
    try {
      await this.ready();
      // Something the owner typed may still be running in this terminal: wait for it to end.
      for (;;) {
        const cur = this.terms.get(req.employeeId);
        if (!cur || cur.exited || !cur.busy) break;
        await Promise.race([new Promise<void>((r) => cur.waiters.push(r)), sleep(2000)]);
        if (signal.aborted) return { ...out, error: "interrupted" };
      }
      const t = this.open(spec);
      if (!t) return { ...out, error: "the terminal for this employee keeps ending as soon as it starts; it is tried again shortly" };
      emit({ type: "spawned", pid: t.pty.pid });
      await Promise.race([t.started, sleep(90_000)]);
      if (t.exited) return { ...out, error: `the terminal session ended while starting${this.screenTail(t)}` };
      await sleep(600); // let the screen settle before typing
      out.sessionId = t.sessionId;
      emit({ type: "session", sessionId: t.sessionId, model: req.model, login: "terminal" });

      return await new Promise<TurnOutcome>((resolve) => {
        const slash = /^\/[a-z]/i.test(prompt);
        const onAbort = () => {
          // A cut turn must really stop. Closing the terminal is the one way that always does;
          // it is opened again on the same session when the employee is next needed.
          for (const a of t.asking.keys()) a.abort();
          this.kill(t);
          if (t.turn === turn) { t.turn = null; t.busy = false; }
          turn.finish({ ok: false, error: "interrupted" });
        };
        let done = false;
        const turn: Turn = {
          emit, out, accepted: false, slash, compacted: false, lastText: "",
          finish: (over) => {
            if (done) return;
            done = true;
            signal.removeEventListener("abort", onAbort);
            const merged = { ...out, ...over, sessionId: t.sessionId };
            if (merged.ok && out.error && !out.limited) merged.error = null;
            if (out.limited) { merged.ok = false; merged.error = out.error ?? "the Claude plan's usage limit was reached"; }
            resolve(merged);
          },
        };
        t.turn = turn;
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        void this.submit(t, turn, prompt);
      });
    } catch (e) {
      return { ...out, error: String((e as Error)?.message ?? e).slice(0, 600) };
    }
  }

  /**
   * Text the owner typed into the box and did not send would go out with the office's message (owner, 16 Dec).
   * It is put aside with Ctrl+S, Claude Code's own stash, and Claude Code puts it back in the box by itself as soon
   * as the office's message is taken (seen on 2.1.326: "draft stashed", then "draft restored"). While the owner is
   * still typing, the office waits. An empty box gets no Ctrl+S: there it would bring back an older stash.
   */
  private async putDraftAside(t: Term, turn: Turn): Promise<boolean> {
    for (let tries = 0; ;) {
      if (t.exited || t.turn !== turn) return false;
      if (!draftOf(await t.screen.lines())) return true;
      if (Date.now() - t.keyAt < this.draftQuietMs) { await sleep(500); continue; }
      if (tries++ === 3) {
        t.turn = null;
        turn.finish({ ok: false, error: `the owner's unsent text in the terminal's box could not be put aside, so the message was not typed${this.screenTail(t)}` });
        return false;
      }
      t.pty.write("\x13");
      await sleep(400);
    }
  }

  /**
   * A picker or panel left open in the terminal (the owner's /usage, /model, a menu) covers the box, and what the
   * office types goes into it instead (seen 16 Dec: Michael got no mail for 9 minutes, until the owner pressed Esc).
   * When no box has been on the screen for a moment and the owner has pressed no key for the quiet time, the office
   * presses Esc, which closes it. A box on the screen gets no Esc. If the box does not come back after three, the
   * office says so in the log and types anyway: a message the terminal does not take fails the turn, which is retried.
   */
  private async uncover(t: Term, turn: Turn): Promise<boolean> {
    let since = Date.now();
    let settle = this.coverSettleMs;
    for (let escs = 0; ;) {
      if (t.exited || t.turn !== turn) return false;
      if (boxAt(await t.screen.lines()) >= 0) return true;
      if (Date.now() - since < settle) { await sleep(200); continue; }
      if (Date.now() - t.keyAt < this.draftQuietMs) { await sleep(500); continue; }
      if (escs === 3) {
        this.onLoose?.(t.id, { type: "problem", text: `no input box on the terminal's screen after ${escs} Esc; the message is typed anyway${this.screenTail(t)}` });
        return true;
      }
      t.pty.write("\x1b");
      escs++;
      since = Date.now();
      settle = Math.min(settle, 1_000);
    }
  }

  /** Put the prompt into the terminal and press Enter; make sure Claude Code took it. */
  private async submit(t: Term, turn: Turn, prompt: string): Promise<void> {
    if (!(await this.uncover(t, turn))) return;
    if (!(await this.putDraftAside(t, turn))) return;
    // Typed, never pasted: Claude Code wraps a paste as "pasted content", and the model then treats what
    // it says as something the user may not have written. Small pieces, so it is not taken for a paste
    // either (a piece of 1024 characters was; pieces of 64 were not). A line feed is a new line in the box.
    const write = async (s: string) => {
      for (let i = 0; i < s.length; i += 64) {
        if (t.exited || t.turn !== turn) return;
        t.pty.write(s.slice(i, i + 64));
        await sleep(8);
      }
    };
    // Tabs and other control characters are keys to the terminal, not text.
    const clean = prompt.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
    if (turn.slash) await write(clean.replace(/\s*\n\s*/g, " "));
    else await write(`${clean.trimEnd()} `); // the space closes any suggestion list a last word opened
    for (let i = 0; i < 4 && !turn.accepted && t.turn === turn && !t.exited; i++) {
      await sleep(i === 0 ? 500 : 100);
      t.pty.write("\r");
      for (let w = 0; w < 50 && !turn.accepted && t.turn === turn && !t.exited; w++) await sleep(100);
    }
    if (!turn.accepted && t.turn === turn && !t.exited) {
      t.turn = null;
      turn.finish({ ok: false, error: `the terminal did not take the message${this.screenTail(t)}` });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const t of this.terms.values()) {
      if (t.exited) continue;
      try { process.kill(t.pty.pid, "SIGKILL"); } catch { /* gone */ }
      try { t.pty.kill("SIGKILL"); } catch { /* gone */ }
    }
    if (this.bridge) await new Promise<void>((r) => { this.bridge!.closeAllConnections(); this.bridge!.close(() => r()); });
    this.bridge = null;
  }

  // ---- what the browser's terminal view calls ----

  /**
   * Watch a terminal. Null when the employee has none running. The viewer is first given the screen as it is,
   * then what is printed after it, in order. The first view sets the terminal's size; a later one draws at that
   * size until it claims the size for itself (the owner typed or clicked there), or the view that set it closes.
   */
  attach(employeeId: string, viewer: Viewer): { resize: (cols: number, rows: number, claim: boolean) => void; detach: () => void } | null {
    const t = this.terms.get(employeeId);
    if (!t) return null;
    return attachViewer(t, () => this.terms.get(employeeId) ?? t, viewer);
  }

  input(employeeId: string, data: string): void {
    const t = this.terms.get(employeeId);
    if (!t || t.exited) return;
    // A key the owner pressed, arrows in a menu included; not what the browser's terminal answers by itself.
    if (!isTerminalReply(data)) t.keyAt = Date.now();
    t.pty.write(data);
  }

  has(employeeId: string): boolean {
    const t = this.terms.get(employeeId);
    return Boolean(t && !t.exited);
  }
}
