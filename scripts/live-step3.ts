// Live check for build step 3. A floor manager, a manager and a report, on the smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-step3.ts <empty data folder>
// Proves: work goes down the reporting line and the result comes back up; a hire request reaches the
// owner and only the owner creates the employee; a question to the owner holds one employee.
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
const ids = () => store.employees().map((e) => e.id);
const quiet = () => ids().every((id) => !store.state(id).lock && (store.queue(id).every((i) => i.quiet) || store.state(id).waitingOn));
/** Wait until `done()` holds and the floor has stayed quiet for a few seconds. */
async function until(what: string, done: () => boolean, ms = 300_000): Promise<boolean> {
  const end = Date.now() + ms;
  let since = 0;
  for (;;) {
    if (done() && quiet()) { since ||= Date.now(); if (Date.now() - since > 5000) return true; } else since = 0;
    if (Date.now() > end) { console.log(`timed out waiting for: ${what}`); return false; }
    await sleep(400);
  }
}
const lastText = (id: string) => store.readRecord(id, store.state(id).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text).at(-1) ?? "";
const who = (id: string) => (id === "owner" || id === "office" ? id : (store.employee(id)?.name ?? id));

await office("init");
const michael = "michael"; // comes with the office
await office("set", michael, "--model", "haiku");
const stanley = await office("hire", "--name", "Stanley", "--role", "Manager of the writing team", "--model", "haiku", "--reports-to", michael);
const pam = await office("hire", "--name", "Pam", "--role", "Writer on Stanley's team. Writes short copy into files in her own folder.", "--model", "haiku", "--reports-to", stanley);
const log = fs.openSync(path.join(root, "..", `${path.basename(root)}-server.log`), "a");
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
const checks: Record<string, unknown> = {};

// 1. Down the line and back up.
await office("say", michael, "I need a one-line slogan for a tea shop. Have Stanley's team write it into slogan.txt, then tell me the slogan.");
const slogan = path.join(store.employeeDir(pam), "slogan.txt");
const upTheLine = () => store.messages().some((m) => m.from === stanley && m.to === michael);
const a = await until("the slogan job", () => fs.existsSync(slogan) && upTheLine());
const chain = store.messages().map((m) => `${who(m.from)} -> ${who(m.to)}: ${m.type}`);
checks.line = {
  finished: a,
  chain,
  writtenByPam: fs.existsSync(slogan) ? fs.readFileSync(slogan, "utf8").trim().slice(0, 120) : null,
  michaelDidNotDoIt: !fs.existsSync(path.join(store.employeeDir(michael), "slogan.txt")) && !fs.existsSync(path.join(store.employeeDir(stanley), "slogan.txt")),
  michaelToldOwner: lastText(michael).slice(0, 200),
  tasks: store.tasks().length,
};

// 2. A hire request: the agent asks, the owner creates.
const before = store.employees().length;
await office("say", stanley, "Your team needs a proof-reader. File a hire request for one with the request_hire tool.");
const b = await until("the hire request", () => store.hireRequests().length > 0);
const req = store.hireRequests()[0];
const createdByAgent = store.employees().length !== before;
let angela = "";
if (req) {
  angela = await office("hire", "--request", req.id, "--name", "Angela", "--model", "haiku");
  await until("the approval to reach Stanley", () => store.messages().some((m) => m.from === "office" && m.to === stanley && /approved/i.test(m.subject)) && store.queue(stanley).every((i) => i.quiet));
}
checks.hire = {
  filed: b, role: req?.role?.slice(0, 80), createdByAgent,
  ownerCreated: angela ? store.employee(angela)?.name : null,
  reportsToStanley: angela ? store.employee(angela)?.reportsTo === stanley : false,
};

// 3. A question to the owner holds one employee; the manager is told of the owner's direct word.
await office("say", pam, "Use the ask_owner tool to ask me which colour the logo should be. When I answer, write just that colour into logo.txt in your folder.");
const c = await until("the question", () => store.askRequests().length > 0);
const ask = store.askRequests()[0];
const held = Boolean(ask && store.state(pam).waitingOn === ask.id);
const logo = path.join(store.employeeDir(pam), "logo.txt");
let d = false;
if (ask) {
  await office("answer", ask.id, "Green.");
  d = await until("the answer to be used", () => fs.existsSync(logo));
}
checks.ask = {
  asked: c, question: ask?.question.slice(0, 100), held,
  logo: d ? fs.readFileSync(logo, "utf8").trim() : null,
  managerToldOfDirectWork: store.messages().some((m) => m.from === "office" && m.to === stanley && /gave Pam work directly/.test(m.subject)),
};

server.kill("SIGTERM");
await sleep(800);
checks.tree = (await office("tree")).split("\n").map((l) => l.replace(/ · context.*$/, ""));
checks.questionsTheStandInOwnerAllowed = [...new Set(strayQuestions)];
checks.turns = Object.fromEntries(store.employees().map((e) => [e.name, store.state(e.id).turns]));
console.log(JSON.stringify(checks, null, 2));
const L = checks.line as { finished: boolean; michaelDidNotDoIt: boolean; writtenByPam: string | null };
const H = checks.hire as { filed: boolean; createdByAgent: boolean; reportsToStanley: boolean };
const A = checks.ask as { held: boolean; logo: string | null; managerToldOfDirectWork: boolean };
const ok = L.finished && L.michaelDidNotDoIt && Boolean(L.writtenByPam)
  && chain.some((x) => x.startsWith("Michael -> Stanley")) && chain.some((x) => x.startsWith("Stanley -> Pam"))
  && chain.some((x) => x.startsWith("Pam -> Stanley")) && chain.some((x) => x.startsWith("Stanley -> Michael"))
  && H.filed && !H.createdByAgent && H.reportsToStanley
  && A.held && /green/i.test(A.logo ?? "") && A.managerToldOfDirectWork;
console.log(ok ? "LIVE STEP 3: PASS" : "LIVE STEP 3: FAIL");
process.exit(ok ? 0 : 1);
