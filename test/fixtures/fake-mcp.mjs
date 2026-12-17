#!/usr/bin/env node
// A tiny outside tool server for tests (MCP over stdio, one JSON message a line). Tools: `echo {text}`, which
// answers "echo: <text>", and names the variable FAKE_MCP_WORD if its environment has one (as a server's key would
// come); `wait {ms}`, which answers "waited" after that long (a call that takes a while). When FAKE_MCP_LOG is set, it appends one line there at start: for each variable a tool server must not
// get, the length it has here (0: blank or absent), and OFFICE_EMPLOYEE's, which is not blanked: it shows the
// server's environment did reach this one. Never a value.
import fs from "node:fs";

const WATCHED = ["OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG", "OPENCODE_DB", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OFFICE_BRIDGE_URL", "OFFICE_BRIDGE_KEY", "OFFICE_EMPLOYEE"];
if (process.env.FAKE_MCP_LOG) {
  fs.appendFileSync(process.env.FAKE_MCP_LOG, `${JSON.stringify({ pid: process.pid, env: Object.fromEntries(WATCHED.map((k) => [k, (process.env[k] ?? "").length])) })}\n`);
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
function answer(m) {
  if (m.method === "initialize") return { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1" } };
  if (m.method === "ping") return {};
  if (m.method === "tools/list") {
    return {
      tools: [
        { name: "echo", description: "Says the text back.", inputSchema: { type: "object", properties: { text: { type: "string", description: "What to say" } }, required: ["text"] } },
        { name: "wait", description: "Answers after a while.", inputSchema: { type: "object", properties: { ms: { type: "number", description: "How long" } }, required: ["ms"] } },
      ],
    };
  }
  if (m.method === "tools/call" && m.params?.name === "wait") {
    return new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "waited" }] }), Number(m.params?.arguments?.ms ?? 0)));
  }
  if (m.method === "tools/call" && m.params?.name === "echo") {
    const word = process.env.FAKE_MCP_WORD ? ` (word: ${process.env.FAKE_MCP_WORD})` : "";
    return { content: [{ type: "text", text: `echo: ${m.params?.arguments?.text ?? ""}${word}` }] };
  }
  if (m.method === "resources/list") return { resources: [] };
  if (m.method === "prompts/list") return { prompts: [] };
  throw Object.assign(new Error(`unknown method: ${m.method}`), { code: -32601 });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.id === null) continue;
    Promise.resolve().then(() => answer(m)).then(
      (result) => send({ id: m.id, result }),
      (e) => send({ id: m.id, error: { code: e.code ?? -32603, message: String(e.message) } }),
    );
  }
});
process.stdin.on("end", () => process.exit(0));
