// Live check of the permission levels. A command that is not on the everyday list (openssl) is asked for
// under "ask", and runs with no question under "all" and under "auto". Smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-permissions.ts <empty folder>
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
const pam = await office("hire", "--name", "Pam", "--role", "Assistant. Does exactly what is asked, briefly.", "--model", "haiku");
const log = fs.openSync(path.join(root, "server.log"), "a");
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });

const result: Record<string, { runs: number; questions: number; ran: boolean; error: string | null }> = {};
let turns = 0;
for (const level of ["ask", "all", "auto"] as const) {
  await office("permissions", level);
  const before = store.permissionRequests().length;
  const seen = store.readRecord(pam, store.state(pam).sessionId).length;
  await office("say", pam, "Run exactly this one command with the Bash tool and reply with its output only: openssl rand -hex 4");
  turns++;
  const end = Date.now() + 180_000;
  while (Date.now() < end && !(store.state(pam).turns >= turns && !store.state(pam).lock && store.queue(pam).length === 0)) {
    // Under "ask" the owner is expected to be asked: answer, so the turn can end.
    for (const p of store.permissionRequests()) if (p.status === "open") answerPermission(store, p.id, true);
    await sleep(300);
  }
  const rec = store.readRecord(pam, store.state(pam).sessionId).slice(seen);
  const ran = rec.some((e) => e.type === "tool_result" && !e.isError && /^[0-9a-f]{8}\s*$/.test(e.content.trim()));
  const runs = rec.filter((e) => e.type === "tool_use" && e.name === "Bash").length;
  result[level] = { runs, questions: store.permissionRequests().length - before, ran, error: store.state(pam).lastError };
}
server.kill("SIGTERM");
await sleep(1000);
console.log(JSON.stringify(result, null, 2));
const ok = result.ask!.questions >= 1 && result.ask!.questions === result.ask!.runs && // the model may run the command twice: each run is asked about
   result.ask!.ran && result.all!.questions === 0 && result.all!.ran && result.auto!.questions === 0 && result.auto!.ran;
console.log(ok ? "LIVE PERMISSIONS: PASS" : "LIVE PERMISSIONS: FAIL");
process.exit(ok ? 0 : 1);
