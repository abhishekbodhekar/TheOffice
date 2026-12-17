// Scripted OpenAI-compatible chat model for the trial. Each request takes the next step of
// $T/stub-script.json: {"tool": {"name", "args"}} or {"text"}. Requests are logged to stub.log.
import { createServer } from "node:http";
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
const T = process.env.T; let n = 0;
createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    let j = {}; try { j = JSON.parse(body); } catch {}
    const script = JSON.parse(readFileSync(`${T}/stub-script.json`, "utf8"));
    n = Number(readFileSync(`${T}/stub-n`, "utf8")); const step = script[n] ?? { text: "STUB-END" }; n++; writeFileSync(`${T}/stub-n`, String(n));
    const last = (j.messages ?? []).slice(-1)[0];
    appendFileSync(`${T}/stub.log`, JSON.stringify({ url: req.url, n, model: j.model, sys: ["ORCHID", "PINEAPPLE", "MANGO", "trial-skill", "off-skill", "customize-opencode"].filter((k) => JSON.stringify((j.messages ?? []).filter((m) => m.role === "system")).includes(k)), tools: (j.tools ?? []).map((t) => t.function?.name), last }) + "\n");
    if (!req.url.endsWith("/chat/completions")) { res.writeHead(404); return res.end("{}"); }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const id = "chatcmpl-stub" + n, base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: j.model };
    const send = (o) => res.write("data: " + JSON.stringify({ ...base, ...o }) + "\n\n");
    if (step.tool || step.tools) {
      const calls = step.tools ?? [step.tool];
      calls.forEach((c, k) => send({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: k, id: "call_" + n + "_" + k, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] }, finish_reason: null }] }));
      send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    } else {
      send({ choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    }
    res.write("data: [DONE]\n\n"); res.end();
  });
}).listen(Number(process.env.STUB_PORT), "127.0.0.1", () => writeFileSync(`${T}/stub.ready`, "1"));
