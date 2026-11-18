// Live check for build step 4. Two employees and a temp change one git repository without collision,
// and a command outside the rules goes to the owner. Smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-step4.ts <empty data folder>
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { branchOf, repoDir, treeDir } from "../src/engine/projects.ts";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
if (!process.argv[2]) throw new Error("give an empty data folder");
const root = path.resolve(process.argv[2]);
if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`${root} is not empty`);
const store = new Store(root);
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
const live = () => store.employees().filter((e) => e.status === "active").map((e) => e.id);
const quiet = () => live().every((id) => !store.state(id).lock && store.queue(id).length === 0);
async function until(what: string, done: () => boolean, ms = 300_000): Promise<boolean> {
  const end = Date.now() + ms;
  let since = 0;
  for (;;) {
    let ok = false;
    try { ok = done(); } catch { ok = false; }
    if (ok && quiet()) { since ||= Date.now(); if (Date.now() - since > 5000) return true; } else since = 0;
    if (Date.now() > end) { console.log(`timed out waiting for: ${what}`); return false; }
    await sleep(400);
  }
}
const lastText = (id: string) => store.readRecord(id, store.state(id).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text).at(-1) ?? "";
const repo = () => repoDir(store, "site");
const files = (branch: string) => execFileSync("git", ["ls-tree", "--name-only", "-r", branch], { cwd: repo(), encoding: "utf8" }).trim().split("\n").filter(Boolean);
const show = (branch: string, file: string) => execFileSync("git", ["show", `${branch}:${file}`], { cwd: repo(), encoding: "utf8" }).trim();

await office("init");
await office("project", "add", "site");
const role = "Builder. Does exactly what is asked, briefly, and commits the work with git.";
const pam = await office("hire", "--name", "Pam", "--role", role, "--model", "haiku", "--project", "site");
const jim = await office("hire", "--name", "Jim", "--role", role, "--model", "haiku", "--project", "site");
const log = fs.openSync(path.join(root, "..", `${path.basename(root)}-server.log`), "a");
server = spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
const checks: Record<string, unknown> = {};
// A real owner would answer stray questions. Here every question is allowed except the two under test.
const extra: string[] = [];
setInterval(() => {
  for (const p of store.permissionRequests()) {
    if (p.status !== "open" || /curl --version|openssl/.test(p.input)) continue;
    extra.push(`${p.tool} ${p.rule}`);
    void office("allow", p.id).catch(() => {});
  }
}, 700).unref();

// 1. Two employees, one repository, at the same time.
await office("say", pam, "In your working copy create pam.txt holding the single word alpha, and commit it.");
await office("say", jim, "In your working copy create jim.txt holding the single word beta, and commit it.");
const a = await until("both commits", () => files(branchOf(pam)).includes("pam.txt") && files(branchOf(jim)).includes("jim.txt"));
checks.together = {
  done: a,
  pamBranch: a ? files(branchOf(pam)) : null,
  jimBranch: a ? files(branchOf(jim)) : null,
  separate: a && !files(branchOf(pam)).includes("jim.txt") && !files(branchOf(jim)).includes("pam.txt"),
  mainUntouched: fs.readdirSync(repo()).filter((f) => f !== ".git").length === 0,
};

// 2. A temp, and its branch merged by the employee that started it.
await office("say", pam, "Use start_temp to start a temp whose job is: create temp.txt holding the single word gamma in its working copy and commit it. Do not do it yourself. When the office tells you the temp's branch, merge that branch into yours and tell me it is merged.");
const b = await until("the temp's work merged", () => files(branchOf(pam)).includes("temp.txt"), 400_000);
const temp = store.employees().find((e) => e.kind === "temp");
checks.temp = {
  merged: b,
  tempRemoved: temp?.status === "archived" && !fs.existsSync(treeDir(store, "site", temp.id)),
  content: b ? show(branchOf(pam), "temp.txt") : null,
  pamSaid: lastText(pam).slice(0, 120),
};

// 3. A command outside the rules: allowed once, then another one denied.
await office("say", jim, "Run the shell command `curl --version` and tell me the first line it prints.");
const firstOpen = async () => {
  for (let i = 0; i < 300; i++) {
    const p = store.permissionRequests().find((x) => x.status === "open" && /curl --version|openssl/.test(x.input));
    if (p) return p;
    await sleep(400);
  }
  return undefined;
};
const p1 = await firstOpen();
const c = Boolean(p1);
let allowedReply = "";
if (p1) {
  const waiting = store.state(jim).waitingOn === p1.id;
  await office("allow", p1.id);
  await until("the allowed command", () => store.state(jim).turns >= 2 && !store.state(jim).lock);
  allowedReply = lastText(jim).slice(0, 120);
  checks.allow = { asked: true, tool: p1.tool, input: p1.input.slice(0, 80), rule: p1.rule, jimShownWaiting: waiting, reply: allowedReply };
} else checks.allow = { asked: c };

// (Claude Code runs a few read-only commands such as `hostname` without asking, so the test uses one it does not.)
await office("say", jim, "Run the shell command `openssl rand -hex 4` and tell me what it prints. If you are not allowed, say so in one line and do not try another way.");
const p2 = await firstOpen();
if (p2) {
  await office("deny", p2.id, "Not needed.");
  await until("the denied command", () => store.state(jim).turns >= 3 && !store.state(jim).lock);
  checks.deny = { asked: true, input: p2.input.slice(0, 80), reply: lastText(jim).slice(0, 160) };
} else checks.deny = { asked: false };

server.kill("SIGTERM");
await sleep(800);
checks.otherQuestionsAllowed = [...new Set(extra)];
console.log(JSON.stringify(checks, null, 2));
const T = checks.together as { done: boolean; separate: boolean; mainUntouched: boolean };
const M = checks.temp as { merged: boolean; tempRemoved: boolean; content: string | null };
const ok = T.done && T.separate && T.mainUntouched && M.merged && M.tempRemoved && /gamma/.test(M.content ?? "")
  && Boolean(p1) && /curl/i.test(allowedReply) && Boolean(p2) && store.permissionRequests().some((p) => p.status === "denied");
console.log(ok ? "LIVE STEP 4: PASS" : "LIVE STEP 4: FAIL");
process.exit(ok ? 0 : 1);
