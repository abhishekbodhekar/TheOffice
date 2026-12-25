// A stand-in for the Claude Code terminal program, for tests: it takes typed prompts, calls the hooks and
// the tool server it was started with, and writes a transcript, the way the real one does.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
let sessionId = arg("--resume") ?? arg("--session-id");
const settings = JSON.parse(arg("--settings") ?? "{}");
// The tool servers come as a file, as the office gives them.
const servers = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers ?? {};
const mcp = servers.office;
const fileOf = () => path.join(process.env.CLAUDE_CONFIG_DIR, "projects", process.env.CLAUDE_CODE_PROJECT_DIR_NAME, `${sessionId}.jsonl`);
fs.mkdirSync(path.dirname(fileOf()), { recursive: true });
const line = (o) => fs.appendFileSync(fileOf(), `${JSON.stringify(o)}\n`);
let n = 0;
// The permission mode, named in every hook as the real one does. "/mode <name>" stands in for Shift+Tab.
let mode = argv.includes("--dangerously-skip-permissions") ? "bypassPermissions" : arg("--permission-mode") ?? "default";

function hook(name, extra = {}) {
  const cmd = settings.hooks?.[name]?.[0]?.hooks?.[0]?.command;
  if (!cmd) return null;
  const r = spawnSync("sh", ["-c", cmd], { input: JSON.stringify({ hook_event_name: name, session_id: sessionId, permission_mode: mode, ...extra }), encoding: "utf8" });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

function tool(name, args) {
  return new Promise((resolve) => {
    const p = spawn(mcp.command, mcp.args, { env: { ...process.env, ...mcp.env }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => {
      out += d;
      const answers = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const listed = answers.find((a) => a.id === 2);
      const called = answers.find((a) => a.id === 3);
      if (listed && called) { p.kill(); resolve({ names: listed.result.tools.map((t) => t.name), result: called.result }); }
    });
    for (const m of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } },
    ]) p.stdin.write(`${JSON.stringify(m)}\n`);
  });
}

async function prompt(text) {
  if (text.startsWith("/compact")) {
    hook("PreCompact");
    process.stdout.write("Compacting…\r\n");
    hook("PostCompact");
    setTimeout(() => line({ type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 5000, postTokens: 400 } }), 600);
    return;
  }
  // /model answers with one line and no reply, as Claude Code does.
  if (text.startsWith("/model ")) { line({ type: "user", message: { role: "user", content: `<local-command-stdout>Set model to \`${text.slice(7).trim()}\` and saved as your default for new sessions</local-command-stdout>` } }); return; }
  // /redraw draws a line over again in place, as Claude Code's spinner does; /size says the terminal's size.
  if (text.startsWith("/redraw")) { process.stdout.write("spinner 1\x1b[1G\x1b[2Kspinner 2\x1b[1G\x1b[2Kdone ⏺ ok\r\n> "); return; }
  if (text.startsWith("/size")) { process.stdout.write(`size ${process.stdout.columns}x${process.stdout.rows}\r\n> `); return; }
  if (text.startsWith("/mode ")) { mode = text.slice(6).trim(); return; }
  // /clear begins another session at once; its transcript is written with its first prompt, as in the real one.
  if (text.startsWith("/clear")) { sessionId = crypto.randomUUID(); hook("SessionStart", { source: "clear" }); return; }
  hook("UserPromptSubmit", { prompt: text });
  line({ type: "user", message: { role: "user", content: text } });
  const model = /MODEL (\S+)/.exec(text)?.[1];
  const reply = (blocks) => line({ type: "assistant", message: { id: `msg-${++n}`, ...(model ? { model } : {}), content: blocks, usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } });
  let said = `echo: ${text.slice(0, 60)}`;
  if (/SOURCES/.test(text)) said = `sources: ${arg("--setting-sources")} hooks-off: ${settings.disableAllHooks}`;
  if (/SERVERS/.test(text)) said = `servers: ${Object.keys(servers).sort().join(",")} key=${servers.docs?.env?.DOCS_KEY ?? ""}`;
  if (/KEYED/.test(text)) {
    // The owner answers Claude Code's own prompt in the terminal, pressing a key (Ctrl+G here) once the office has
    // the question too. KEYED: the hook is then stopped, as Claude Code may stop a hook it no longer waits for.
    // KEYED-KEPT: the hook is left running and the turn just goes on. KEYED-RAN: see below.
    const cmd = settings.hooks.PermissionRequest[0].hooks[0].command;
    const p = spawn("sh", ["-c", cmd], { stdio: ["pipe", "ignore", "ignore"], detached: true });
    p.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: sessionId, permission_mode: mode, tool_name: "Bash", tool_input: { command: "docker ps" } }));
    await new Promise((r) => { answered = r; });
    if (/RAN/.test(text)) {
      // KEYED-RAN: a yes in the terminal, as the real one does it: the hook is left running and the call runs.
      // Each further Ctrl+G goes one step on: another call ends, then the asked one (with a field more), then the turn.
      hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
      await new Promise((r) => { answered = r; });
      hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "docker ps", description: "List containers" } });
      await new Promise((r) => { answered = r; });
    } else if (!/KEPT/.test(text)) { try { process.kill(-p.pid); } catch { p.kill(); } }
    said = "permission: answered in the terminal";
  } else if (/PERMISSION/.test(text)) {
    const d = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "docker ps" } });
    said = `permission: ${d?.hookSpecificOutput?.decision?.behavior}`;
  }
  if (/TOOL/.test(text)) {
    reply([{ type: "tool_use", id: "tu-1", name: "mcp__office__task_update", input: { title: "From the terminal" } }]);
    const r = await tool("task_update", { title: "From the terminal", status: "doing" });
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: r.result.content, is_error: r.result.isError }] } });
    said = `tools: ${r.names.length}`;
  }
  // LATE: the reply's transcript line is written 200 ms after the Stop hook, as the real one does (seen on 2.1.326
  // and 2.1.358). Otherwise it is written first.
  const late = /LATE/.test(text);
  if (!late) reply([{ type: "text", text: said }]);
  // The reply goes above the box: the box (its rule and its one row) is wiped, the reply written, the box drawn under it.
  process.stdout.write(`\r\x1b[2K\x1b[1A\x1b[2K${said}\r\n`);
  box();
  hook("Stop", { last_assistant_message: said });
  if (late) { await new Promise((r) => setTimeout(r, 200)); reply([{ type: "text", text: said }]); }
}

// The input box, drawn as the real one is: a rule, then ❯ and what is typed, or a dim hint when it is empty.
// Ctrl+S puts what is typed aside, or brings it back into an empty box; a prompt taken brings it back too.
// Text with NOSTASH in it is not put aside, as if Ctrl+S did something else.
let stash = null;
let buf = "";
const typed = () => (buf ? buf.replace(/\n/g, " ⏎ ") : "\x1b[2mTry something\x1b[22m");
const box = () => process.stdout.write(`${"─".repeat(40)}\r\n❯ ${typed()}`);
const redraw = () => process.stdout.write(`\r\x1b[2K❯ ${typed()}`);
process.stdout.write("Fake Claude Code\r\n");
box();
hook("SessionStart", { source: arg("--resume") ? "resume" : "startup" });
process.stdin.setRawMode?.(true);
process.stdin.setEncoding("utf8");
let answered = null;
let chain = Promise.resolve();
// /panel opens a picker in the box's place, as /model or /usage do: it takes the keys, and Esc closes it.
// /stuckpanel opens one that Esc does not close. Neither is a prompt. With --esc-log FILE, each Esc adds a line there.
let panel = null;
process.stdin.on("data", (d) => {
  if (/^\x1b[[O]./.test(d)) return; // an arrow or other key sequence: moves in a picker, nothing here
  for (const ch of d) {
    if (ch === "\x1b") {
      if (arg("--esc-log")) fs.appendFileSync(arg("--esc-log"), `esc ${panel ?? "box"}\n`);
      if (panel === "/panel") { panel = null; process.stdout.write("\r\x1b[2K  ⎿  Picker dismissed\r\n"); box(); }
      continue;
    }
    if (ch === "\x03") process.exit(0);
    if (panel) continue;
    if (ch === "\r") {
      const text = buf.trim();
      buf = "";
      if (text === "/panel" || text === "/stuckpanel") {
        // The box goes: its rule and row are wiped, and the picker is drawn there.
        panel = text;
        process.stdout.write("\r\x1b[2K\x1b[1A\x1b[2K  Select something\r\n  ❯ 1. One\r\n  Esc to cancel");
        continue;
      }
      if (text) {
        // The prompt taken goes up the screen and a new box is drawn under it, as in the real one.
        chain = chain.then(() => prompt(text));
        if (stash !== null) { buf = stash; stash = null; }
        // As in the real one, the prompt stays above with no rule over it (seen on 2.1.326). A long prompt has
        // wrapped over many rows, so the screen is cleared and the prompt shown short.
        process.stdout.write(`\x1b[H\x1b[2J❯ ${text.slice(0, 30)}\r\n`);
        box();
      } else redraw();
    }
    else if (ch === "\x13") { if (buf.includes("NOSTASH")) { /* kept */ } else if (buf.trim()) { stash = buf; buf = ""; } else if (stash !== null) { buf = stash; stash = null; } redraw(); }
    else if (ch === "\x7f") { buf = buf.slice(0, -1); redraw(); }
    else if (ch === "\x03") process.exit(0);
    else if (ch === "\x07") { answered?.(); answered = null; }
    else { buf += ch; redraw(); }
  }
});
