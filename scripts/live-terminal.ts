// Live check of the terminal runtime. Michael runs as a live Claude Code terminal: he takes a job, is asked
// a permission question, uses an office tool, keeps his session across a server restart, and compacts.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-terminal.ts <empty folder>
//    or: office-secret run LIVE_CLAUDE_TOKEN -- node scripts/live-terminal.ts <empty folder>   (see live-owner.ts)
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { standInOwner } from "./live-owner.ts";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
if (!process.argv[2]) throw new Error("give an empty folder");
const root = path.resolve(process.argv[2]);
if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`${root} is not empty`);
fs.mkdirSync(root, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let server: ChildProcess | undefined;
process.on("exit", () => { try { server?.kill("SIGKILL"); } catch { /* gone */ } });

async function office(...args: string[]): Promise<string> {
  const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const code: number = await new Promise((r) => p.on("exit", (c) => r(c ?? 1)));
  if (code !== 0) throw new Error(`office ${args[0]} failed: ${out}`);
  return out.trim();
}
const serve = () => {
  const log = fs.openSync(path.join(root, "server.log"), "a");
  return spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
};

const store = new Store(root);
await office("init");
standInOwner(store);
const m = "michael";
await office("set", m, "--model", "haiku", "--runtime", "terminal");
const pam = await office("hire", "--name", "Pam", "--role", "Assistant. Does exactly what is asked, briefly.", "--model", "haiku", "--reports-to", m);
server = serve();
const turnsDone = (n: number) => store.state(m).turns >= n && !store.state(m).lock && store.waitingCount(m) === 0;
const until = async (what: string, ok: () => boolean, ms = 240_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (ok()) return true; } catch { /* not yet */ } await sleep(300); }
  console.log(`timed out waiting for: ${what}`);
  return false;
};
const texts = () => store.readRecord(m, store.state(m).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text);

await office("say", m, "Three things, in this order. 1) Remember the code word FIG-9. 2) Run exactly this with the Bash tool: openssl rand -hex 4   3) Send Pam one message with send_message: type inform, subject HELLO, work test, body 'the terminal works'. Then reply with the hex output only.");
const first = await until("the first turn", () => turnsDone(1));
// Claude Code writes a turn's last reply to its transcript just after its Stop hook (about 0.2 s; 2.1.326 and 2.1.358
// alike). The office waits for it, so the words are in the record, inside the turn, when the turn ends.
const replyInTurn = () => {
  const kinds = store.readRecord(m, store.state(m).sessionId).filter((e) => e.type === "text" || e.type === "turn_ended").map((e) => e.type);
  return kinds.length > 0 && kinds.every((k, i) => k !== "turn_ended" || kinds[i - 1] === "text");
};
const usageRows = () => fs.readFileSync(path.join(root, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((u) => u.employee === m);
const session = store.state(m).sessionId;
const rec1 = store.readRecord(m, session);
const one = {
  finished: first,
  session: Boolean(session) && fs.existsSync(store.transcript(m, session!)),
  ranCommand: rec1.some((e) => e.type === "tool_result" && !e.isError && /^[0-9a-f]{8}\s*$/.test(e.content.trim())),
  permissionQuestions: store.permissionRequests().length,
  usedOfficeTool: rec1.some((e) => e.type === "tool_use" && e.name === "mcp__office__send_message"),
  pamGotMail: store.messages().some((x) => x.from === m && x.to === pam && /HELLO/i.test(x.subject)),
  wordsRecorded: texts().length > 0,
  replyInTurn: replyInTurn(),
  outputTokens: usageRows().at(-1)?.output ?? 0,
  contextTokens: store.state(m).contextTokens,
};

// A restart: the terminal is opened again on the same session.
server.kill("SIGTERM");
await sleep(3000);
server = serve();
await office("say", m, "Without opening any file: what is the code word? Reply with it only.");
const second = await until("the turn after a restart", () => turnsDone(2));
// A turn of one short reply: before the office waited for the reply's line, such a turn counted no tokens at all.
const two = { finished: second, sameSession: store.state(m).sessionId === session, answer: texts().at(-1)?.slice(0, 80), replyInTurn: replyInTurn(), outputTokens: usageRows().at(-1)?.output ?? 0 };

await office("compact", m);
const before = store.state(m).contextTokens;
const third = await until("the compact", () => !store.state(m).compactDue && !store.state(m).lock && Boolean(store.state(m).lastCompactAt), 180_000);
const three = { finished: third, before, after: store.state(m).contextTokens, recorded: store.readRecord(m, session).some((e) => e.type === "compacted") };

server.kill("SIGTERM");
await sleep(2000);
const result = { one, two, three, lastError: store.state(m).lastError };
console.log(JSON.stringify(result, null, 2));
const ok = one.finished && one.session && one.ranCommand && one.permissionQuestions === 1 && one.usedOfficeTool && one.pamGotMail && one.wordsRecorded
  && one.replyInTurn && one.outputTokens > 0
  && two.finished && two.sameSession && /FIG-9/.test(two.answer ?? "") && two.replyInTurn && two.outputTokens > 0 && three.finished && three.recorded;
console.log(ok ? "LIVE TERMINAL: PASS" : "LIVE TERMINAL: FAIL");
process.exit(ok ? 0 : 1);
