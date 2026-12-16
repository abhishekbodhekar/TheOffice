#!/usr/bin/env node
// A stand-in for `codex app-server`, for tests: it speaks the same JSON lines, reads the office's hook and tool
// server from CODEX_HOME/config.toml, runs them the way Codex does, and writes a conversation file.
// What a turn does is read from the prompt, one line each:
//   RUN: <command>        the shell command, after the office's PreToolUse hook
//   RUN-GONE: <command>   the hook is ended after 800 ms, before it is answered (Codex ending a pending call)
//   RUN-LEFT: <command>   the hook is started and left running; the turn goes on without its answer
//   ESCALATE: <command>   a command that asks to leave the sandbox (an approval request to the office)
//   TOOL: <name> <json>   an office tool, through the office's tool server
//   PATCH: <file>         Codex's own file edit (apply_patch), after the office's PreToolUse hook
//   FAIL                  the turn fails
//   LIMIT                 the plan's usage limit is reached
//   WAIT: <ms>            the turn waits that long first
//   BUSY: <ms>            the turn works that long, sending an event every 100 ms
//   STUBBORN              turn/interrupt does not stop the turn (otherwise it stops at the next line, or in a WAIT)
// `app-server --listen unix://<path>` serves WebSocket clients the way Codex does: the socket is made in
// <FAKE_DAEMON_ROOT or the temp folder>/codex-daemon-<uid>/<sha256 of path> (folder 0700, socket 0600, a .lock),
// and <path> becomes a link to it. Answers go to the client that asked, everything else to every client, and a
// question (an approval) to every client: the first answer counts, and the others are told it is settled.
// Each start is noted in fake-spawns.log in Codex's home folder, as "<pid> stdio|listen <working folder>".
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

if (process.argv[2] === "--version") { console.log("codex-cli 0.0.1-fake"); process.exit(0); }
// `--remote unix://<socket> ... resume <thread>`: the terminal app, viewing an app-server. It opens the thread,
// prints what happens on it, and a line typed into it becomes a turn. Each start is noted in fake-views.log.
if (process.argv[2] === "--remote") {
  const args = process.argv.slice(2);
  const target = args[1].replace(/^unix:\/\//, "");
  const thread = args[args.indexOf("resume") + 1];
  fs.appendFileSync(path.join(process.env.CODEX_HOME, "fake-views.log"), `${process.pid} ${JSON.stringify(args)}\n`);
  // As Codex 0.177 does.
  if (args.some((a) => a.startsWith("sandbox_workspace_write.writable_roots"))) {
    process.stderr.write("Error: sandbox_workspace_write.writable_roots overrides are not supported with --remote. Configure additional workspace roots on the server.\r\n");
    process.exit(1);
  }
  // As Codex 0.177 does when signed in; a test makes every view fail so with a fake-view-fail file.
  if (["-s", "-a", "--sandbox", "--ask-for-approval"].some((f) => args.includes(f)) || fs.existsSync(path.join(process.env.CODEX_HOME, "fake-view-fail"))) {
    process.stdout.write("\x1b[2J\x1b[H" + "─".repeat(200) + "\r\n  ? for shortcuts\r\n");
    process.stderr.write("Error: Permission overrides are not supported when resuming a remote task.\r\n");
    process.exit(1);
  }
  const { default: WebSocket } = await import("ws");
  const ws = new WebSocket(`ws+unix://${target}:/`);
  let n = 1;
  const send = (method, params) => ws.send(JSON.stringify({ id: n++, method, params }));
  ws.on("open", () => {
    send("initialize", { clientInfo: { name: "fake-tui", version: "1" } });
    send("thread/resume", { threadId: thread });
    process.stdout.write(`fake codex viewing ${thread}\r\n`);
  });
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.method === "item/completed" && m.params?.item?.type === "agentMessage") process.stdout.write(`codex: ${m.params.item.text}\r\n`);
    if (m.method === "turn/completed") process.stdout.write(`(turn ${m.params?.turn?.status})\r\n`);
  });
  ws.on("close", () => process.exit(1));
  ws.on("error", () => process.exit(1));
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    for (;;) {
      const nl = buf.search(/[\r\n]/);
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) send("turn/start", { threadId: thread, input: [{ type: "text", text: line.replace(/\\n/g, "\n") }] });
    }
  });
  process.on("SIGTERM", () => process.exit(0));
  await new Promise(() => {});
}
if (process.argv[2] !== "app-server") process.exit(2);
const listenAt = process.argv[3] === "--listen" ? process.argv[4].replace(/^unix:\/\//, "") : null;
/** What the office gave on the command line (-c key=value), and the skill folders it named. */
const overrides = process.argv.slice(listenAt ? 5 : 3);
let extraRoots = [];
const home = process.env.CODEX_HOME;
const configFile = path.join(home, "config.toml");
const config = () => (fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : "");
const after = (text, head, key) => {
  const at = text.indexOf(head);
  if (at < 0) return null;
  const m = new RegExp(`^${key} = (.*)$`, "m").exec(text.slice(at));
  return m ? JSON.parse(m[1]) : null;
};
const hookCmd = () => after(config(), "[[hooks.PreToolUse.hooks]]", "command");
fs.appendFileSync(path.join(home, "fake-spawns.log"), `${process.pid} ${listenAt ? "listen" : "stdio"} ${process.cwd()}\n`);
if (listenAt) fs.writeFileSync(path.join(home, `fake-argv-${process.pid}.json`), JSON.stringify(process.argv.slice(2)));
const hashOf = (cmd) => `sha256:${crypto.createHash("sha256").update(cmd).digest("hex")}`;

let next = 1000;
const waiting = new Map();
/** Who is connected: stdout alone, or every WebSocket client. */
const clients = new Set();
if (!listenAt) clients.add((t) => process.stdout.write(`${t}\n`));
const sendTo = (c, m) => c(JSON.stringify(m));
const notify = (method, params) => { for (const c of clients) sendTo(c, { method, params }); };
const ask = (method, params) => new Promise((resolve) => {
  const id = next++;
  waiting.set(id, (r) => { resolve(r); notify("serverRequest/resolved", { threadId: params.threadId, requestId: id }); });
  for (const c of clients) sendTo(c, { id, method, params });
});

/** One process at a time writes a thread, as in Codex: a second one is refused while the first is alive. */
const held = [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function write(id) {
  const f = `${rollout(id)}.writer`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const pid = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;
  if (pid && pid !== process.pid && alive(pid)) throw new Error(`thread ${id} already has an active writer`);
  fs.writeFileSync(f, String(process.pid));
  held.push(f);
}
const rollout = (id) => path.join(home, "sessions", "2026", "12", "15", `rollout-2026-12-15T00-00-00-${id}.jsonl`);
const note = (id, o) => { fs.mkdirSync(path.dirname(rollout(id)), { recursive: true }); fs.appendFileSync(rollout(id), `${JSON.stringify(o)}\n`); };

function runHook(threadId, toolName, toolInput, timeout) {
  const cmd = hookCmd();
  if (!cmd) return null;
  const r = spawnSync("sh", ["-c", `exec ${cmd}`], { input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: threadId, tool_name: toolName, tool_input: toolInput }), encoding: "utf8", env: process.env, ...(timeout ? { timeout, killSignal: "SIGKILL" } : {}) });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

function officeTool(name, args) {
  const text = config();
  const command = after(text, "[mcp_servers.office]", "command");
  const argv = after(text, "[mcp_servers.office]", "args");
  return new Promise((resolve) => {
    const p = spawn(command, argv, { env: process.env, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    p.stdout.on("data", (d) => {
      buf += d;
      for (const line of buf.split("\n").slice(0, -1)) {
        const m = JSON.parse(line);
        if (m.id === 2) { p.kill(); resolve(m.result); }
      }
      buf = buf.slice(buf.lastIndexOf("\n") + 1);
    });
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })}\n`);
  });
}

/** Turns asked to stop (turn/interrupt), by id. */
const interrupted = new Set();

async function turn(threadId, turnId, prompt) {
  const said = [];
  let n = 0;
  const stubborn = prompt.split("\n").includes("STUBBORN");
  const stopped = () => !stubborn && interrupted.has(turnId);
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  notify("item/started", { threadId, turnId, item: { type: "userMessage", id: `user-${turnId}`, content: [{ type: "text", text: prompt, text_elements: [] }] } });
  for (const line of prompt.split("\n")) {
    let m;
    if (stopped()) break;
    if ((m = /^WAIT: (\d+)$/.exec(line))) {
      const end = Date.now() + Number(m[1]);
      while (Date.now() < end && !stopped()) await new Promise((r) => setTimeout(r, 20));
    }
    else if ((m = /^BUSY: (\d+)$/.exec(line))) {
      // A turn at work: a reasoning item every 100 ms, as a running model sends.
      const end = Date.now() + Number(m[1]);
      while (Date.now() < end && !stopped()) {
        notify("item/completed", { threadId, turnId, item: { type: "reasoning", id: `r-${turnId}-${++n}`, summary: [], content: [] } });
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    else if ((m = /^RUN-GONE: (.*)$/.exec(line))) {
      runHook(threadId, "Bash", { command: m[1] }, 800);
      said.push(`ended ${m[1]}`);
    } else if ((m = /^RUN-LEFT: (.*)$/.exec(line))) {
      const p = spawn("sh", ["-c", `exec ${hookCmd()}`], { env: process.env, stdio: ["pipe", "ignore", "ignore"] });
      p.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: threadId, tool_name: "Bash", tool_input: { command: m[1] } }));
      setTimeout(() => p.kill("SIGKILL"), 5_000).unref();
      await new Promise((r) => setTimeout(r, 300));
      said.push(`left ${m[1]}`);
    } else if ((m = /^RUN: (.*)$/.exec(line))) {
      const id = `exec-${++n}`;
      const out = runHook(threadId, "Bash", { command: m[1] });
      const denied = out?.hookSpecificOutput?.permissionDecision === "deny";
      if (denied) notify("hook/completed", { threadId, turnId, run: { id: `pre-tool-use:${n}`, status: "blocked", entries: [{ kind: "feedback", text: out.hookSpecificOutput.permissionDecisionReason }] } });
      notify("item/started", { threadId, turnId, item: { type: "commandExecution", id, command: m[1], status: "inProgress" } });
      notify("item/completed", { threadId, turnId, item: { type: "commandExecution", id, command: m[1], status: denied ? "declined" : "completed", aggregatedOutput: denied ? `Blocked by hook: ${out.hookSpecificOutput.permissionDecisionReason}` : `ran ${m[1]}`, exitCode: denied ? null : 0 } });
      said.push(denied ? `blocked ${m[1]}` : `ran ${m[1]}`);
    } else if ((m = /^PATCH: (.*)$/.exec(line))) {
      const id = `patch-${++n}`;
      const patch = `*** Begin Patch\n*** Add File: ${m[1]}\n+hello\n*** End Patch\n`;
      const out = runHook(threadId, "apply_patch", { command: patch });
      const denied = out?.hookSpecificOutput?.permissionDecision === "deny";
      if (denied) notify("hook/completed", { threadId, turnId, run: { id: `pre-tool-use:${n}`, status: "blocked", entries: [{ kind: "feedback", text: out.hookSpecificOutput.permissionDecisionReason }] } });
      else { fs.mkdirSync(path.dirname(path.resolve(process.cwd(), m[1])), { recursive: true }); fs.writeFileSync(path.resolve(process.cwd(), m[1]), "hello\n"); }
      notify("item/completed", { threadId, turnId, item: { type: "fileChange", id, changes: [{ path: m[1], kind: { type: "add" } }], status: denied ? "declined" : "completed" } });
      said.push(denied ? `blocked patch ${m[1]}` : `patched ${m[1]}`);
    } else if ((m = /^ESCALATE: (.*)$/.exec(line))) {
      const id = `exec-${++n}`;
      notify("item/started", { threadId, turnId, item: { type: "commandExecution", id, command: m[1], status: "inProgress" } });
      const r = await ask("item/commandExecution/requestApproval", { kind: "command", threadId, turnId, itemId: id, command: m[1], reason: "outside the workspace" });
      const ok = r?.decision === "accept";
      notify("item/completed", { threadId, turnId, item: { type: "commandExecution", id, command: m[1], status: ok ? "completed" : "declined", aggregatedOutput: ok ? `ran ${m[1]}` : "rejected by user", exitCode: ok ? 0 : null } });
      said.push(ok ? `escalated ${m[1]}` : `declined ${m[1]}`);
    } else if ((m = /^TOOL: (\S+) (.*)$/.exec(line))) {
      const id = `mcp-${++n}`;
      const args = JSON.parse(m[2]);
      notify("item/started", { threadId, turnId, item: { type: "mcpToolCall", id, server: "office", tool: m[1], status: "inProgress", arguments: args } });
      const r = await officeTool(m[1], args);
      notify("item/completed", { threadId, turnId, item: { type: "mcpToolCall", id, server: "office", tool: m[1], status: "completed", arguments: args, result: { content: r.content }, error: null } });
      said.push(`tool ${m[1]}: ${r.content?.[0]?.text ?? ""}`);
    }
  }
  if (stopped()) {
    notify("turn/completed", { threadId, turn: { id: turnId, status: "interrupted", error: null } });
    return;
  }
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: {}, last: { totalTokens: 107, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 0 }, modelContextWindow: 400000 } });
  if (prompt.includes("LIMIT")) {
    notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: null, rateLimitReachedType: "primary" } });
    notify("error", { threadId, turnId, willRetry: false, error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: "You've hit your usage limit." } } });
    return;
  }
  if (prompt.includes("FAIL")) {
    notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: "it went wrong" } } });
    return;
  }
  const text = `finished: ${said.join("; ") || "nothing to do"}`;
  notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-${turnId}`, text, phase: "final_answer" } });
  notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null } });
  // LATE: an event naming the turn after it completed, as a late token count or a straggling item may.
  if (prompt.includes("LATE")) notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: {}, last: { totalTokens: 1, inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }, modelContextWindow: 400000 } });
}

const logins = new Map();
const handlers = {
  initialize: () => ({ userAgent: "fake-codex", codexHome: home }),
  "hooks/list": () => {
    const cmd = hookCmd();
    const hooks = cmd ? [{ key: `${configFile}:pre_tool_use:0:0`, sourcePath: configFile, command: cmd, currentHash: hashOf(cmd), trustStatus: config().includes(`trusted_hash = "${hashOf(cmd)}"`) ? "trusted" : "untrusted" }] : [];
    return { data: [{ cwd: home, hooks, warnings: [], errors: [] }] };
  },
  "thread/start": (p) => {
    const id = `fake-thread-${crypto.randomBytes(4).toString("hex")}`;
    write(id);
    note(id, { start: p, argv: overrides, extraRoots });
    return { thread: { id }, model: p.model ?? "gpt-fake" };
  },
  "thread/resume": (p) => {
    if (!fs.existsSync(rollout(p.threadId))) throw new Error(`no rollout found for thread id ${p.threadId}`);
    write(p.threadId);
    note(p.threadId, { resume: p, argv: overrides, extraRoots });
    return { thread: { id: p.threadId }, model: p.model ?? "gpt-fake" };
  },
  "turn/start": (p) => {
    const turnId = `turn-${next++}`;
    note(p.threadId, { turn: p });
    setImmediate(() => void turn(p.threadId, turnId, p.input?.[0]?.text ?? ""));
    return { turn: { id: turnId, status: "inProgress", items: [] } };
  },
  "thread/compact/start": (p) => {
    setImmediate(() => {
      notify("item/completed", { threadId: p.threadId, turnId: "c1", item: { type: "contextCompaction", id: "cc1" } });
      notify("turn/completed", { threadId: p.threadId, turn: { id: "c1", status: "completed" } });
    });
    return {};
  },
  "turn/interrupt": (p) => { interrupted.add(p.turnId); return {}; },
  "skills/extraRoots/set": (p) => { extraRoots = p.extraRoots; return {}; },
  "account/read": () => (fs.existsSync(path.join(home, "auth.json"))
    ? { account: { type: "chatgpt", email: "someone@example.com", planType: "plus", workspaceName: null }, userId: "u1", requiresOpenaiAuth: true }
    : { account: null, userId: null, requiresOpenaiAuth: true }),
  // Sign-in by code. The sign-in completes at once, unless the test left a file "fake-login-wait" in the home:
  // then it waits until that file is gone, or fails if the file says "fail".
  "account/login/start": (p) => {
    if (p?.type !== "chatgptDeviceCode") throw new Error(`fake: unexpected login ${p?.type}`);
    const loginId = `login-${crypto.randomBytes(3).toString("hex")}`;
    const hold = path.join(home, "fake-login-wait");
    const poll = setInterval(() => {
      let wait = null;
      try { wait = fs.readFileSync(hold, "utf8"); } catch { /* gone */ }
      if (wait === "fail") { clearInterval(poll); notify("account/login/completed", { loginId, success: false, error: "denied", onboardingEntrypoint: null }); return; }
      if (wait !== null) return;
      clearInterval(poll);
      fs.writeFileSync(path.join(home, "auth.json"), "{}");
      notify("account/login/completed", { loginId, success: true, error: null, onboardingEntrypoint: null });
    }, 50);
    logins.set(loginId, poll);
    return { type: "chatgptDeviceCode", loginId, verificationUrl: "https://auth.example.com/codex/device", userCode: "ABCD-12345" };
  },
  "account/login/cancel": (p) => {
    const poll = logins.get(p.loginId);
    if (!poll) return { status: "notFound" };
    clearInterval(poll);
    logins.delete(p.loginId);
    setImmediate(() => notify("account/login/completed", { loginId: p.loginId, success: false, error: "Login was not completed", onboardingEntrypoint: null }));
    return { status: "canceled" };
  },
  "account/logout": () => { fs.rmSync(path.join(home, "auth.json"), { force: true }); return {}; },
  "model/list": () => ({ data: [
    { id: "gpt-fake-big", model: "gpt-fake-big", displayName: "GPT Fake Big", description: "The big one.", hidden: false, isDefault: true },
    { id: "gpt-fake-hidden", model: "gpt-fake-hidden", displayName: "Hidden", description: "", hidden: true, isDefault: false },
    { id: "gpt-fake-small", model: "gpt-fake-small", displayName: "GPT Fake Small", description: "The small one.", hidden: false, isDefault: false },
  ], nextCursor: null }),
};

/** One message from a client: an answer to a question, a notification, or a request answered to it alone. */
function receive(c, line) {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); w?.(m.result); return; }
  if (m.id === undefined) return; // a notification (initialized)
  const h = handlers[m.method];
  if (!h) { sendTo(c, { id: m.id, error: { code: -32601, message: `unknown ${m.method}` } }); return; }
  try { sendTo(c, { id: m.id, result: h(m.params) }); } catch (e) { sendTo(c, { id: m.id, error: { code: -32603, message: e.message } }); }
}

let socketFile = null;
if (listenAt) {
  const { WebSocketServer } = await import("ws");
  const http = await import("node:http");
  const os = await import("node:os");
  // Never in the machine's own /tmp: real Codex keeps its sockets in /tmp/codex-daemon-<uid>. A test sets TMPDIR.
  if (!process.env.FAKE_DAEMON_ROOT && path.resolve(os.tmpdir()) === "/tmp") { console.error("fake codex: set TMPDIR or FAKE_DAEMON_ROOT"); process.exit(3); }
  const dir = path.join(process.env.FAKE_DAEMON_ROOT || os.tmpdir(), `codex-daemon-${process.getuid()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  socketFile = path.join(dir, crypto.createHash("sha256").update(listenAt).digest("hex"));
  fs.rmSync(socketFile, { force: true });
  fs.writeFileSync(`${socketFile}.lock`, "");
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    const c = (t) => ws.send(t);
    clients.add(c);
    ws.on("message", (d) => receive(c, String(d)));
    ws.on("close", () => clients.delete(c));
  });
  server.listen(socketFile, () => {
    fs.chmodSync(socketFile, process.env.FAKE_SOCKET_MODE ? Number.parseInt(process.env.FAKE_SOCKET_MODE, 8) : 0o600);
    fs.rmSync(listenAt, { force: true });
    fs.symlinkSync(socketFile, listenAt);
  });
} else {
  const stdout = [...clients][0];
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) receive(stdout, line);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
// Like Codex, a process shuts down a moment after SIGTERM, and holds its threads until it is gone.
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 400));
// Like Codex, it removes its socket and lock when it stops (the link is left).
process.on("exit", () => {
  for (const f of held) fs.rmSync(f, { force: true });
  if (socketFile) { fs.rmSync(socketFile, { force: true }); fs.rmSync(`${socketFile}.lock`, { force: true }); }
});
