#!/usr/bin/env node
// A stand-in for `opencode serve`, for tests. What it prints and answers is taken from the real OpenCode 1.19.6's
// recordings in test/fixtures/opencode/: the "listening on" line (serve-stdout.txt), the health check
// (global-health.json), the providers (config-providers.json), and every event of a turn, cloned from the recorded
// streams with the ids and words replaced. Every route wants the password as the real server does (user "opencode"),
// else 401.
// Its opencode-home is the folder above XDG_CONFIG_HOME. How it behaves is read from <home>/fake-opencode.json:
//   version     the version it reports (default: the recording's)
//   silent      never says where it listens
//   dieAtOnce   writes "boom" to its error output and ends at once
//   ignoreTerm  does not end on SIGTERM
//   noLogin     no provider is connected: /config/providers lists none and has no default
//   freeOnly    no login: only OpenCode's own free offer, as 1.19.6 gives it then (provider "opencode" with no key)
// Logins, as 1.19.6 keeps them: PUT /auth/:id {type:"api",key} and DELETE /auth/:id change
// $XDG_DATA_HOME/opencode/auth.json (any id is taken, as the real one does); a server reads it when it starts, so a
// login shows in /config/providers of the next server only (source "api", with its key, as the real one gives it).
// GET /provider lists a small catalogue (the recording's provider, OpenCode Go, OpenAI, OpenRouter, Copilot); GET
// /provider/auth the sign-in methods of OpenAI and GitHub Copilot. Each login change is one line in
// <home>/fake-auth.log: the id, the type and the key's length.
//   noPlugins   loads no plugin (as if the office's guard were missing)
//   port        listens on this port, as the real `--port 0` takes 4096 whenever it is free (default: any free one)
// Each start appends one JSON line to <home>/fake-starts.log: its pid, working folder, arguments, the
// environment (the password and the bridge key only as their length), and whether the plugin package was in its
// config folder.
// Each prompt_async appends one JSON line to <home>/fake-prompts.log: the session, the body (messageID, model,
// parts), and each permission or question reply to <home>/fake-replies.log.
// It writes one WARN line naming its database to its error output, as OpenCode's log lines look.
//
// Plugins, as 1.19.6 loads them: every .js/.ts file in $XDG_CONFIG_HOME/opencode/plugins/, imported with the first
// request for the folder (any route but the health check), every export called as a plugin function. A file with an
// export that is not a function, or a plugin that throws while loading, is dropped and the server goes on without
// it (each logged to <home>/fake-plugins.log). Before every tool call each plugin's `tool.execute.before` gets
// ({tool, sessionID, callID}, {args}); a throw fails the call with the thrown message as its error, and the call is
// not run. Before a bash call runs, `shell.env` gets ({cwd, sessionID, callID}, {env: {}}), and what it sets is laid
// over the server's environment (as recorded: setting a key works, deleting one does not).
// Every tool call that ran appends one JSON line to <home>/fake-tools.log: its tool, args and session; a call a
// plugin refused, the same with `blocked`: the message.
//
// The settings file (OPENCODE_CONFIG), as 1.19.6 reads it:
//   mcp          each enabled local server is started when the first prompt's tools are wanted, in the folder, with
//                the server's environment and the entry's `environment` laid over it; spoken to over stdio
//                (initialize, tools/list, tools/call). Its tools are offered as <server>_<tool>. A remote one is
//                not connected here. One line per server to <home>/fake-mcp.log: its name, type, whether it
//                connected, its tools, and, of the variables a tool server must not get, the length each had in
//                its environment (0: blank or absent).
//   skills.paths every SKILL.md under each folder, by the name in its first lines, beside the built-in
//                customize-opencode; also ~/.claude/skills (unless OPENCODE_DISABLE_CLAUDE_CODE), ~/.agents/skills
//                and the folder's .claude/skills and .agents/skills (unless OPENCODE_DISABLE_EXTERNAL_SKILLS). Two
//                of one name: the later one. A skill the permission rules deny is not offered.
//   instructions each file's text; also ~/.claude/CLAUDE.md unless OPENCODE_DISABLE_CLAUDE_CODE.
// Each prompt appends one line to <home>/fake-system.log: the session, the skills offered, the instruction files
// with their text, and the tool servers' tools offered. A `skill` call ({name}) answers the skill's text when it
// is offered, else fails.
//
// A turn is driven by words in the prompt:
//   RUN: <command>   a bash tool call, completed with "ran <command>" (nothing is run); then a second model step
//   TOOL: <name> <json args>         a tool call run for real: bash (bash -c, in `workdir` if given), write, edit,
//                                    read, apply_patch (Add/Update/Delete File); any other name (an MCP tool) only
//                                    logged, answered "called <name>"
//   CHILD-TOOL: <name> <json args>   the same, made by a subagent (a task call whose session's parent is the turn's)
//   FAIL             session.error APIError "it went wrong", no answer
//   SLOW             busy until aborted (then MessageAbortedError, as recorded), or 30 s
//   HANG             busy for good: an abort changes nothing
//   WAIT: <ms>       busy that long before the turn's steps
//   DIE              the server ends in the middle of the turn
//   CHILD            a task tool call whose subagent session (parentID: the turn's) spends its own tokens
//   ASK              a bash call `rm -rf build`, which the level decides about like any call (below)
//   QUESTION         a call of the question tool (refused when the level denies it, else question.asked, waiting)
//   LOOP             a doom_loop question (no call id); a reject ends the turn with session.error UnknownError
//   OTHER-REJECTS    every permission question of this turn is rejected without words by another client after
//                    300 ms (as from a terminal), before the office answers
//   STALE            a session.idle for the session before the prompt's own message, as a terminal's last turn
//                    would leave on the stream
// OpenCode's own permissions, after the plugins' check: OPENCODE_PERMISSION read as 1.19.6 reads it (each key a
// permission, a string or {pattern: action}; the last matching rule wins; with none, the build agent's defaults).
// A file outside the folder asks external_directory ({dir}/* patterns) first; then the tool's own permission (bash
// with the command, edit for write/edit/apply_patch with the relative path, the others by name). "ask" emits
// permission.asked as recorded and waits; a reject with words fails the call and the turn goes on, without words it
// ends the turn. "deny" fails the call. Questions go to <home>/fake-asks.log.
//   COMPACTED        a session.compacted event before the answer
// The answer is "fake answer: <the line after ANSWER:, else the prompt's first line>".
// Each model step reports input 100, output 7, reasoning 3, cache read 40, write 5, total 155, cost 0.0123.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "opencode");
const recorded = JSON.parse(fs.readFileSync(path.join(FIX, "global-health.json"), "utf8"));
const listening = fs.readFileSync(path.join(FIX, "serve-stdout.txt"), "utf8").trim();
const providers = JSON.parse(fs.readFileSync(path.join(FIX, "config-providers.json"), "utf8"));
const stream = (name) => fs.readFileSync(path.join(FIX, `${name}.events.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// The recorded events this stand-in clones.
const plain = stream("plain-turn");
const tools = stream("hook-blocks-tools");
const aborted = stream("abort");
const child = stream("hook-blocks-subagent");
const asks = stream("permissions");
const question = stream("question");
const first = (list, test, what) => { const e = list.find(test); if (!e) throw new Error(`fake opencode: no recorded ${what}`); return e; };
const isPart = (kind, more = () => true) => (e) => e.type === "message.part.updated" && e.properties.part.type === kind && more(e.properties.part);
const T = {
  sessionUpdated: first(plain, (e) => e.type === "session.updated", "session.updated"),
  sessionCreated: first(child, (e) => e.type === "session.created", "session.created"),
  userMessage: first(plain, (e) => e.type === "message.updated" && e.properties.info.role === "user", "user message"),
  userText: first(plain, isPart("text", (p) => p.messageID === plain.find((x) => x.type === "message.updated" && x.properties.info.role === "user").properties.info.id), "user text"),
  busy: first(plain, (e) => e.type === "session.status" && e.properties.status.type === "busy", "busy"),
  idleStatus: first(plain, (e) => e.type === "session.status" && e.properties.status.type === "idle", "idle status"),
  idle: first(plain, (e) => e.type === "session.idle", "session.idle"),
  assistant: first(plain, (e) => e.type === "message.updated" && e.properties.info.role === "assistant" && !e.properties.info.finish, "assistant message"),
  assistantDone: first(plain, (e) => e.type === "message.updated" && e.properties.info.role === "assistant" && e.properties.info.time.completed, "finished assistant message"),
  stepStart: first(plain, isPart("step-start"), "step-start"),
  text: first(plain, isPart("text", (p) => p.text && p.time?.end), "text part"),
  stepFinish: first(plain, isPart("step-finish"), "step-finish"),
  toolPending: first(tools, isPart("tool", (p) => p.state.status === "pending"), "pending tool"),
  toolRunning: first(tools, isPart("tool", (p) => p.state.status === "running"), "running tool"),
  toolDone: first(tools, isPart("tool", (p) => p.state.status === "completed"), "completed tool"),
  toolError: first(tools, isPart("tool", (p) => p.state.status === "error"), "failed tool"),
  abortError: first(aborted, (e) => e.type === "session.error", "abort error"),
  asked: first(asks, (e) => e.type === "permission.asked" && e.properties.permission === "bash", "bash permission"),
  replied: first(asks, (e) => e.type === "permission.replied", "permission reply"),
  questionAsked: first(question, (e) => e.type === "question.asked", "question"),
};
const clone = (e) => JSON.parse(JSON.stringify(e));

if (process.argv[2] === "--version") {
  // The same version the health check reports, from <home>/fake-opencode.json when it names one.
  let v = recorded.version;
  try { v = JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.XDG_CONFIG_HOME ?? "."), "fake-opencode.json"), "utf8")).version ?? v; } catch { /* the recording's */ }
  console.log(v);
  process.exit(0);
}

// `attach <url> --session <id> --dir <dir>`: the terminal app, viewing a server (run in a pty by the office). It
// follows the server's events and prints the session's answers ("opencode: <text>"), its permission questions
// ("Permission required <id> <permission>"), their answers ("(replied <id> <reply>)") and its ends ("(idle)").
// A line typed into it is a prompt on the session with no message id of the office's (a typed turn); the line ALLOW
// answers the oldest open question "once", REJECT rejects it without words. It notes in <home>/fake-views.log its
// start (arguments, working folder, the password's length) and every answer it saw.
if (process.argv[2] === "attach") {
  const args = process.argv.slice(2);
  const url = args[1];
  const session = args[args.indexOf("--session") + 1];
  const home = path.dirname(process.env.XDG_CONFIG_HOME ?? ".");
  const pw = process.env.OPENCODE_SERVER_PASSWORD ?? "";
  const auth = `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;
  const log = (o) => fs.appendFileSync(path.join(home, "fake-views.log"), `${JSON.stringify({ pid: process.pid, ...o })}\n`);
  log({ args, cwd: process.cwd(), password: pw.length });
  const call = (method, route, body) => new Promise((resolve) => {
    const req = http.request(url + route, { method, agent: false, headers: { authorization: auth, "content-type": "application/json" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", () => resolve(0));
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const open = []; // the session's open questions, oldest first
  const show = (e) => {
    const p = e.properties ?? {};
    if (e.type === "message.part.updated" && p.part?.type === "text" && p.part.sessionID === session && p.part.time?.end) process.stdout.write(`opencode: ${p.part.text}\r\n`);
    if (e.type === "permission.asked" && p.sessionID === session) { open.push(p.id); process.stdout.write(`Permission required ${p.id} ${p.permission}\r\n`); }
    if (e.type === "permission.replied" && p.sessionID === session) {
      const k = open.indexOf(p.requestID);
      if (k >= 0) open.splice(k, 1);
      process.stdout.write(`(replied ${p.requestID} ${p.reply})\r\n`);
      log({ replied: p.requestID, reply: p.reply });
    }
    if (e.type === "session.idle" && p.sessionID === session) process.stdout.write("(idle)\r\n");
  };
  const ev = http.request(`${url}/event`, { agent: false, headers: { authorization: auth, accept: "text/event-stream" } }, (res) => {
    if (res.statusCode !== 200) { process.stdout.write(`Error: the server answered ${res.statusCode}\r\n`); process.exit(1); }
    process.stdout.write(`fake opencode viewing ${session}\r\n`);
    res.setEncoding("utf8");
    let buf = "";
    res.on("data", (d) => {
      buf += d;
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        try { show(JSON.parse(block.replace(/^data: /, ""))); } catch { /* not an event */ }
      }
    });
    res.on("end", () => process.exit(1));
  });
  ev.on("error", () => process.exit(1));
  ev.end();
  let typed = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    typed += d;
    for (let nl = typed.search(/[\r\n]/); nl >= 0; nl = typed.search(/[\r\n]/)) {
      const line = typed.slice(0, nl).trim();
      typed = typed.slice(nl + 1);
      if (!line) continue;
      if (line === "ALLOW" || line === "REJECT") {
        const qid = open.shift();
        if (qid) void call("POST", `/permission/${qid}/reply`, line === "ALLOW" ? { reply: "once" } : { reply: "reject" });
        continue;
      }
      log({ typed: line });
      void call("POST", `/session/${encodeURIComponent(session)}/prompt_async`, { parts: [{ type: "text", text: line.replace(/\\n/g, "\n") }] });
    }
  });
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGHUP", () => process.exit(0));
  await new Promise(() => {});
}

if (process.argv[2] !== "serve") { console.error(`fake opencode: only serve, not ${process.argv.slice(2).join(" ")}`); process.exit(2); }

const env = process.env;
const home = path.dirname(env.XDG_CONFIG_HOME ?? ".");
let how = {};
try { how = JSON.parse(fs.readFileSync(path.join(home, "fake-opencode.json"), "utf8")); } catch { /* defaults */ }

const authFile = path.join(env.XDG_DATA_HOME ?? ".", "opencode", "auth.json");
const readAuth = () => { try { return JSON.parse(fs.readFileSync(authFile, "utf8")); } catch { return {}; } };
const loginsAtStart = readAuth();
const CATALOGUE = [
  ...providers.providers.map((x) => ({ id: x.id, name: x.name, models: x.models })),
  { id: "opencode-go", name: "OpenCode Go", models: { "gpt-5.6-luna": { id: "gpt-5.6-luna", name: "GPT 5.6 Luna" }, "kimi-k3": { id: "kimi-k3", name: "Kimi K3" } } },
  { id: "openai", name: "OpenAI", models: { "gpt-6": { id: "gpt-6", name: "GPT-6" } } },
  { id: "openrouter", name: "OpenRouter", models: { "some/model": { id: "some/model", name: "Some Model" } } },
  { id: "github-copilot", name: "GitHub Copilot", models: { "gpt-6": { id: "gpt-6", name: "GPT-6" } } },
];
const AUTH_METHODS = {
  openai: [{ type: "oauth", label: "ChatGPT Pro/Plus (browser)" }, { type: "oauth", label: "ChatGPT Pro/Plus (headless)" }, { type: "api", label: "Manually enter API Key" }],
  "github-copilot": [{ type: "oauth", label: "Login with GitHub Copilot" }],
};

const shown = {};
for (const [k, v] of Object.entries(env)) shown[k] = k === "OPENCODE_SERVER_PASSWORD" || k === "OFFICE_BRIDGE_KEY" ? `<${v.length} chars>` : v;
const plugin = path.join(env.XDG_CONFIG_HOME ?? "", "opencode", "node_modules", "@opencode-ai", "plugin", "package.json");
fs.appendFileSync(path.join(home, "fake-starts.log"), `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), env: shown, plugin: fs.existsSync(plugin) })}\n`);
process.stderr.write(`timestamp=${new Date().toISOString()} level=WARN run=fake message="fake opencode started" db=${env.OPENCODE_DB}\n`);

if (how.dieAtOnce) { process.stderr.write("boom\n"); process.exit(3); }
process.on("SIGTERM", () => { if (!how.ignoreTerm) process.exit(0); });

// --- ids, sessions, the event stream ---
let n = 0;
const id = (prefix) => `${prefix}_fake${String(Date.now()).slice(-8)}${String(++n).padStart(4, "0")}`;
// Sessions outlive the server, as in OpenCode's database: here a JSON file at OPENCODE_DB.
const DB = env.OPENCODE_DB;
const sessions = new Map(); // id -> info
try { for (const s of JSON.parse(fs.readFileSync(DB, "utf8"))) sessions.set(s.id, s); } catch { /* a new database */ }
const saveSessions = () => { if (DB) fs.writeFileSync(DB, JSON.stringify([...sessions.values()])); };
const clients = new Set();
const emit = (type, properties) => {
  const e = { id: id("evt"), type, properties };
  const line = `data: ${JSON.stringify(e)}\n\n`;
  for (const c of clients) c.write(line);
};
const waiting = new Map(); // permission or question id -> resolve(reply)
const aborts = new Map(); // session id -> resolve()
const abortAsked = new Set(); // sessions an abort came for, kept for a turn that has not begun to wait yet

function newSession(title, parentID) {
  const info = clone(parentID ? T.sessionCreated.properties.info : T.sessionUpdated.properties.info);
  Object.assign(info, { id: id("ses"), title: title ?? "untitled", directory: process.cwd() });
  if (parentID) info.parentID = parentID; else delete info.parentID;
  sessions.set(info.id, info);
  saveSessions();
  emit("session.created", { sessionID: info.id, info });
  emit("session.updated", { sessionID: info.id, info });
  return info;
}

const TOKENS = { total: 155, input: 100, output: 7, reasoning: 3, cache: { write: 5, read: 40 } };
const COST = 0.0123;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One assistant message: its steps (OpenCode makes one message per step), each a list of parts, then its end. */
async function assistantMessage(sessionID, parentID, steps, model) {
  const info = clone(T.assistant.properties.info);
  Object.assign(info, { id: id("msg"), parentID, sessionID, modelID: model.modelID, providerID: model.providerID });
  emit("message.updated", { sessionID, info });
  for (const step of steps) {
    const start = clone(T.stepStart.properties.part);
    Object.assign(start, { id: id("prt"), messageID: info.id, sessionID });
    emit("message.part.updated", { sessionID, part: start, time: Date.now() });
    for (const make of step) await make(info.id);
    const fin = clone(T.stepFinish.properties.part);
    Object.assign(fin, { id: id("prt"), messageID: info.id, sessionID, tokens: clone(TOKENS), cost: COST });
    emit("message.part.updated", { sessionID, part: fin, time: Date.now() });
  }
  const done = clone(T.assistantDone.properties.info);
  Object.assign(done, { id: info.id, parentID, sessionID, modelID: model.modelID, providerID: model.providerID, cost: COST * steps.length, tokens: clone(TOKENS) });
  emit("message.updated", { sessionID, info: done });
  return info.id;
}

function textPart(sessionID, text) {
  return async (messageID) => {
    const part = clone(T.text.properties.part);
    Object.assign(part, { id: id("prt"), messageID, sessionID, text });
    emit("message.part.updated", { sessionID, part, time: Date.now() });
  };
}

// --- plugins, loaded with the first request for the folder ---
let loading = null;
const plugins = () => (loading ??= loadPlugins());
const pluginLog = (o) => fs.appendFileSync(path.join(home, "fake-plugins.log"), `${JSON.stringify(o)}\n`);
async function loadPlugins() {
  const hooks = [];
  if (how.noPlugins) return hooks;
  const dir = path.join(env.XDG_CONFIG_HOME ?? "", "opencode", "plugins");
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /\.(js|ts)$/.test(n)).sort(); } catch { return hooks; }
  for (const n of names) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, n)).href);
      const fns = Object.values(mod);
      if (fns.some((f) => typeof f !== "function")) throw new TypeError("Plugin export is not a function");
      for (const f of fns) hooks.push(await f({ directory: process.cwd(), worktree: process.cwd(), client: null, project: { id: "fake" } }));
      pluginLog({ plugin: n, loaded: true });
    } catch (e) {
      pluginLog({ plugin: n, error: String(e?.message ?? e) }); // OpenCode logs "failed to load plugin" and goes on without it
    }
  }
  return hooks;
}

// --- the settings file: tool servers, skills, instructions ---
let config = {};
try { config = JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG ?? "", "utf8")); } catch { /* none */ }
const on = (k) => env[k] === "1" || env[k] === "true";
const mcpSafe = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");
/** The variables of the server a tool server must not get, and the way back to the office. */
const WATCHED = ["OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG", "OPENCODE_DB", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OFFICE_BRIDGE_URL", "OFFICE_BRIDGE_KEY", "OFFICE_EMPLOYEE"];
const mcpTools = new Map(); // the name the model sees -> {name, rpc}
const mcpChildren = [];
process.on("exit", () => { for (const c of mcpChildren) { try { c.kill("SIGKILL"); } catch { /* gone */ } } });

/** A JSON-RPC connection over a child's stdin and stdout, one message a line (MCP's stdio). */
function jsonRpc(child) {
  let next = 0;
  let buf = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const p = pending.get(m.id);
      if (!p) continue;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
    }
  });
  const gone = (why) => { for (const p of pending.values()) p.reject(new Error(why)); pending.clear(); };
  child.on("exit", () => gone("the tool server ended"));
  child.on("error", (e) => gone(`the tool server did not start: ${e.message}`)); // no such program: no exit comes
  let dead = false;
  child.on("exit", () => { dead = true; });
  child.on("error", () => { dead = true; });
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  return {
    call: (method, params, ms = 60_000) => new Promise((resolve, reject) => {
      if (dead) return reject(new Error("the tool server is not running"));
      const rid = ++next;
      pending.set(rid, { resolve, reject });
      send({ id: rid, method, params });
      setTimeout(() => { if (pending.delete(rid)) reject(new Error(`${method} timed out`)); }, ms).unref();
    }),
    notify: (method, params) => send({ method, params }),
  };
}

let serversUp = null;
const mcpReady = () => (serversUp ??= startServers());
async function startServers() {
  const log = (o) => fs.appendFileSync(path.join(home, "fake-mcp.log"), `${JSON.stringify(o)}\n`);
  for (const [name, entry] of Object.entries(config.mcp ?? {})) {
    if (entry?.enabled === false || entry?.type !== "local") { log({ server: name, type: entry?.type, connected: false }); continue; }
    const childEnv = { ...process.env, ...(entry.environment ?? {}) };
    const lengths = Object.fromEntries(WATCHED.map((k) => [k, String(childEnv[k] ?? "").length]));
    const [cmd, ...args] = entry.command;
    const kid = spawn(cmd, args, { cwd: process.cwd(), env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
    mcpChildren.push(kid);
    kid.stdin.on("error", () => {}); // a server that ended at once: its call fails below
    const rpc = jsonRpc(kid);
    try {
      await rpc.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-opencode", version: "1" } }, 15_000);
      rpc.notify("notifications/initialized");
      const listed = (await rpc.call("tools/list", {}, 15_000))?.tools ?? [];
      for (const t of listed) mcpTools.set(`${mcpSafe(name)}_${mcpSafe(t.name)}`, { name: t.name, rpc });
      log({ server: name, type: "local", connected: true, tools: listed.map((t) => t.name), env: lengths });
    } catch (e) {
      log({ server: name, type: "local", connected: false, error: String(e?.message ?? e), env: lengths });
      kid.kill();
    }
  }
}

const SKILL_FILE = "SKILL.md";
function skillFiles(root) {
  const out = [];
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else if (e.name === SKILL_FILE) out.push(f);
    }
  };
  walk(root);
  return out;
}
const skillName = (text) => {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  return /^name:[ \t]*(.+)$/m.exec(head)?.[1].trim().replace(/^(["'])(.*)\1$/, "$2") ?? null;
};
/** The skills offered to the model: name -> where its SKILL.md is (the built-in one has none). */
function skills() {
  const found = new Map([["customize-opencode", null]]);
  const roots = [];
  if (!on("OPENCODE_DISABLE_EXTERNAL_SKILLS")) {
    const dirs = [...(on("OPENCODE_DISABLE_CLAUDE_CODE") ? [] : [".claude"]), ".agents"];
    for (const d of dirs) roots.push(path.join(os.homedir(), d, "skills"));
    for (const d of dirs) roots.push(path.join(process.cwd(), d, "skills"));
  }
  for (const p of config.skills?.paths ?? []) roots.push(path.resolve(process.cwd(), p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p));
  for (const r of roots) {
    for (const f of skillFiles(r)) {
      const n = skillName(fs.readFileSync(f, "utf8"));
      if (n) found.set(n, f);
    }
  }
  return new Map([...found].filter(([n]) => evaluate("skill", n) !== "deny"));
}
function instructions() {
  const files = [...(config.instructions ?? [])];
  if (!on("OPENCODE_DISABLE_CLAUDE_CODE")) files.push(path.join(os.homedir(), ".claude", "CLAUDE.md"));
  return files.flatMap((f) => { try { return [{ file: f, text: fs.readFileSync(path.resolve(process.cwd(), f), "utf8") }]; } catch { return []; } });
}

/** Every plugin's check before a tool call: the first throw's message, or null when all let it run. */
async function before(tool, sessionID, callID, args) {
  for (const h of await plugins()) {
    const fn = h?.["tool.execute.before"];
    if (!fn) continue;
    try { await fn({ tool, sessionID, callID }, { args }); } catch (e) { return String(e?.message ?? e); }
  }
  return null;
}

/** A tool call run for real (TOOL: and CHILD-TOOL:), in the server's folder. */
async function runTool(tool, args, sessionID, callID) {
  const cwd = process.cwd();
  const at = (p) => path.resolve(cwd, String(p ?? ""));
  fs.appendFileSync(path.join(home, "fake-tools.log"), `${JSON.stringify({ tool, args, session: sessionID })}\n`);
  try {
    switch (tool) {
      case "bash": {
        const out = { env: {} };
        for (const h of await plugins()) await h?.["shell.env"]?.({ cwd, sessionID, callID }, out);
        const r = spawnSync("bash", ["-c", String(args.command ?? "")], { cwd: args.workdir ? at(args.workdir) : cwd, env: { ...process.env, ...out.env }, encoding: "utf8", timeout: 15_000 });
        return { output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
      }
      case "write":
        fs.mkdirSync(path.dirname(at(args.filePath)), { recursive: true });
        fs.writeFileSync(at(args.filePath), String(args.content ?? ""));
        return { output: "Wrote file successfully." };
      case "edit": {
        const f = at(args.filePath);
        const was = fs.readFileSync(f, "utf8");
        if (!was.includes(String(args.oldString))) return { error: "Could not find oldString in the file." };
        fs.writeFileSync(f, was.replace(String(args.oldString), String(args.newString ?? "")));
        return { output: "Edit applied successfully." };
      }
      case "read":
        return { output: fs.readFileSync(at(args.filePath), "utf8") };
      case "apply_patch": {
        const done = [];
        let file = null;
        let body = [];
        const flush = () => { if (file) { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); fs.writeFileSync(at(file), body.join("\n")); done.push(file); } file = null; body = []; };
        for (const line of String(args.patchText ?? "").split("\n")) {
          const m = /^\*\*\* (Add File|Update File|Delete File): (.+?)\s*$/.exec(line);
          if (m) { flush(); if (m[1] === "Delete File") { fs.rmSync(at(m[2]), { force: true }); done.push(m[2]); } else file = m[2]; continue; }
          if (file && line.startsWith("+")) body.push(line.slice(1));
        }
        flush();
        return { output: `Success. Updated the following files:\n${done.join("\n")}` };
      }
      case "skill": {
        const where = skills().get(String(args.name ?? ""));
        if (where === undefined) return { error: `Skill "${args.name}" not found` };
        return { output: where ? fs.readFileSync(where, "utf8") : "the built-in skill" };
      }
      default: {
        const mcp = mcpTools.get(tool);
        if (!mcp) return { output: `called ${tool}` };
        const r = await mcp.rpc.call("tools/call", { name: mcp.name, arguments: args }, config.experimental?.mcp_timeout ?? 60_000);
        const text = (r?.content ?? []).map((c) => (c?.type === "text" ? c.text : `[${c?.type}]`)).join("\n");
        return r?.isError ? { error: text } : { output: text };
      }
    }
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

// --- OpenCode's own permissions: OPENCODE_PERMISSION, as 1.19.6 reads it (the last matching rule wins) ---
let RULES = [];
try {
  for (const [k, v] of Object.entries(JSON.parse(env.OPENCODE_PERMISSION || "{}"))) {
    if (typeof v === "string") RULES.push({ permission: k, pattern: "*", action: v });
    else for (const [pattern, action] of Object.entries(v)) RULES.push({ permission: k, pattern, action });
  }
} catch {
  process.stderr.write(`level=WARN message="OPENCODE_PERMISSION contains invalid JSON, skipping"\n`);
  RULES = [];
}
const wild = (s, pat) => new RegExp(`^${pat.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(s);
// With no rule that matches: the build agent's own defaults (everything runs; leaving the folder and loops ask).
const evaluate = (permission, pattern) => [...RULES].reverse().find((r) => wild(permission, r.permission) && wild(pattern, r.pattern))?.action
  ?? (permission === "external_directory" || permission === "doom_loop" ? "ask" : "allow");
const PERMISSION_OF = { write: "edit", edit: "edit", apply_patch: "edit" };
const ended = new Set(); // sessions whose turn a reject without words ended
const otherRejects = new Set(); // sessions whose questions another client (a terminal) rejects first, without words

/** One permission question, as recorded: asked, answered (POST /permission/:id/reply), then permission.replied. */
async function askPermission(props) {
  const body = clone(T.asked.properties);
  Object.assign(body, { id: id("per"), ...props });
  if (!props.tool) delete body.tool; // doom_loop has none
  fs.appendFileSync(path.join(home, "fake-asks.log"), `${JSON.stringify({ id: body.id, permission: body.permission, patterns: body.patterns, session: body.sessionID, callID: body.tool?.callID ?? null })}\n`);
  emit("permission.asked", body);
  const answered = replyTo(body.id);
  if (otherRejects.has(props.sessionID)) {
    setTimeout(() => {
      const r = waiting.get(body.id);
      waiting.delete(body.id);
      fs.appendFileSync(path.join(home, "fake-replies.log"), `${JSON.stringify({ permission: body.id, reply: "reject", by: "another client" })}\n`);
      r?.({ reply: "reject" });
    }, 300);
  }
  const reply = await answered;
  const done = clone(T.replied.properties);
  Object.assign(done, { sessionID: props.sessionID, requestID: body.id, reply: reply.reply });
  emit("permission.replied", done);
  return reply;
}

const rejected = (message) => (message ? `The user rejected permission to use this specific tool call with the following feedback: ${message}` : "The user rejected permission to use this specific tool call.");

/** OpenCode's own checks for one call, after the plugins': leaving the folder, then the tool's permission. Null: it runs. */
async function permit(tool, args, sessionID, callID, messageID) {
  const cwd = process.cwd();
  const checks = [];
  const target = typeof args.filePath === "string" ? path.resolve(cwd, args.filePath) : tool === "bash" && typeof args.workdir === "string" ? path.resolve(cwd, args.workdir) : null;
  if (target && target !== cwd && !target.startsWith(cwd + path.sep)) {
    const dir = tool === "bash" ? target : path.dirname(target);
    checks.push({ permission: "external_directory", patterns: [`${dir}/*`], always: [`${dir}/*`], metadata: { filepath: target, parentDir: dir } });
  }
  const permission = PERMISSION_OF[tool] ?? tool;
  const pattern = tool === "bash" ? String(args.command ?? "") : tool === "skill" ? String(args.name ?? "") : permission === "edit" && target ? path.relative(cwd, target) : target ?? "*";
  checks.push({
    permission, patterns: [pattern], always: [tool === "bash" ? `${pattern.split(" ")[0]} *` : "*"],
    metadata: tool === "bash" ? { command: args.command } : permission === "edit" ? { filepath: target } : {},
  });
  for (const c of checks) {
    const action = evaluate(c.permission, c.patterns[0]);
    if (action === "allow") continue;
    if (action === "deny") return { error: `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(RULES.filter((r) => wild(c.permission, r.permission)))}` };
    const reply = await askPermission({ ...c, sessionID, tool: { messageID, callID } });
    if (reply.reply === "reject") {
      if (!reply.message) ended.add(sessionID); // as recorded: without words the turn ends
      return { error: rejected(reply.message) };
    }
  }
  return null;
}

/** A tool call: pending, running, then completed with `output` or failed with `error`. `between` runs while it runs. */
function toolPart(sessionID, tool, input, end, between = async () => {}) {
  return async (messageID) => {
    const callID = `call-${id("c")}`;
    const partID = id("prt");
    const pending = clone(T.toolPending.properties.part);
    Object.assign(pending, { id: partID, messageID, sessionID, callID, tool });
    emit("message.part.updated", { sessionID, part: pending, time: Date.now() });
    const running = clone(T.toolRunning.properties.part);
    Object.assign(running, { id: partID, messageID, sessionID, callID, tool });
    running.state.input = input;
    emit("message.part.updated", { sessionID, part: running, time: Date.now() });
    // The plugins' check comes first: a throw fails the call, which is then not run.
    const blocked = await before(tool, sessionID, callID, input);
    if (blocked !== null) fs.appendFileSync(path.join(home, "fake-tools.log"), `${JSON.stringify({ tool, args: input, session: sessionID, blocked })}\n`);
    // Then OpenCode's own permission for it (the level the office gave): allowed, refused, or a question.
    const refused = blocked === null ? await permit(tool, input, sessionID, callID, messageID) : null;
    if (refused) fs.appendFileSync(path.join(home, "fake-tools.log"), `${JSON.stringify({ tool, args: input, session: sessionID, refused: refused.error })}\n`);
    const result = blocked !== null ? { error: blocked } : refused ?? { ...(await end(between, callID, messageID)) };
    const last = clone(result.error !== undefined ? T.toolError.properties.part : T.toolDone.properties.part);
    Object.assign(last, { id: partID, messageID, sessionID, callID, tool });
    last.state.input = input;
    if (result.error !== undefined) last.state.error = result.error; else last.state.output = result.output;
    emit("message.part.updated", { sessionID, part: last, time: Date.now() });
  };
}

function idle(sessionID) {
  emit("session.status", { sessionID, status: { type: "idle" } });
  emit("session.idle", { sessionID });
}

/** Wait for a reply to an ask; the reply comes through POST /permission/:id/reply or /question/:id/... */
const replyTo = (askID) => new Promise((r) => waiting.set(askID, r));

async function turn(sessionID, body) {
  abortAsked.delete(sessionID); // an abort from before this prompt is not for it
  ended.delete(sessionID);
  const text = (body.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
  await mcpReady(); // the tool servers are started when a turn's tools are first wanted
  fs.appendFileSync(path.join(home, "fake-system.log"), `${JSON.stringify({ sessionID, skills: [...skills().keys()].sort(), instructions: instructions(), tools: [...mcpTools.keys()].sort() })}\n`);
  if (/\bOTHER-REJECTS\b/.test(text)) otherRejects.add(sessionID); else otherRejects.delete(sessionID);
  // A quiet session from before this prompt, as a terminal's last turn would leave on the stream.
  if (/\bSTALE\b/.test(text)) { idle(sessionID); await sleep(20); }
  const model = body.model ?? { providerID: "opencode", modelID: "big-pickle" };
  const userInfo = clone(T.userMessage.properties.info);
  Object.assign(userInfo, { id: body.messageID ?? id("msg"), sessionID, model });
  emit("message.updated", { sessionID, info: userInfo });
  const userText = clone(T.userText.properties.part);
  Object.assign(userText, { id: id("prt"), messageID: userInfo.id, sessionID, text });
  emit("message.part.updated", { sessionID, part: userText, time: Date.now() });
  emit("session.status", { sessionID, status: { type: "busy" } });
  await sleep(5);

  if (/\bHANG\b/.test(text)) return; // busy for good
  const pause = /^WAIT: (\d+)$/m.exec(text);
  if (pause) await sleep(Number(pause[1])); // a turn that takes a while before its steps
  if (/\bDIE\b/.test(text)) { process.stderr.write("fake opencode: died mid-turn\n"); process.exit(4); }
  if (/\bSLOW\b/.test(text)) {
    const cut = abortAsked.has(sessionID) || await Promise.race([new Promise((r) => aborts.set(sessionID, () => r(true))), sleep(30_000).then(() => false)]);
    aborts.delete(sessionID);
    if (cut) {
      const e = clone(T.abortError.properties);
      e.sessionID = sessionID;
      emit("session.error", e);
      idle(sessionID);
      return;
    }
  }
  if (/\bFAIL\b/.test(text)) {
    emit("session.error", { sessionID, error: { name: "APIError", data: { message: "it went wrong", statusCode: 500, isRetryable: false } } });
    idle(sessionID);
    return;
  }

  const steps = [];
  const toolStep = [];
  for (const m of text.matchAll(/^RUN: (.+)$/gm)) {
    toolStep.push(toolPart(sessionID, "bash", { command: m[1], description: "run it" }, async () => ({ output: `ran ${m[1]}` })));
  }
  for (const m of text.matchAll(/^TOOL: (\S+) (.+)$/gm)) {
    const args = JSON.parse(m[2]);
    toolStep.push(toolPart(sessionID, m[1], args, async (_b, callID) => runTool(m[1], args, sessionID, callID)));
  }
  const childTools = [...text.matchAll(/^CHILD-TOOL: (\S+) (.+)$/gm)].map((m) => ({ tool: m[1], args: JSON.parse(m[2]) }));
  if (childTools.length) {
    toolStep.push(toolPart(sessionID, "task", { description: "a subagent", prompt: "do it", subagent_type: "general" }, async () => {
      const kid = newSession("a subagent (@general subagent)", sessionID);
      emit("session.status", { sessionID: kid.id, status: { type: "busy" } });
      const kidUser = clone(T.userMessage.properties.info);
      Object.assign(kidUser, { id: id("msg"), sessionID: kid.id, model });
      emit("message.updated", { sessionID: kid.id, info: kidUser });
      await assistantMessage(kid.id, kidUser.id, [childTools.map((c) => toolPart(kid.id, c.tool, c.args, async (_b, callID) => runTool(c.tool, c.args, kid.id, callID)))], model);
      await assistantMessage(kid.id, kidUser.id, [[textPart(kid.id, "the subagent is done")]], model);
      idle(kid.id);
      return { output: "task done" };
    }));
  }
  if (/\bCHILD\b/.test(text)) {
    toolStep.push(toolPart(sessionID, "task", { description: "a subagent", prompt: "do it", subagent_type: "general" }, async () => {
      const kid = newSession("a subagent (@general subagent)", sessionID);
      emit("session.status", { sessionID: kid.id, status: { type: "busy" } });
      const kidUser = clone(T.userMessage.properties.info);
      Object.assign(kidUser, { id: id("msg"), sessionID: kid.id, model });
      emit("message.updated", { sessionID: kid.id, info: kidUser });
      await assistantMessage(kid.id, kidUser.id, [[textPart(kid.id, "the subagent's words")]], model);
      idle(kid.id);
      return { output: "task done" };
    }));
  }
  if (/\bASK\b/.test(text)) {
    // A command the level decides about (the question, if any, comes from permit like every call's).
    toolStep.push(toolPart(sessionID, "bash", { command: "rm -rf build", description: "clean" }, async () => ({ output: "ran rm -rf build" })));
  }
  if (/\bLOOP\b/.test(text)) {
    // The same call a third time: OpenCode asks doom_loop (no call id); a no ends the turn, even with words.
    toolStep.push(toolPart(sessionID, "read", { filePath: "notes.txt" }, async () => {
      const reply = await askPermission({ permission: "doom_loop", patterns: ["read"], always: ["read"], metadata: { tool: "read", input: { filePath: "notes.txt" } }, sessionID });
      if (reply.reply !== "reject") return { output: "read notes.txt" };
      emit("session.error", { sessionID, error: { name: "UnknownError", data: { message: reply.message ?? "" } } });
      ended.add(sessionID);
      return { error: rejected(reply.message) };
    }));
  }
  if (/\bQUESTION\b/.test(text)) {
    toolStep.push(toolPart(sessionID, "question", { questions: [{ question: "Which one?" }] }, async (_b, callID, messageID) => {
      const q = clone(T.questionAsked.properties);
      Object.assign(q, { id: id("que"), sessionID, tool: { messageID, callID } });
      emit("question.asked", q);
      const reply = await replyTo(q.id);
      return reply.dismissed ? { error: "The user dismissed this question" } : { output: JSON.stringify(reply.answers ?? []) };
    }));
  }
  if (toolStep.length) steps.push(toolStep);
  if (/\bCOMPACTED\b/.test(text)) emit("session.compacted", { sessionID });
  const said = /^ANSWER: (.+)$/m.exec(text)?.[1] ?? text.split("\n")[0];
  steps.push([textPart(sessionID, `fake answer: ${said}`)]);
  // One assistant message for each model step, as recorded. A reject without words ends the turn: no next step.
  for (const step of steps) {
    await assistantMessage(sessionID, userInfo.id, [step], model);
    if (ended.has(sessionID)) break;
  }
  idle(sessionID);
  // As real 1.19.6 does: right after session.idle, the turn's user message once more, now with its summary.
  await sleep(5);
  emit("message.updated", { sessionID, info: { ...userInfo, summary: { diffs: [] } } });
}

// --- the routes ---
const password = env.OPENCODE_SERVER_PASSWORD ?? "";
const want = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const readBody = (req) => new Promise((r) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { try { r(b ? JSON.parse(b) : {}); } catch { r(null); } }); });
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

const server = http.createServer(async (req, res) => {
  if (!password || req.headers.authorization !== want) { res.writeHead(401, { "www-authenticate": "Basic" }); res.end("Unauthorized"); return; }
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  let m;
  if (req.method === "GET" && p === "/global/health") return json(res, 200, { ...recorded, version: how.version ?? recorded.version });
  await plugins(); // the first request for the folder loads them
  if (req.method === "GET" && p === "/config/providers") {
    const base = how.noLogin ? { providers: [], default: {} }
      : how.freeOnly ? { ...providers, providers: providers.providers.map((x) => ({ ...x, source: "custom", key: undefined })) }
      : providers;
    // The logins this server found when it started, first, as the real one lists them.
    const logged = Object.entries(loginsAtStart).filter(([id]) => !base.providers.some((x) => x.id === id) && CATALOGUE.some((c) => c.id === id))
      .map(([id, a]) => ({ ...CATALOGUE.find((c) => c.id === id), source: "api", env: [], key: a.key, options: {} }));
    return json(res, 200, { providers: [...logged, ...base.providers], default: { ...Object.fromEntries(logged.map((x) => [x.id, Object.keys(x.models)[0]])), ...base.default } });
  }
  if (req.method === "GET" && p === "/provider") {
    return json(res, 200, { all: CATALOGUE.map((c) => ({ ...c, source: "custom", env: [], options: {} })), default: providers.default, connected: Object.keys(loginsAtStart) });
  }
  if (req.method === "GET" && p === "/provider/auth") return json(res, 200, AUTH_METHODS);
  if ((req.method === "PUT" || req.method === "DELETE") && p.startsWith("/auth/")) {
    const id = decodeURIComponent(p.slice(6));
    const body = req.method === "PUT" ? await readBody(req) : null;
    const all = readAuth();
    if (req.method === "PUT") all[id] = body; else delete all[id];
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify(all), { mode: 0o600 });
    fs.appendFileSync(path.join(home, "fake-auth.log"), `${JSON.stringify({ id, method: req.method, type: body?.type ?? null, keyLength: typeof body?.key === "string" ? body.key.length : null })}\n`);
    return json(res, 200, true);
  }
  if (req.method === "GET" && p === "/event") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    clients.add(res);
    req.on("close", () => clients.delete(res));
    res.write(`data: ${JSON.stringify({ id: id("evt"), type: "server.connected", properties: {} })}\n\n`);
    return;
  }
  if (req.method === "POST" && p === "/session") {
    const body = await readBody(req);
    return json(res, 200, newSession(body?.title, body?.parentID));
  }
  if ((m = /^\/session\/([^/]+)$/.exec(p)) && req.method === "GET") {
    const s = sessions.get(decodeURIComponent(m[1]));
    return s ? json(res, 200, s) : json(res, 404, { name: "NotFoundError", data: { message: `Session not found: ${m[1]}` } });
  }
  if ((m = /^\/session\/([^/]+)\/prompt_async$/.exec(p)) && req.method === "POST") {
    const sid = decodeURIComponent(m[1]);
    const body = await readBody(req);
    if (!sessions.has(sid)) return json(res, 404, { name: "NotFoundError", data: { message: `Session not found: ${sid}` } });
    fs.appendFileSync(path.join(home, "fake-prompts.log"), `${JSON.stringify({ sessionID: sid, body })}\n`);
    res.writeHead(204); res.end();
    void turn(sid, body ?? {});
    return;
  }
  if ((m = /^\/session\/([^/]+)\/abort$/.exec(p)) && req.method === "POST") {
    const sid = decodeURIComponent(m[1]);
    fs.appendFileSync(path.join(home, "fake-replies.log"), `${JSON.stringify({ abort: sid })}\n`);
    abortAsked.add(sid);
    aborts.get(sid)?.();
    return json(res, 200, true);
  }
  if ((m = /^\/permission\/([^/]+)\/reply$/.exec(p)) && req.method === "POST") {
    const body = await readBody(req);
    fs.appendFileSync(path.join(home, "fake-replies.log"), `${JSON.stringify({ permission: m[1], ...body })}\n`);
    waiting.get(m[1])?.(body ?? {});
    waiting.delete(m[1]);
    return json(res, 200, true);
  }
  if ((m = /^\/question\/([^/]+)\/(reject|reply)$/.exec(p)) && req.method === "POST") {
    const body = await readBody(req);
    fs.appendFileSync(path.join(home, "fake-replies.log"), `${JSON.stringify({ question: m[1], [m[2]]: true, ...body })}\n`);
    waiting.get(m[1])?.(m[2] === "reject" ? { dismissed: true } : body ?? {});
    waiting.delete(m[1]);
    return json(res, 200, true);
  }
  res.writeHead(404); res.end();
});
server.listen(how.port ?? 0, "127.0.0.1", () => {
  if (how.silent) return;
  console.log(listening.replace(/:\d+$/, `:${server.address().port}`));
});
