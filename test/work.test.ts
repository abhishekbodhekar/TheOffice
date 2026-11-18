// Projects, working copies, temps and permission questions. Fake runtime; real git in temporary folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { ownerSay } from "../src/engine/mail.ts";
import { addProject, branchOf, repairWorktrees, repoDir, treeDir } from "../src/engine/projects.ts";
import { answerPermission, ruleFor } from "../src/engine/permissions.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { TurnRequest } from "../src/runtime/types.ts";

function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-work-")));
  store.init();
  return store;
}
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const call = (req: TurnRequest, name: string, args: Record<string, unknown> = {}) => req.tools.find((x) => x.name === name)!.run(args);

test("two employees on one git project get their own working copy and branch, and do not collide", async () => {
  const store = office();
  addProject(store, "site");
  const pam = store.addEmployee({ name: "Pam", role: "r", project: "site" });
  const jim = store.addEmployee({ name: "Jim", role: "r", project: "site" });
  const rt = new FakeRuntime(async (req) => {
    fs.writeFileSync(path.join(req.cwd, "page.txt"), `by ${req.employeeId}\n`);
    git(req.cwd, "add", "-A");
    git(req.cwd, "commit", "-q", "-m", "page");
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "write");
  ownerSay(store, jim.id, "write");
  await engine.settle();

  const of = (id: string) => rt.calls.find((c) => c.employeeId === id)!;
  assert.equal(of(pam.id).cwd, treeDir(store, "site", pam.id));
  assert.notEqual(of(pam.id).cwd, of(jim.id).cwd);
  assert.deepEqual(of(pam.id).extraDirs, [store.employeeDir(pam.id)]);
  assert.match(of(pam.id).prompt, new RegExp(`Your working copy: .*trees/${pam.id} \\(git branch office/${pam.id}`));
  assert.equal(git(of(pam.id).cwd, "branch", "--show-current"), branchOf(pam.id));
  assert.equal(fs.readFileSync(path.join(of(pam.id).cwd, "page.txt"), "utf8"), `by ${pam.id}\n`);
  assert.equal(fs.readFileSync(path.join(of(jim.id).cwd, "page.txt"), "utf8"), `by ${jim.id}\n`);
  assert.ok(!fs.existsSync(path.join(repoDir(store, "site"), "page.txt")), "the main checkout is untouched");
  assert.ok(of(pam.id).allowedTools.includes("Bash(git:*)"));
  assert.throws(() => store.addEmployee({ name: "X", role: "r", project: "nope" }), /no such project/);
});

test("working copies still work after the data folder moves to a new path", async () => {
  const store = office();
  addProject(store, "site");
  const pam = store.addEmployee({ name: "Pam", role: "r", project: "site" });
  const engine = new Engine(store, new FakeRuntime(), { procs: noProcs });
  ownerSay(store, pam.id, "x");
  await engine.settle();
  const moved = `${store.root}-moved`;
  fs.renameSync(store.root, moved);
  const store2 = new Store(moved);
  repairWorktrees(store2);
  const tree = treeDir(store2, "site", pam.id);
  assert.equal(git(tree, "branch", "--show-current"), branchOf(pam.id));
  fs.writeFileSync(path.join(tree, "after.txt"), "moved\n");
  git(tree, "add", "-A");
  git(tree, "commit", "-q", "-m", "after move");
  assert.match(git(repoDir(store2, "site"), "log", "--oneline", branchOf(pam.id)), /after move/);
});

test("a plain project is a shared folder; an employee with no project works in its own folder", async () => {
  const store = office();
  addProject(store, "notes", { plain: true });
  const a = store.addEmployee({ name: "A", role: "r", project: "notes" });
  const b = store.addEmployee({ name: "B", role: "r" });
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, a.id, "x");
  ownerSay(store, b.id, "x");
  await engine.settle();
  assert.equal(rt.calls.find((c) => c.employeeId === a.id)!.cwd, repoDir(store, "notes"));
  assert.equal(rt.calls.find((c) => c.employeeId === b.id)!.cwd, store.employeeDir(b.id));
  assert.deepEqual(rt.calls.find((c) => c.employeeId === b.id)!.extraDirs, []);
});

test("a temp does one job on its own branch, reports done, and is removed with its branch kept", async () => {
  const store = office();
  addProject(store, "site");
  const pam = store.addEmployee({ name: "Pam", role: "Builder", project: "site" });
  let tempTools: string[] = [];
  let tempStanding = "";
  const rt = new FakeRuntime(async (req) => {
    const id = /id: (m-\w+)/.exec(req.prompt)?.[1];
    if (req.employeeId === pam.id && /From the owner/.test(req.prompt)) {
      assert.ok((await call(req, "start_temp", { objective: "short" })).isError);
      const r = await call(req, "start_temp", { objective: "Write the footer into footer.txt and commit it. Report done when it is committed." });
      assert.match(r.text, /Started Pam-temp-1/);
    } else if (req.employeeId !== pam.id) {
      tempTools = req.tools.map((t) => t.name).sort();
      tempStanding = req.standing;
      fs.writeFileSync(path.join(req.cwd, "footer.txt"), "footer\n"); // left uncommitted on purpose
      await call(req, "send_message", { to: "manager", type: "done", subject: "Footer written", body: "In footer.txt.", replyTo: id });
    }
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "Get a footer made by a temp.");
  await engine.settle();

  const temp = store.employees().find((e) => e.kind === "temp")!;
  assert.equal(temp.status, "archived");
  assert.equal(temp.startedBy, pam.id);
  assert.equal(temp.project, "site");
  assert.deepEqual(tempTools, ["ask_owner", "memory_search", "send_message", "task_list", "task_update"], "a temp cannot start a temp or ask for a hire");
  assert.match(tempStanding, /TEMP\. You are a temp/);
  assert.ok(!fs.existsSync(treeDir(store, "site", temp.id)), "its working copy is removed");
  assert.match(git(repoDir(store, "site"), "show", "--stat", "--oneline", branchOf(temp.id)), /footer\.txt/);
  const mail = rt.calls.filter((c) => c.employeeId === pam.id).map((c) => c.prompt).join("\n");
  assert.match(mail, /Footer written/);
  assert.match(mail, new RegExp(`its work is on branch office/${temp.id}`));
  assert.ok(!rt.calls.at(-1)!.prompt.includes(`- ${temp.name} (`), "a removed temp is off the roster");
});

test("temp caps: per employee and for the floor", async () => {
  const store = office();
  fs.writeFileSync(store.p("office.json"), JSON.stringify({ tempsPerEmployee: 1, tempsFloor: 1 }));
  const pam = store.addEmployee({ name: "Pam", role: "r" });
  const jim = store.addEmployee({ name: "Jim", role: "r" });
  const out: string[] = [];
  const job = { objective: "Count the files in your folder and report the number." };
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId === pam.id) { out.push((await call(req, "start_temp", job)).text); out.push((await call(req, "start_temp", job)).text); }
    if (req.employeeId === jim.id) out.push((await call(req, "start_temp", job)).text);
    if (req.employeeId !== pam.id && req.employeeId !== jim.id) await sleep(60);
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "x");
  await engine.settle();
  ownerSay(store, jim.id, "x");
  await engine.settle();
  assert.match(out[0]!, /Started/);
  assert.match(out[1]!, /most you may run at once/);
  assert.match(out[2]!, /The floor already runs 1 temps/);
});

test("a call the rules do not allow goes to the owner: allow, allow always, deny, and no answer", async () => {
  const store = office();
  fs.writeFileSync(store.p("office.json"), JSON.stringify({ permissionTimeoutMs: 150 }));
  const pam = store.addEmployee({ name: "Pam", role: "r" });
  const jim = store.addEmployee({ name: "Jim", role: "r" });
  const got: Record<string, unknown> = {};
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId === jim.id) return;
    const m = /ASK (\w+)/.exec(req.prompt)![1]!;
    got[m] = await req.askPermission("Bash", { command: `${m} --force` }, req.signal);
  });
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10 });
  engine.start();
  const open = async () => { for (;;) { const p = store.permissionRequests().find((x) => x.status === "open"); if (p) return p; await sleep(10); } };
  const idle = async () => { while (store.state(pam.id).lock || store.queue(pam.id).length) await sleep(10); };

  store.enqueue(pam.id, { source: "owner", from: "owner", text: "ASK docker" });
  const p1 = await open();
  assert.equal(p1.rule, "Bash(docker:*)");
  assert.equal(store.state(pam.id).waitingOn, p1.id);
  store.enqueue(jim.id, { source: "owner", from: "owner", text: "hello" });
  await sleep(60);
  assert.equal(store.state(jim.id).turns, 1, "the floor carries on while one employee waits");
  answerPermission(store, p1.id, true);
  await idle();
  assert.deepEqual(got.docker, { allow: true });
  assert.equal(store.state(pam.id).waitingOn, null);
  assert.deepEqual(store.employee(pam.id)!.allowedTools, []);

  store.enqueue(pam.id, { source: "owner", from: "owner", text: "ASK kubectl" });
  answerPermission(store, (await open()).id, true, { always: true });
  await idle();
  assert.deepEqual(store.employee(pam.id)!.allowedTools, ["Bash(kubectl:*)"]);

  store.enqueue(pam.id, { source: "owner", from: "owner", text: "ASK shred" });
  const p3 = await open();
  answerPermission(store, p3.id, false, { reason: "Too risky." });
  assert.throws(() => answerPermission(store, p3.id, true), /already denied/);
  await idle();
  assert.match((got.shred as { message: string }).message, /The owner denied this: Too risky\./);

  store.enqueue(pam.id, { source: "owner", from: "owner", text: "ASK curl" });
  await idle();
  assert.match((got.curl as { message: string }).message, /Nobody answered within/);
  assert.equal(store.permissionRequests().at(-1)!.status, "expired");
  await engine.stop();

  assert.equal(ruleFor("Bash", { command: "npm run build" }), "Bash(npm:*)");
  assert.equal(ruleFor("Bash", { command: "cat a.txt; cd x && docker ps | grep y" }, ["cat", "cd", "grep"]), "Bash(docker:*)");
  assert.equal(ruleFor("Bash", { command: "$(evil) x" }), "Bash");
  assert.equal(ruleFor("WebFetch", { url: "x" }), "WebFetch");
});

test("a level changed during a turn holds at once: auto switches the session, all needs no answer", async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-level-")));
  store.init();
  const emp = store.addEmployee({ name: "Asha", role: "Builder" });
  const sig = new AbortController().signal;
  const { askPermission } = await import("../src/engine/permissions.ts");
  // The turn began under "ask"; the owner sets "auto" while a question waits, then allows it.
  const waiting = askPermission(store, emp, "Bash", { command: "docker ps" }, sig, 10, "ask");
  await new Promise((r) => setTimeout(r, 40));
  store.updateEmployee(emp.id, { permissions: "auto" });
  answerPermission(store, store.permissionRequests().find((p) => p.status === "open")!.id, true);
  assert.deepEqual(await waiting, { allow: true, mode: "auto" }, "the answer carries the switch to auto");
  assert.deepEqual(await askPermission(store, emp, "Bash", { command: "ls" }, sig, 10, "ask"), { allow: true, mode: "auto" });
  // Set to "all" while a question waits: it is closed without the owner.
  const second = askPermission(store, emp, "Bash", { command: "docker rm x" }, sig, 10, "ask");
  await new Promise((r) => setTimeout(r, 40));
  store.updateEmployee(emp.id, { permissions: "all" });
  assert.deepEqual(await second, { allow: true });
  assert.equal(store.permissionRequests().filter((p) => p.status === "open").length, 0);
  assert.deepEqual(await askPermission(store, emp, "Bash", { command: "docker rm y" }, sig, 10, "ask"), { allow: true });
});

test("work that cannot be committed is never thrown away when a working copy is retired", async () => {
  const { execFileSync } = await import("node:child_process");
  const { addProject, ensureWorkspace, retireWorkspace, treeDir, repoDir } = await import("../src/engine/projects.ts");
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-keep-")));
  store.init();
  addProject(store, "app");
  const pam = store.addEmployee({ name: "Pam", role: "Builder", project: "app", runtime: "sdk" });
  const tree = ensureWorkspace(store, pam).cwd;
  fs.writeFileSync(path.join(tree, "story.txt"), "unsaved work");
  // A git command killed half way leaves a lock: the office clears it and commits, and the work is on the branch.
  const lock = execFileSync("git", ["rev-parse", "--git-path", "index.lock"], { cwd: tree, encoding: "utf8" }).trim();
  fs.writeFileSync(path.resolve(tree, lock), "");
  assert.equal(retireWorkspace(store, pam), `office/${pam.id}`);
  assert.match(execFileSync("git", ["show", `office/${pam.id}:story.txt`], { cwd: repoDir(store, "app"), encoding: "utf8" }), /unsaved work/);
  // When the commit truly cannot be made, the folder and the branch stay.
  const jim = store.addEmployee({ name: "Jim", role: "Builder", project: "app", runtime: "sdk" });
  const tree2 = ensureWorkspace(store, jim).cwd;
  fs.writeFileSync(path.join(tree2, "notes.txt"), "more unsaved work");
  const objects = path.join(repoDir(store, "app"), ".git", "objects");
  fs.chmodSync(objects, 0o555);
  try {
    if (process.getuid?.() !== 0) {
      assert.throws(() => retireWorkspace(store, jim), /could not be committed/);
      assert.equal(fs.readFileSync(path.join(treeDir(store, "app", jim.id), "notes.txt"), "utf8"), "more unsaved work");
    }
  } finally { fs.chmodSync(objects, 0o755); }
});
