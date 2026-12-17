// Trial driver: one turn against a running opencode serve, recording /event.
// node drive.mjs NAME --prompt TEXT [--session ID] [--policy once|always|reject|reject-msg|none]
//   [--msgid ID] [--agent A] [--model p/m] [--timeout S] [--abort-after S] [--port N] [--new]
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const T = process.env.T;
const a = process.argv.slice(2); const name = a[0];
const opt = (k, d) => { const i = a.indexOf("--" + k); return i < 0 ? d : (a[i + 1] ?? true); };
const port = opt("port", readFileSync(`${T}/port`, "utf8").trim());
const base = `http://127.0.0.1:${port}`;
const auth = "Basic " + Buffer.from("opencode:" + readFileSync(`${T}/pw`, "utf8").trim()).toString("base64");
const H = { authorization: auth, "content-type": "application/json" };
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
};
const rec = `${T}/rec/${name}.events.jsonl`; writeFileSync(rec, "");
const policies = String(opt("policy", "none")).split(","); let pi = 0; const nextPolicy = () => policies[Math.min(pi++, policies.length - 1)];
let sid = opt("session", null);
if (!sid || a.includes("--new")) {
  const s = await api("POST", "/session", { title: name });
  sid = s.json.id; console.log("session", s.status, sid);
}
writeFileSync(`${T}/last-session`, sid);
const ctl = new AbortController();
const ev = await fetch(base + "/event", { headers: { authorization: auth }, signal: ctl.signal });
let done; const finished = new Promise((r) => (done = r));
const asked = []; let sawBusy = false;
(async () => {
  const dec = new TextDecoder(); let buf = "";
  try {
    for await (const chunk of ev.body) {
      buf += dec.decode(chunk, { stream: true });
      let i; while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (!data) continue; appendFileSync(rec, data + "\n");
        let e; try { e = JSON.parse(data); } catch { continue; }
        const p = e.properties ?? {};
        if (e.type === "permission.asked") {
          asked.push(e); console.log("ASKED", JSON.stringify({ permission: p.permission, patterns: p.patterns, always: p.always, metadata: p.metadata }).slice(0, 400));
          const policy = nextPolicy(); if (policy !== "none") {
            const body = policy === "reject-msg" ? { reply: "reject", message: "The owner said no: do not do that; say REJECTED-SEEN and stop." } : { reply: policy };
            const r = await api("POST", `/permission/${p.id}/reply`, body); console.log("replied", policy, r.status, JSON.stringify(r.json).slice(0, 200));
          }
        }
        if (e.type === "question.asked") {
          console.log("QUESTION", JSON.stringify(p).slice(0, 400));
          const r = await api("POST", `/question/${p.id}/reject`); console.log("question rejected", r.status, JSON.stringify(r.json).slice(0, 200));
        }
        if (e.type === "session.status" && p.sessionID === sid) { if (p.status?.type === "busy") sawBusy = true; if (p.status?.type === "idle" && sawBusy) done("idle"); }
        if (e.type === "session.idle" && p.sessionID === sid && sawBusy) done("session.idle");
        if (e.type === "session.error" && (!p.sessionID || p.sessionID === sid)) console.log("SESSION.ERROR", JSON.stringify(p).slice(0, 400));
      }
    }
  } catch (err) { if (err.name !== "AbortError") console.log("event stream error", err.message); }
})();
const body = { parts: [{ type: "text", text: opt("prompt", "Say hi.") }] };
if (opt("msgid")) body.messageID = opt("msgid");
if (opt("agent")) body.agent = opt("agent");
if (opt("model")) { const [providerID, ...m] = opt("model").split("/"); body.model = { providerID, modelID: m.join("/") }; }
const t0 = Date.now();
const pr = await api("POST", `/session/${sid}/prompt_async`, body);
console.log("prompt_async", pr.status, typeof pr.json === "string" ? pr.json.slice(0, 300) : JSON.stringify(pr.json).slice(0, 300));
const ab = opt("abort-after"); if (ab) setTimeout(async () => { const r = await api("POST", `/session/${sid}/abort`); console.log("abort", r.status, JSON.stringify(r.json)); }, Number(ab) * 1000);
const how = await Promise.race([finished, new Promise((r) => setTimeout(() => r("TIMEOUT"), Number(opt("timeout", 180)) * 1000))]);
console.log("ended:", how, ((Date.now() - t0) / 1000).toFixed(1) + "s");
const msgs = await api("GET", `/session/${sid}/message`);
writeFileSync(`${T}/rec/${name}.messages.json`, JSON.stringify(msgs.json, null, 1));
for (const m of msgs.json.slice(-6)) {
  const i = m.info;
  if (i.role === "assistant") console.log(`[assistant ${i.id} ${i.providerID}/${i.modelID} finish=${i.finish} err=${i.error ? JSON.stringify(i.error).slice(0, 200) : ""} tokens=${JSON.stringify(i.tokens)} cost=${i.cost}]`);
  else console.log(`[user ${i.id}]`);
  for (const p of m.parts) {
    if (p.type === "text") console.log("  text:", p.text.slice(0, 300).replace(/\n/g, " "));
    if (p.type === "tool") console.log("  tool:", p.tool, p.state.status, JSON.stringify(p.state.input).slice(0, 160), "->", String(p.state.error ?? p.state.output ?? "").slice(0, 200).replace(/\n/g, " "));
    if (p.type === "step-finish") console.log("  step-finish", p.reason);
  }
}
ctl.abort(); process.exit(0);
