// OpenCode employees' turns (step 3 of docs/opencode-plan.md): each turn on the employee's own `opencode serve`,
// started for the turn and stopped after it. The session is created, or carried on by its id (OpenCode keeps it
// in the employee's database); the prompt goes in with an id the office chose and the model; the server's event
// stream becomes the office's record, tokens and cost. Shapes are the real 1.19.6's (docs/opencode-trial.md and
// the recordings in test/fixtures/opencode/).
// Not yet here: the boundary plugin (step 4) and the permission levels (step 5). Until they exist the running
// office is given no OpenCode runtime (src/cli.ts), so no OpenCode turn runs unguarded; this runs under tests only.
import crypto from "node:crypto";
import { authHeader, OpenCodeServers, type OpenCodeServer } from "./opencode-server.ts";
import { opencodeHomeOf, opencodeModel } from "./opencode-home.ts";
import type { LooseEvent, Runtime, RuntimeEvent, TurnOutcome, TurnRequest } from "./types.ts";

/** How long a cut turn may go on after OpenCode was asked to stop it, before its server is stopped. */
const CUT_GRACE_MS = 5_000;

/** Until the office's permission levels exist (step 5), every question OpenCode asks is declined with this. */
export const NOT_YET =
  "The office cannot put this to the owner yet: permission questions from OpenCode employees come in a later step. Carry on without it.";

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

const blankOutcome = (sessionId: string | null): TurnOutcome => ({
  ok: false, sessionId, result: "", error: null, costUsd: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null,
});

/** What the follower asks of the server while it follows: replies to OpenCode's questions. */
export interface Replies {
  permission(id: string): void;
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
    /** The office's prompt is in: from here a quiet session means the turn is over. */
    sent(): void { started = true; },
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
          const err = p.error ?? {};
          const name = String(err.name ?? "error");
          const msg = String(err.data?.message ?? "").slice(0, 600);
          if (name === "MessageAbortedError") out.error ??= "the turn was cut";
          else out.error = `opencode: ${name}${msg ? `: ${msg}` : ""}`;
          break;
        }
        case "permission.asked":
          if (mine.has(p.sessionID) && p.id) replies.permission(String(p.id));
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

/** A small client for one server: JSON in, JSON out, the password on every call. */
function client(server: OpenCodeServer) {
  const headers = { authorization: authHeader(server.password), "content-type": "application/json" };
  return async (method: string, route: string, body?: unknown, ms = 30_000): Promise<{ status: number; json: any }> => {
    const res = await fetch(`${server.url}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json };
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
      const res = await fetch(`${server.url}/event`, { headers: { authorization: authHeader(server.password), accept: "text/event-stream" }, signal: ctl.signal });
      if (!res.ok || !res.body) return `OpenCode's event stream answered ${res.status}`;
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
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
      return ctl.signal.aborted ? "" : `OpenCode's event stream failed: ${String((e as Error)?.message ?? e)}`;
    }
  })();
  return { connected, closed, stop: () => ctl.abort() };
}

export interface OpenCodeOptions {
  servers?: OpenCodeServers;
  /** How long a cut turn may go on after OpenCode was asked to stop it. */
  cutGraceMs?: number;
}

export class OpenCodeRuntime implements Runtime {
  onLoose?: ((employeeId: string, e: LooseEvent) => void) | undefined;
  private readonly servers: OpenCodeServers;
  private readonly cutGraceMs: number;
  /** Servers an earlier run of the office left behind, ended once per opencode-home before the first turn there. */
  private readonly leftovers = new Map<string, Promise<void>>();

  constructor(o: OpenCodeOptions = {}) {
    this.servers = o.servers ?? new OpenCodeServers();
    this.cutGraceMs = o.cutGraceMs ?? CUT_GRACE_MS;
    this.servers.onProblem = (id, text) => this.onLoose?.(id, { type: "problem", text });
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

    let server: OpenCodeServer;
    try {
      server = await this.servers.start({ employeeId: req.employeeId, cwd: req.cwd, configDir: req.configDir, model: req.model });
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
    const replies: Replies = {
      permission: (id) => { void api("POST", `/permission/${encodeURIComponent(id)}/reply`, { reply: "reject", message: NOT_YET }).catch(() => {}); },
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
      out.error = cut ? "the turn was cut" : (out.error ?? String((e as Error)?.message ?? e).slice(0, 600));
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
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
  }
}
