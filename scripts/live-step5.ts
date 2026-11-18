// Live check for build step 5. The parts of the guard that need the real Claude Code: compact, interrupt,
// clear and a schedule. (Loop, error storm, spend speed, stall and the plan limit are tripped in test/guard.test.ts.)
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-step5.ts <empty data folder>
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { standInOwner } from "./live-owner.ts";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
if (!process.argv[2]) throw new Error("give an empty data folder");
const root = path.resolve(process.argv[2]);
if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`${root} is not empty`);
const store = new Store(root);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const strayQuestions = standInOwner(store);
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
async function until(what: string, done: () => boolean, ms = 240_000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (done()) return true;
    if (Date.now() > end) { console.log(`timed out waiting for: ${what}`); return false; }
    await sleep(300);
  }
}

await office("init");
const pam = await office("hire", "--name", "Pam", "--role", "Office assistant. Does exactly what is asked, briefly.", "--model", "haiku");
const log = fs.openSync(path.join(root, "..", `${path.basename(root)}-server.log`), "a");
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
const st = () => store.state(pam);
const idle = () => !st().lock && store.queue(pam).length === 0 && !st().compactDue && !st().clearDue;
const record = (session: string | null) => store.readRecord(pam, session);
const lastText = () => record(st().sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text).at(-1) ?? "";
const checks: Record<string, unknown> = {};

// 1. A fact to carry through a compact and a clear.
await office("say", pam, "The project code word is PLUM-88. It is a durable fact: note it in your memory file. Reply with only OK.");
await until("first turn", () => st().turns === 1 && idle());
const session1 = st().sessionId!;
const before = st().contextTokens;

// 2. Compact on the owner's command.
await office("compact", pam);
const compacted = await until("the compact", () => record(session1).some((e) => e.type === "compacted") && idle(), 180_000);
const ev = record(session1).find((e) => e.type === "compacted") as { preTokens: number; postTokens: number | null } | undefined;
await office("say", pam, "Without opening any file: what is the project code word? Reply with only the code word.");
await until("turn after compact", () => st().turns === 2 && idle());
checks.compact = { done: compacted, contextBefore: before, pre: ev?.preTokens, post: ev?.postTokens, sameSession: st().sessionId === session1, stillKnows: lastText() };

// 3. Interrupt a running turn.
await office("say", pam, "Write six files, one at a time: tale1.txt to tale6.txt, each a different story of about 250 words. Reply DONE when all six exist.");
const n = record(session1).length;
await until("the job to begin", () => record(session1).slice(n).some((e) => e.type === "tool_use"));
await office("interrupt", pam);
const cut = await until("the turn to be cut", () => !st().lock, 30_000);
await sleep(6000);
const tales = fs.readdirSync(store.employeeDir(pam)).filter((f) => /^tale\d\.txt$/.test(f)).length;
const lastEv = record(session1).at(-1);
checks.interrupt = {
  cut, talesWritten: tales, staysQuiet: !st().lock && store.queue(pam).length === 0 && st().turns === 2,
  recorded: lastEv?.type === "turn_failed" ? lastEv.error : lastEv?.type,
};

// 4. Clear: the handoff is brought up to date, then a fresh session.
await office("clear", pam);
const cleared = await until("the clear", () => st().sessionId === null && idle(), 180_000);
await office("say", pam, "What is the project code word, and what were you last asked to write? Answer in one line.");
await until("first turn of the new session", () => st().turns === 3 && idle());
checks.clear = {
  done: cleared, newSession: st().sessionId !== session1 && st().sessionId !== null, oldSessionListed: st().pastSessions.includes(session1),
  answerFromNotes: lastText().slice(0, 200),
};

// 5. A schedule.
await office("schedule", "add", pam, "--every", "1", "Scheduled check. Reply with only the word TICK.");
const turnsBefore = st().turns;
const fired = await until("the schedule to fire", () => st().turns > turnsBefore && idle(), 150_000);
checks.schedule = { fired, wake: record(st().sessionId).filter((e) => e.type === "wake").map((e) => (e as { sources: string[] }).sources.join(",")).at(-1), reply: lastText().slice(0, 40) };

server.kill("SIGTERM");
await sleep(800);
checks.usage = (await office("usage")).split("\n");
console.log(JSON.stringify(checks, null, 2));
const C = checks.compact as { done: boolean; sameSession: boolean; stillKnows: string };
const I = checks.interrupt as { cut: boolean; talesWritten: number; staysQuiet: boolean; recorded: string };
const L = checks.clear as { done: boolean; newSession: boolean; oldSessionListed: boolean; answerFromNotes: string };
const ok = C.done && C.sameSession && /PLUM-88/.test(C.stillKnows)
  && I.cut && I.talesWritten < 6 && I.staysQuiet && /interrupted by the owner/.test(I.recorded)
  && L.done && L.newSession && L.oldSessionListed && /PLUM-88/.test(L.answerFromNotes)
  && fired && /TICK/.test(String((checks.schedule as { reply: string }).reply));
console.log(ok ? "LIVE STEP 5: PASS" : "LIVE STEP 5: FAIL");
process.exit(ok ? 0 : 1);
