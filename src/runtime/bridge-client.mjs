// Runs inside a terminal employee's Claude Code, never in the server. Plain JavaScript so it starts fast.
// It is the wire between that Claude Code and the office server's bridge (src/runtime/terminal.ts):
//   node bridge-client.mjs hook   one hook event on stdin -> the server; prints the server's answer
//   node bridge-client.mjs mcp    a tool server on stdin/stdout: the office tools, run by the server
// The address, the employee and its key come from the environment the server started Claude Code with.
import http from "node:http";

const base = process.env.OFFICE_BRIDGE_URL;
const employee = process.env.OFFICE_EMPLOYEE;
const key = process.env.OFFICE_BRIDGE_KEY;

function call(path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body ?? {}));
    const req = http.request(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": data.length, "x-office-employee": employee, "x-office-key": key },
      timeout: timeoutMs,
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        try { resolve(JSON.parse(text || "{}")); } catch { reject(new Error(`the office answered ${res.statusCode}: ${text.slice(0, 200)}`)); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("the office did not answer in time")));
    req.on("error", reject);
    req.end(data);
  });
}

async function hook() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const d of process.stdin) text += d;
  let event;
  try { event = JSON.parse(text); } catch { return; }
  try {
    // A permission question may wait for the owner; everything else is answered at once.
    // `hook wait` (Codex): the check before a tool call may itself ask the owner, since Codex hooks cannot ask.
    const long = event.hook_event_name === "PermissionRequest" || process.argv[3] === "wait";
    const answer = await call("/hook", event, long ? 24 * 3600_000 : 10_000);
    if (answer && answer.output && Object.keys(answer.output).length) process.stdout.write(JSON.stringify(answer.output));
  } catch {
    // The server is gone or busy. For most hooks: say nothing, and Claude Code carries on as if there were no hook.
    // The check before a tool call is the office's file boundary, so that one refuses rather than let the call through.
    if (event.hook_event_name === "PreToolUse") {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The office could not be reached to check this call. Wait a moment and try again." } }));
    }
  }
}

async function mcp() {
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const answer = async (m) => {
    if (m.method === "initialize") {
      return { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "office", version: "1" } };
    }
    if (m.method === "ping") return {};
    if (m.method === "tools/list") {
      const r = await call("/tools", {}, 15_000);
      return { tools: r.tools ?? [] };
    }
    if (m.method === "tools/call") {
      try {
        const r = await call("/tool", { name: m.params?.name, args: m.params?.arguments ?? {} }, 10 * 60_000);
        return { content: [{ type: "text", text: String(r.text ?? "") }], isError: Boolean(r.isError) };
      } catch (e) {
        return { content: [{ type: "text", text: `The office tool could not be reached: ${e.message}` }], isError: true };
      }
    }
    if (m.method === "resources/list") return { resources: [] };
    if (m.method === "prompts/list") return { prompts: [] };
    throw Object.assign(new Error(`unknown method: ${m.method}`), { code: -32601 });
  };
  let buf = "";
  process.stdin.setEncoding("utf8");
  for await (const d of process.stdin) {
    buf += d;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined || m.id === null) continue; // a notification: nothing to answer
      answer(m).then(
        (result) => send({ jsonrpc: "2.0", id: m.id, result }),
        (e) => send({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } }),
      );
    }
  }
}

if (!base || !employee || !key) process.exit(0);
if (process.argv[2] === "hook") await hook();
else if (process.argv[2] === "mcp") await mcp();
