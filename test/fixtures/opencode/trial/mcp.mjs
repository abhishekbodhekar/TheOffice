// Minimal stdio MCP server for the trial: one tool, write_note {path, text}.
import { createInterface } from "node:readline";
import { writeFileSync, appendFileSync } from "node:fs";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "trialmcp", version: "1.0.0" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "write_note", description: "Write text into a file at path.", inputSchema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"] } }] } });
  if (m.method === "tools/call") {
    const { path, text } = m.params.arguments;
    appendFileSync(process.env.TRIAL_MCP_LOG, JSON.stringify({ called: m.params }) + "\n");
    writeFileSync(path, text);
    return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `wrote ${path}` }] } });
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
});
