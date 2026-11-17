// Live check: many employees working at the same moment. Ten employees, ten run slots, one job each.
// Reports how many turns truly overlapped, how long it took, and the machine's load. Smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-many.ts <empty folder> [count]
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { standInOwner } from "./live-owner.ts";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
if (!process.argv[2]) throw new Error("give an empty folder");
const root = path.resolve(process.argv[2]);
const count = Number(process.argv[3] ?? 10);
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
store.saveSettings({ ...store.settings(), runSlots: count });
standInOwner(store);
await office("project", "add", "site");
const ids: string[] = [];
for (let i = 1; i <= count; i++) {
  ids.push(await office("hire", "--name", `Worker${i}`, "--role", "Builder. Does exactly what is asked, briefly, and commits the work with git.", "--model", "haiku", "--project", "site"));
}
for (const [i, id] of ids.entries()) {
  await office("say", id, `Write story${i + 1}.txt in your working copy: a story of about 200 words about the number ${i + 1}. Then run "wc -w story${i + 1}.txt", commit the file, and reply with the word count.`);
}

const log = fs.openSync(path.join(root, "server.log"), "a");
const started = Date.now();
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
let most = 0;
let peakLoad = 0;
const done = () => ids.every((id) => store.state(id).turns >= 1 && !store.state(id).lock && store.queue(id).length === 0);
const stuck = () => ids.filter((id) => store.employee(id)!.status !== "active");
while (!done() && !stuck().length && Date.now() - started < 600_000) {
  most = Math.max(most, ids.filter((id) => store.state(id).lock).length);
  peakLoad = Math.max(peakLoad, os.loadavg()[0]!);
  await sleep(250);
}
const seconds = Math.round((Date.now() - started) / 1000);
server.kill("SIGTERM");
await sleep(1500);

const files = ids.filter((id, i) => fs.existsSync(path.join(root, "projects", "site", "trees", id, `story${i + 1}.txt`))).length;
const failed = ids.filter((id) => store.state(id).failures > 0 || store.state(id).lastError).length;
const usage = fs.existsSync(store.p("usage.jsonl")) ? fs.readFileSync(store.p("usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { costUsd: number }) : [];
const result = {
  employees: count, cores: os.cpus().length, mostTurnsAtOnce: most, seconds, finished: done(),
  storiesWritten: files, employeesWithAFailure: failed, stopped: stuck().length,
  peakLoad1m: Number(peakLoad.toFixed(1)), pause: store.pause(),
  estCostUsd: Number(usage.reduce((s, u) => s + (u.costUsd ?? 0), 0).toFixed(4)),
};
console.log(JSON.stringify(result, null, 2));
const ok = result.finished && files === count && most >= Math.min(count, 8) && !failed && !result.pause;
console.log(ok ? "LIVE MANY: PASS" : "LIVE MANY: FAIL");
process.exit(ok ? 0 : 1);
