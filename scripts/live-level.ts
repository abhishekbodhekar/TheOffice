// Live check: the owner changes an employee's permission level to "auto" in the middle of a turn.
// Two employees on one project, one through the SDK and one as a terminal, both starting under "ask".
// Each is told to run three commands that are not everyday ones. At the first question the owner sets
// "auto" and allows it; the other two must then run with no question. The terminal must also open
// without stopping at a "do you trust this folder" prompt for the employee's own folder. Smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-level.ts <empty folder>
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { answerPermission } from "../src/engine/permissions.ts";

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

const store = new Store(root);
await office("init");
await office("project", "add", "site");
const role = "Assistant. Does exactly what is asked, briefly.";
const ids = {
  sdk: await office("hire", "--name", "Sdk", "--role", role, "--model", "haiku", "--project", "site"),
  terminal: await office("hire", "--name", "Term", "--role", role, "--model", "haiku", "--project", "site", "--runtime", "terminal"),
};
const job = "Run these three commands with the Bash tool, one call each, in this order, and wait for each result before the next: 1) openssl rand -hex 4  2) openssl rand -hex 5  3) openssl rand -hex 6   Then reply with the three outputs only.";
for (const id of Object.values(ids)) await office("say", id, job);

// The owner: at an employee's first question, set that employee to "auto", then allow the question.
const switched = new Set<string>();
setInterval(() => {
  for (const p of store.permissionRequests()) {
    if (p.status !== "open") continue;
    try {
      if (!switched.has(p.from)) { store.updateEmployee(p.from, { permissions: "auto" }); switched.add(p.from); }
      answerPermission(store, p.id, true);
    } catch { /* answered meanwhile */ }
  }
}, 300).unref();

const log = fs.openSync(path.join(root, "server.log"), "a");
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
const done = (id: string) => store.state(id).turns >= 1 && !store.state(id).lock && store.waitingCount(id) === 0;
const end = Date.now() + 300_000;
while (Date.now() < end && !Object.values(ids).every(done)) await sleep(300);
server.kill("SIGTERM");
await sleep(2000);

const result: Record<string, unknown> = {};
let ok = true;
for (const [kind, id] of Object.entries(ids)) {
  const rec = store.readRecord(id, store.state(id).sessionId);
  const ran = rec.filter((e) => e.type === "tool_result" && !e.isError).length;
  const asked = store.permissionRequests().filter((p) => p.from === id).length;
  const r = { finished: done(id), commandsRun: ran, questions: asked, switchedToAuto: switched.has(id), lastError: store.state(id).lastError };
  result[kind] = r;
  ok &&= r.finished && ran >= 3 && asked === 1 && r.switchedToAuto && !r.lastError;
}
console.log(JSON.stringify(result, null, 2));
console.log(ok ? "LIVE LEVEL: PASS" : "LIVE LEVEL: FAIL");
process.exit(ok ? 0 : 1);
