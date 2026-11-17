// Live check for build step 7. A backup made while the server works, restored at a different path,
// and the employee carries on from its old session. Smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-step7.ts <empty folder>
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { branchOf, repoDir, treeDir } from "../src/engine/projects.ts";
import { standInOwner } from "./live-owner.ts";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
if (!process.argv[2]) throw new Error("give an empty folder");
const base = path.resolve(process.argv[2]);
if (fs.existsSync(base) && fs.readdirSync(base).length) throw new Error(`${base} is not empty`);
const rootA = path.join(base, "first-machine", "data");
const rootB = path.join(base, "second-machine", "var", "lib", "office"); // a different path on purpose
const file = path.join(base, "office-backup.tar.gz");
fs.mkdirSync(rootA, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let server: ChildProcess | undefined;
process.on("exit", () => { try { server?.kill("SIGKILL"); } catch { /* gone */ } });

async function office(root: string, ...args: string[]): Promise<string> {
  const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const code: number = await new Promise((r) => p.on("exit", (c) => r(c ?? 1)));
  if (code !== 0 && args[0] !== "restore") throw new Error(`office ${args[0]} failed: ${out}`);
  return out.trim();
}
function serve(root: string): ChildProcess {
  const log = fs.openSync(path.join(base, "server.log"), "a");
  return spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
}
async function until(what: string, done: () => boolean, ms = 240_000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    let ok = false;
    try { ok = done(); } catch { ok = false; }
    if (ok) return true;
    if (Date.now() > end) { console.log(`timed out waiting for: ${what}`); return false; }
    await sleep(300);
  }
}
const lastText = (s: Store, id: string) => s.readRecord(id, s.state(id).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text).at(-1) ?? "";
const idle = (s: Store, id: string) => !s.state(id).lock && s.queue(id).length === 0;

// ---- the first machine ----
const A = new Store(rootA);
standInOwner(A);
await office(rootA, "init");
await office(rootA, "project", "add", "site");
const pam = await office(rootA, "hire", "--name", "Pam", "--role", "Builder. Does exactly what is asked, briefly, and commits the work with git.", "--model", "haiku", "--project", "site");
server = serve(rootA);
await office(rootA, "say", pam, "The project code word is FIG-204; note it in your memory file. Then create notes.txt in your working copy holding the word hello, and commit it.");
await until("first job", () => A.state(pam).turns === 1 && idle(A, pam));
const session = A.state(pam).sessionId!;

await office(rootA, "say", pam, "Write six files in your working copy, one at a time: part1.txt to part6.txt, each a different story of about 250 words. Commit when all six exist, then reply DONE.");
const n = A.readRecord(pam, session).length;
await until("the long job to begin", () => A.readRecord(pam, session).slice(n).some((e) => e.type === "tool_use"));
const backupOut = await office(rootA, "backup", "--out", file, "--wait", "2"); // made mid-job: the turn is cut
const afterBackup = await until("the first machine to carry on after the backup", () => A.state(pam).turns >= 2 && idle(A, pam), 300_000);
server.kill("SIGTERM");
await sleep(1500);
const checks: Record<string, unknown> = {
  backup: { lines: backupOut.split("\n"), sizeKb: Math.round(fs.statSync(file).size / 1024), firstMachineCarriedOn: afterBackup },
};

// ---- the second machine: another path, nothing there but the backup file and the token ----
const restoreOut = await office(rootB, "restore", file);
const B = new Store(rootB);
standInOwner(B);
const report = JSON.parse(fs.readFileSync(B.p("restore-report.json"), "utf8"));
const partsInBackup = fs.readdirSync(treeDir(B, "site", pam)).filter((f) => /^part\d\.txt$/.test(f)).length;
server = serve(rootB);
const recovered = await until("the restored employee to finish the job", () => B.state(pam).turns >= 2 && idle(B, pam), 300_000);
const tree = treeDir(B, "site", pam);
const parts = fs.readdirSync(tree).filter((f) => /^part\d\.txt$/.test(f)).length;
const rec = B.readRecord(pam, session);
await office(rootB, "say", pam, "Without opening any file: what is the project code word, and what were you working on? One line.");
await until("the answer", () => B.state(pam).turns >= 3 && idle(B, pam));
const answer = lastText(B, pam);
server.kill("SIGTERM");
await sleep(1000);
const log = execFileSync("git", ["log", "--oneline", branchOf(pam)], { cwd: repoDir(B, "site"), encoding: "utf8" }).trim().split("\n");
checks.restore = {
  verdict: restoreOut.split("\n").at(-1),
  ok: report.ok, missing: report.missing.length, changed: report.changed.length,
  counts: report.counts.found, interruptedAtBackup: report.interruptedAtBackup,
  differentPath: !rootB.startsWith(path.dirname(rootA)),
};
checks.carriedOn = {
  sameSession: B.state(pam).sessionId === session,
  recoveryWake: rec.some((e) => e.type === "wake" && e.sources.includes("recovery")),
  partsInBackup, partsNow: parts, finished: recovered,
  commitsOnBranch: log.length, notesFile: fs.existsSync(path.join(tree, "notes.txt")),
  answer: answer.slice(0, 200),
};
const tokenHits = execFileSync("sh", ["-c", `grep -rl -- "$CLAUDE_CODE_OAUTH_TOKEN" "${rootB}" 2>/dev/null | wc -l`], { encoding: "utf8" }).trim();
checks.tokenInRestoredData = Number(tokenHits);
console.log(JSON.stringify(checks, null, 2));
const R = checks.restore as { ok: boolean; interruptedAtBackup: string[]; differentPath: boolean };
const C = checks.carriedOn as { sameSession: boolean; recoveryWake: boolean; partsNow: number; finished: boolean; notesFile: boolean };
const ok = R.ok && R.differentPath && R.interruptedAtBackup.includes(pam) && C.sameSession && C.recoveryWake && C.finished && C.partsNow === 6
  && C.notesFile && /FIG-204/.test(answer) && Number(tokenHits) === 0;
console.log(ok ? "LIVE STEP 7: PASS" : "LIVE STEP 7: FAIL");
process.exit(ok ? 0 : 1);
