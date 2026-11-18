// Live check for build step 2. Two employees finish a shared job by mail alone, on the smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-step2.ts <empty data folder>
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

await office("init");
const pam = await office("hire", "--name", "Pam", "--role", "Office assistant. Does exactly what is asked, briefly.", "--model", "haiku");
const jim = await office("hire", "--name", "Jim", "--role", "Keeper of the brand book", "--model", "haiku",
  "--instructions", "The three brand colours are teal, amber and plum. Give them to any colleague who asks.");
const log = fs.openSync(path.join(root, "..", `${path.basename(root)}-server.log`), "a");
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });

await office("say", pam, "Ask Jim by mail for the three brand colours. When he answers, write them one per line into colours.txt in your folder, then tell me it is saved.");

const file = path.join(store.employeeDir(pam), "colours.txt");
const quiet = () => [pam, jim].every((id) => !store.state(id).lock && store.queue(id).length === 0);
const end = Date.now() + 240_000;
let quietSince = 0;
for (;;) {
  if (fs.existsSync(file) && quiet()) {
    quietSince ||= Date.now();
    if (Date.now() - quietSince > 6000) break; // the floor stayed quiet: no loop
  } else quietSince = 0;
  if (Date.now() > end) break;
  await sleep(400);
}
server.kill("SIGTERM");
await sleep(800);

const msgs = store.messages();
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").toLowerCase() : "";
const turns = store.state(pam).turns + store.state(jim).turns;
const lastReply = store.readRecord(pam, store.state(pam).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text).at(-1) ?? "";
const checks = {
  file: text.trim().split("\n"),
  messages: msgs.map((m) => `${m.from === pam ? "Pam" : m.from === jim ? "Jim" : m.from} -> ${m.to === pam ? "Pam" : m.to === jim ? "Jim" : m.to}: ${m.type} "${m.subject}" hop ${m.hops}${m.replyTo ? " (reply)" : ""}`),
  turns,
  quiet: quiet(),
  pamToldOwner: lastReply.slice(0, 160),
  feed: (await office("feed")).split("\n").length > 2,
};
console.log(JSON.stringify(checks, null, 2));
const ok = ["teal", "amber", "plum"].every((c) => text.includes(c))
  && msgs.length >= 2 && msgs.length <= 3
  && msgs[0]!.from === pam && msgs[0]!.to === jim && msgs[0]!.type === "request"
  && msgs.some((m) => m.from === jim && m.to === pam && m.replyTo === msgs[0]!.id)
  && turns <= 5 && checks.quiet;
console.log(ok ? "LIVE STEP 2: PASS" : "LIVE STEP 2: FAIL");
process.exit(ok ? 0 : 1);
