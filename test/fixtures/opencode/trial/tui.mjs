// Trial: opencode attach in a pty, viewing an office session; a typed turn; a permission answered in the TUI.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
const req = createRequire(`${process.env.OFFICE_REPO ?? process.cwd()}/package.json`);
const pty = req("@lydell/node-pty"); const { Terminal } = req("@xterm/headless");
const T = process.env.T; const port = readFileSync(`${T}/port`, "utf8").trim(); const pw = readFileSync(`${T}/pw`, "utf8").trim();
const base = `http://127.0.0.1:${port}`; const auth = "Basic " + Buffer.from("opencode:" + pw).toString("base64");
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { authorization: auth, "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rec = `${T}/rec/t14-tui.events.jsonl`; writeFileSync(rec, "");
const events = [];
const ctl = new AbortController();
(async () => { const ev = await fetch(base + "/event", { headers: { authorization: auth }, signal: ctl.signal }); const dec = new TextDecoder(); let buf = "";
  try { for await (const c of ev.body) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const blk = buf.slice(0, i); buf = buf.slice(i + 2); const d = blk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""); if (!d) continue; appendFileSync(rec, d + "\n"); try { events.push(JSON.parse(d)); } catch {} } } } catch {} })();
const idleCount = (sid) => events.filter((e) => e.type === "session.idle" && e.properties.sessionID === sid).length;
const waitIdle = async (sid, n, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (idleCount(sid) >= n) return true; await wait(200); } return false; };
const setStub = (steps, n = 0) => { writeFileSync(`${T}/stub-script.json`, JSON.stringify(steps)); writeFileSync(`${T}/stub-n`, String(n)); };
// 1. an office session with one office turn on the stand-in model
setStub([{ text: "STUB: office turn one" }]);
const s = await api("POST", "/session", { title: "tui trial" }); const sid = s.id; writeFileSync(`${T}/last-session`, sid);
await api("POST", `/session/${sid}/prompt_async`, { parts: [{ type: "text", text: "office turn one" }], model: { providerID: "stub", modelID: "plain-stub" } });
console.log("office turn 1 idle:", await waitIdle(sid, 1, 20000));
// 2. attach the TUI
const term = new Terminal({ cols: 120, rows: 36, allowProposedApi: true });
const env = { ...process.env, OPENCODE_SERVER_PASSWORD: pw, TERM: "xterm-256color" };
const p = pty.spawn("opencode", ["attach", base, "--session", sid, "--dir", `${T}/work`], { name: "xterm-256color", cols: 120, rows: 36, cwd: `${T}/work`, env });
p.onData((d) => term.write(d));
const screen = () => { const b = term.buffer.active; const out = []; for (let y = 0; y < term.rows; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? ""); return out.join("\n"); };
const snap = (name) => { writeFileSync(`${T}/rec/tui-${name}.txt`, screen()); console.log(`--- snap ${name}: ${screen().split("\n").filter((l) => l.trim()).length} lines; has office turn: ${screen().includes("office turn one")}`); };
await wait(8000); snap("attached");
// 3. a typed turn in the TUI
setStub([{ text: "STUB: typed reply" }]);
for (const ch of "typed hello from tui") { p.write(ch); await wait(15); }
await wait(300); p.write("\r");
console.log("typed turn idle:", await waitIdle(sid, 2, 30000)); await wait(1000); snap("typed");
// 4. an office turn while attached, asking a permission; answer it in the TUI
setStub([{ tool: { name: "bash", args: { command: `echo tui-perm > ${T}/work/TUIPERM.txt`, description: "tui perm" } } }, { text: "STUB: after tui perm" }]);
await api("POST", `/session/${sid}/prompt_async`, { parts: [{ type: "text", text: "office turn two" }], model: { providerID: "stub", modelID: "plain-stub" } });
let t0 = Date.now(); while (Date.now() - t0 < 15000 && !events.some((e) => e.type === "permission.asked")) await wait(200);
await wait(1500); snap("perm-dialog");
p.write("\r"); // Enter on the dialog's default choice
console.log("office turn 2 idle:", await waitIdle(sid, 3, 20000)); await wait(1000); snap("after-perm");
console.log("permission.replied:", JSON.stringify(events.filter((e) => e.type === "permission.replied").map((e) => e.properties)));
console.log("TUIPERM.txt exists:", existsSync(`${T}/work/TUIPERM.txt`));
const users = events.filter((e) => e.type === "message.updated" && e.properties.info.role === "user").map((e) => e.properties.info);
console.log("user messages:", JSON.stringify(users.map((u) => ({ id: u.id, model: u.model, agent: u.agent })).filter((v, i, a) => a.findIndex((x) => x.id === v.id) === i)));
p.kill(); ctl.abort(); await wait(300); process.exit(0);
