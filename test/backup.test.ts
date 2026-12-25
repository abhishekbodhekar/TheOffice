// Backup and restore. Fake runtime; real git and tar in temporary folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { ownerSay, sendMessage } from "../src/engine/mail.ts";
import { addProject, branchOf, repoDir, treeDir } from "../src/engine/projects.ts";
import { backup, listFiles, restore } from "../src/backup.ts";
import { Auth } from "../src/web/auth.ts";
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `office-${name}-`));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** An office with a team, a git project, mail, a task, sessions and an attached file. */
async function busyOffice() {
  const store = new Store(path.join(tmp("src"), "data"));
  store.init();
  // The project has a remote, as a real one has on GitHub: a bare repository beside the office.
  const origin = path.join(tmp("origin"), "site.git");
  const seed = tmp("seed");
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "the site\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-q", "-m", "start");
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  addProject(store, "site", { git: origin });
  addProject(store, "scratch"); // and one with no remote at all
  fs.writeFileSync(path.join(repoDir(store, "scratch"), "idea.txt"), "only here\n");
  const stanley = store.addEmployee({ name: "Stanley", role: "Manager" });
  const pam = store.addEmployee({ name: "Pam", role: "Builder", reportsTo: stanley.id, project: "site" });
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId !== pam.id) return;
    fs.writeFileSync(path.join(req.cwd, "page.txt"), "the page\n");
    fs.mkdirSync(path.join(req.cwd, "node_modules", "big"), { recursive: true });
    fs.writeFileSync(path.join(req.cwd, "node_modules", "big", "index.js"), "x".repeat(5000));
    git(req.cwd, "add", "page.txt");
    git(req.cwd, "commit", "-q", "-m", "page");
    git(req.cwd, "push", "-q", "origin", "HEAD"); // pushed: this comes back after a restore
    fs.writeFileSync(path.join(req.cwd, "draft.txt"), "never pushed\n");
    git(req.cwd, "add", "draft.txt");
    git(req.cwd, "commit", "-q", "-m", "draft"); // not pushed: this does not
    await req.tools.find((t) => t.name === "task_update")!.run({ title: "Build the page", status: "done" });
    fs.appendFileSync(path.join(store.employeeDir(pam.id), "memory.md"), "- The code word is KIWI.\n");
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  const src = path.join(os.tmpdir(), `office-brief-${process.pid}.txt`);
  fs.writeFileSync(src, "the brief");
  const att = store.saveUpload(pam.id, "m-brief", src);
  ownerSay(store, pam.id, "Build the page.", [att], "m-brief");
  sendMessage(store, stanley.id, { to: pam.id, type: "inform", subject: "FYI", body: "Good luck.", work: "page" });
  await engine.settle();
  new Auth(store).setOwner("abhi", "a long password");
  new Auth(store).login("abhi", "a long password");
  return { store, stanley, pam, origin };
}

test("a backup restored at a different path brings back every employee, message, memory and session, and clones the projects again", async () => {
  const { store, pam, stanley, origin } = await busyOffice();
  const { file, manifest } = await backup(store, { pidStarted: () => null });
  assert.ok(file.startsWith(store.p("backups")));
  assert.equal(manifest.counts.employees, 2);
  assert.equal(manifest.counts.sessions, 1); // Pam only: the notice to her manager does not start a turn
  assert.ok(manifest.counts.messages >= 2);
  // No project code is in a backup: not the clone, not a working copy. The projects are noted with their remote.
  assert.ok(!Object.keys(manifest.files).some((f) => f.startsWith("backups/") || f.startsWith("projects/")));
  assert.deepEqual(manifest.projects, [{ name: "scratch", git: true, remote: null }, { name: "site", git: true, remote: origin }]);
  assert.ok(manifest.leftOut.some((x) => x.startsWith("projects/site/") && x.includes(origin)), "what is left out is named");
  assert.ok(manifest.leftOut.some((x) => x.startsWith("projects/scratch/") && /no remote address/.test(x)));
  await backup(store, { pidStarted: () => null }); // a second backup does not swallow the first
  assert.equal(fs.readdirSync(store.p("backups")).filter((n) => n.endsWith(".tar.gz")).length, 2);

  const target = path.join(tmp("dst"), "somewhere", "else");
  assert.ok(!target.startsWith(store.root));
  const report = restore(file, target);
  assert.equal(report.ok, true, JSON.stringify(report, null, 1));
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.changed, []);
  assert.equal(report.counts.found.employees, 2);
  assert.ok(report.next.some((n) => /CLAUDE_CODE_OAUTH_TOKEN/.test(n)));

  const s2 = new Store(target);
  assert.deepEqual(s2.employees().map((e) => e.name), ["Stanley", "Pam"]);
  assert.equal(s2.state(pam.id).sessionId, store.state(pam.id).sessionId);
  assert.ok(fs.existsSync(s2.transcript(pam.id, s2.state(pam.id).sessionId!)));
  assert.match(fs.readFileSync(path.join(s2.employeeDir(pam.id), "memory.md"), "utf8"), /KIWI/);
  assert.equal(fs.readFileSync(path.join(s2.employeeDir(pam.id), "uploads", "m-brief", path.basename(`office-brief-${process.pid}.txt`)), "utf8"), "the brief");
  assert.equal(s2.tasks()[0]!.title, "Build the page");
  assert.equal(s2.messages().length, store.messages().length);
  assert.equal(s2.readRecord(pam.id, s2.state(pam.id).sessionId).length, store.readRecord(pam.id, store.state(pam.id).sessionId).length);
  assert.ok(fs.existsSync(s2.p("restore-report.json")));
  assert.equal(JSON.parse(fs.readFileSync(s2.p("auth.json"), "utf8")).sessions.length, 0, "old login sessions are dropped; the password stays");
  assert.ok(!("error" in new Auth(s2).login("abhi", "a long password")));

  // The projects are made again: the one with a remote is cloned, the one without comes back empty, and the report says so.
  assert.deepEqual(report.projects, { cloned: ["site"], notCloned: [], empty: ["scratch"] });
  assert.ok(report.next.some((n) => /cloned again from its remote \(site\)/.test(n) && /never pushed is gone/.test(n)));
  assert.ok(report.next.some((n) => /no remote address/.test(n) && /scratch/.test(n)));
  assert.equal(fs.readFileSync(path.join(repoDir(s2, "site"), "README.md"), "utf8"), "the site\n");
  assert.ok(!fs.existsSync(path.join(repoDir(s2, "scratch"), "idea.txt")), "code with no remote is not in a backup");
  assert.ok(!fs.existsSync(treeDir(s2, "site", pam.id)), "a working copy is made on the employee's first turn");

  // And the restored office runs: the employee carries on in its old session, in a new working copy
  // on its own branch. What it had pushed is there; what it never pushed is gone.
  const rt = new FakeRuntime();
  const engine = new Engine(s2, rt, { procs: noProcs });
  ownerSay(s2, pam.id, "What were you working on?");
  await engine.settle();
  const call = rt.calls.find((c) => c.employeeId === pam.id)!;
  const tree = treeDir(s2, "site", pam.id);
  assert.equal(call.resume, store.state(pam.id).sessionId);
  assert.equal(call.cwd, tree);
  assert.equal(git(tree, "branch", "--show-current"), branchOf(pam.id));
  assert.equal(fs.readFileSync(path.join(tree, "page.txt"), "utf8"), "the page\n");
  assert.ok(!fs.existsSync(path.join(tree, "draft.txt")));
  fs.writeFileSync(path.join(tree, "more.txt"), "after restore\n");
  git(tree, "add", "more.txt");
  git(tree, "commit", "-q", "-m", "after restore");
  assert.match(git(repoDir(s2, "site"), "log", "--oneline", branchOf(pam.id)), /after restore/);
  assert.ok(stanley.id);
});

test("a restore says what is missing or changed, refuses a full folder, and keeps the old one aside on replace", async () => {
  const { store, pam } = await busyOffice();
  const { file } = await backup(store, { pidStarted: () => null, out: path.join(tmp("out"), "b.tar.gz") });

  // Damage a copy of the backup: drop Pam's transcript and change her memory file.
  const work = tmp("damage");
  execFileSync("tar", ["-xzf", file, "-C", work]);
  const transcript = path.relative(store.root, store.transcript(pam.id, store.state(pam.id).sessionId!));
  fs.unlinkSync(path.join(work, transcript));
  fs.appendFileSync(path.join(work, "employees", pam.id, "memory.md"), "tampered\n");
  const damaged = path.join(tmp("out"), "damaged.tar.gz");
  execFileSync("tar", ["-czf", damaged, "-C", work, "."]);

  const target = path.join(tmp("dst"), "data");
  const report = restore(damaged, target);
  assert.equal(report.ok, false);
  assert.deepEqual(report.missing, [transcript]);
  assert.deepEqual(report.changed, [`employees/${pam.id}/memory.md`]);
  assert.deepEqual(report.employeesWithoutTranscript, [pam.id]);
  assert.equal(report.counts.found.sessions, report.counts.expected.sessions - 1);

  assert.throws(() => restore(file, target), /is not empty/);
  const again = restore(file, target, { replace: true });
  assert.equal(again.ok, true);
  const kept = fs.readdirSync(path.dirname(target)).filter((n) => n.startsWith("data.before-restore-"));
  assert.equal(kept.length, 1, "the old folder is kept beside the new one");

  const notOurs = path.join(tmp("out"), "x.tar.gz");
  execFileSync("tar", ["-czf", notOurs, "-C", work, "registry.json"]);
  assert.throws(() => restore(notOurs, path.join(tmp("dst"), "d")), /not a backup of The Office/);

  const m = JSON.parse(fs.readFileSync(path.join(work, "office-manifest.json"), "utf8"));
  fs.writeFileSync(path.join(work, "office-manifest.json"), JSON.stringify({ ...m, formatVersion: 99 }));
  const newer = path.join(tmp("out"), "newer.tar.gz");
  execFileSync("tar", ["-czf", newer, "-C", work, "."]);
  assert.throws(() => restore(newer, path.join(tmp("dst"), "d")), /newer version/);
});

test("a backup while the server runs: new turns are held, a long turn is cut, and it carries on afterwards", async () => {
  const store = new Store(path.join(tmp("live"), "data"));
  store.init();
  const pam = store.addEmployee({ name: "Pam", role: "r" });
  const jim = store.addEmployee({ name: "Jim", role: "r" });
  let long = true;
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId === pam.id && long) { long = false; await new Promise<void>((r) => req.signal.addEventListener("abort", () => r())); }
  });
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10 });
  engine.start();
  fs.writeFileSync(store.p("server.lock"), JSON.stringify({ pid: 4242, started: "then" }));
  // The office's own engine programs are made for this machine and installed again on demand: never in a backup.
  fs.mkdirSync(store.p("engines/codex-0.177.4/node_modules/.bin"), { recursive: true });
  fs.writeFileSync(store.p("engines/codex-0.177.4/node_modules/.bin/codex"), "#!/bin/sh\n");
  ownerSay(store, pam.id, "A long job.");
  while (!store.state(pam.id).lock) await sleep(10);

  let heldDuring = 0;
  const watcher = setInterval(() => {
    if (fs.existsSync(store.p("hold.json")) && !store.queue(jim.id).length && !heldDuring) store.enqueue(jim.id, { source: "schedule", from: "x", text: "during the backup" });
    if (fs.existsSync(store.p("hold.json")) && store.state(jim.id).lock) heldDuring++;
  }, 5);
  const { file, manifest } = await backup(store, { pidStarted: () => "then", waitMs: 80, out: path.join(tmp("out"), "live.tar.gz") });
  clearInterval(watcher);
  assert.deepEqual(manifest.interrupted, [pam.id]);
  assert.equal(heldDuring, 0, "no turn started while the backup was being made");
  assert.ok(!fs.existsSync(store.p("hold.json")));
  assert.ok(!Object.keys(manifest.files).some((f) => f === "server.lock" || f === "hold.json" || f.startsWith("control/")));
  assert.ok(!Object.keys(manifest.files).some((f) => f.startsWith("engines/")), "the engines folder is left out");

  // Afterwards the floor runs again: Jim's held turn, and Pam's recovery.
  while (store.state(jim.id).turns < 1 || store.state(pam.id).turns < 1) await sleep(10);
  await engine.stop();
  assert.match(rt.calls.filter((c) => c.employeeId === pam.id).at(-1)!.prompt, /A long job\.[\s\S]*Recovery notice/);

  // The backup itself holds the recovery notice, so a restored office tells Pam too.
  const target = path.join(tmp("dst"), "data");
  const report = restore(file, target);
  assert.equal(report.ok, true);
  assert.deepEqual(report.interruptedAtBackup, [pam.id]);
  const s2 = new Store(target);
  assert.equal(s2.state(pam.id).lock, null);
  assert.ok(s2.queue(pam.id).some((i) => i.source === "recovery"));
});

/** A .tar.gz written here, entry by entry, so the test does not depend on what the machine's own tar adds or reads. */
function tarGz(out: string, entries: { name: string; data?: Buffer; link?: string }[]): void {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const h = Buffer.alloc(512);
    let name = e.name;
    let prefix = "";
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf("/", 155);
      prefix = name.slice(0, cut);
      name = name.slice(cut + 1);
    }
    assert.ok(Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155, `name fits: ${e.name}`);
    const data = e.data ?? Buffer.alloc(0);
    h.write(name, 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(e.link !== undefined ? "2" : "0", 156);
    if (e.link !== undefined) h.write(e.link, 157);
    h.write("ustar\0" + "00", 257);
    h.write(prefix, 345);
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  fs.writeFileSync(out, zlib.gzipSync(Buffer.concat(blocks)));
}

test("a backup made on a Mac restores on Linux: the hidden companion files tar adds there are dropped", async () => {
  const { store } = await busyOffice();
  const { file, manifest } = await backup(store, { pidStarted: () => null, out: path.join(tmp("out"), "b.tar.gz") });
  const work = tmp("mac");
  execFileSync("tar", ["-xzf", file, "-C", work]);

  // What the tar of macOS wrote before the fix: a "._name" entry before every file.
  const entries: { name: string; data?: Buffer; link?: string }[] = [
    { name: "._office-manifest.json", data: Buffer.from("Mac OS X        ") },
    { name: "office-manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
  ];
  for (const [f, sum] of Object.entries(manifest.files)) {
    if (sum.startsWith("link:")) { entries.push({ name: f, link: sum.slice(5) }); continue; }
    // The companion comes first, as the tar of macOS writes it.
    entries.push({ name: path.posix.join(path.posix.dirname(f), `._${path.posix.basename(f)}`), data: Buffer.from("Mac OS X        ") });
    entries.push({ name: f, data: fs.readFileSync(path.join(work, f)) });
  }
  assert.ok(entries.length > 2 * 10);
  const fromMac = path.join(tmp("out"), "mac.tar.gz");
  tarGz(fromMac, entries);

  const target = path.join(tmp("dst"), "data");
  const report = restore(fromMac, target);
  assert.equal(report.ok, true, JSON.stringify(report, null, 1));
  assert.equal(report.counts.found.files, report.counts.expected.files);
  assert.equal(report.counts.found.sessions, report.counts.expected.sessions);
  const left = execFileSync("find", [target, "-name", "._*"], { encoding: "utf8" }).trim();
  assert.equal(left, "", "no companion file is left");
});

test("only the newest backups are kept in the office's folder, up to the number in Settings; one written elsewhere is left alone", async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-keep-")));
  store.init();
  store.addEmployee({ name: "Pam", role: "Builder" });
  store.saveSettings({ ...store.settings(), backupsKeep: 2 });
  const dir = store.p("backups");
  const names = () => fs.readdirSync(dir).filter((n) => n.endsWith(".tar.gz")).sort();
  const age = (file: string, minutesAgo: number) => { const t = new Date(Date.now() - minutesAgo * 60_000); fs.utimesSync(file, t, t); };

  // An old scheduled backup and an old one the owner made: both count.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "office-auto-20260101T000000Z.tar.gz"), "old scheduled");
  fs.writeFileSync(path.join(dir, "office-2026-01-02T00-00-00-000Z.tar.gz"), "old own");
  fs.writeFileSync(path.join(dir, "notes.txt"), "not a backup");
  age(path.join(dir, "office-auto-20260101T000000Z.tar.gz"), 300);
  age(path.join(dir, "office-2026-01-02T00-00-00-000Z.tar.gz"), 200);

  // One written elsewhere removes nothing.
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "office-out-")), "mine.tar.gz");
  await backup(store, { out: outside, pidStarted: () => null });
  assert.equal(names().length, 2);
  assert.ok(fs.existsSync(outside));

  // A new one in the folder: three there, two kept, the oldest goes.
  const said: string[] = [];
  const first = await backup(store, { pidStarted: () => null, say: (l) => { said.push(l); } });
  assert.deepEqual(names(), ["office-2026-01-02T00-00-00-000Z.tar.gz", path.basename(first.file)].sort());
  assert.ok(said.some((l) => /Removed 1 older backup\(s\); the newest 2 are kept/.test(l)));
  assert.ok(fs.existsSync(path.join(dir, "notes.txt")), "a file that is not a backup is never removed");

  // And again: the owner's old one goes too. The newest is always kept, even with a senseless number.
  age(first.file, 5);
  store.saveSettings({ ...store.settings(), backupsKeep: 0 });
  const second = await backup(store, { pidStarted: () => null });
  assert.deepEqual(names(), [path.basename(second.file)]);
  assert.ok(fs.existsSync(outside));
});

test("a restore that cannot reach a project's remote says so, leaves no half-made project, and names the command to run later", async () => {
  const { store, pam, origin } = await busyOffice();
  const { file } = await backup(store, { pidStarted: () => null });
  fs.rmSync(origin, { recursive: true, force: true }); // the new machine has no access yet
  const target = path.join(tmp("dst"), "data");
  const report = restore(file, target);
  assert.equal(report.ok, true, "everything that is in the backup came back");
  assert.deepEqual(report.projects.cloned, []);
  assert.equal(report.projects.notCloned.length, 1);
  assert.equal(report.projects.notCloned[0]!.name, "site");
  assert.ok(report.next.some((n) => n.includes(`office project add site --git ${origin}`)));
  const s2 = new Store(target);
  assert.ok(!fs.existsSync(s2.p("projects", "site")), "a failed clone leaves no empty project behind");
  assert.match(fs.readFileSync(path.join(s2.employeeDir(pam.id), "memory.md"), "utf8"), /KIWI/);
});

test("a name and password inside a remote address never reach a backup", async () => {
  const store = new Store(path.join(tmp("cred"), "data"));
  store.init();
  addProject(store, "site");
  git(repoDir(store, "site"), "remote", "add", "origin", "https://someone:s3cret-token@example.com/team/site.git");
  const { manifest, file } = await backup(store, { pidStarted: () => null });
  assert.equal(manifest.projects![0]!.remote, "https://example.com/team/site.git");
  assert.ok(!JSON.stringify(manifest).includes("s3cret-token"));
  assert.ok(!zlib.gunzipSync(fs.readFileSync(file)).includes("s3cret-token"));
});

test("a backup leaves out what a tool makes again and files over the cap, names each one, and keeps notes, scripts and records", async () => {
  const store = new Store(path.join(tmp("skip"), "data"));
  store.init();
  const kay = store.addEmployee({ name: "Kay", role: "Designer" });
  const dir = store.employeeDir(kay.id);
  const put = (rel: string, bytes = 10) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x".repeat(bytes)); };
  put("work/theme/tools/check.mjs");                                // a hand-written script: kept
  put("work/theme/tools/node_modules/playwright/index.js", 3000);   // remade by npm ci
  put("work/theme/tools/browsers/chromium-1148/chrome", 5000);      // Playwright browsers, known by what they hold
  put("work/theme/tools/browsers/ffmpeg-1011/ffmpeg", 100);
  put("work/theme/tools/browsers/.links/abc", 1);
  put("carried/browsers/notes.txt");                                // a folder called browsers that is not one: kept
  put("carried/dist/game.js");                                      // build output: kept
  put("work/py/.venv/pyvenv.cfg"); put("work/py/.venv/lib/x.py", 200);
  put("work/py/venv/notes.md");                                     // no pyvenv.cfg: kept
  put("work/py/__pycache__/x.pyc"); put("work/.cache/a"); put("work/app/.next/b"); put("work/app/.vite/c");
  put("tools/pg/postgres", 400);                                    // Toby's kind of folder: kept unless the owner lists it
  put("work/big.bin", 2 * 1024 * 1024);                             // over a 1 MB cap
  put("uploads/m-1/huge.zip", 2 * 1024 * 1024);                     // the office's own record: never capped
  fs.appendFileSync(path.join(dir, "memory.md"), "y".repeat(2 * 1024 * 1024)); // notes: never capped
  const transcript = store.transcript(kay.id, "s-1");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "z".repeat(2 * 1024 * 1024));        // conversations: never capped
  store.saveSettings({ ...store.settings(), backupMaxFileMb: 1 });

  const said: string[] = [];
  const { file, manifest } = await backup(store, { pidStarted: () => null, say: (l) => said.push(l) });
  const rel = (p: string) => `employees/${kay.id}/${p}`;
  const inBackup = Object.keys(manifest.files);
  for (const kept of ["work/theme/tools/check.mjs", "carried/browsers/notes.txt", "carried/dist/game.js", "work/py/venv/notes.md", "tools/pg/postgres", "uploads/m-1/huge.zip", "memory.md"])
    assert.ok(inBackup.includes(rel(kept)), `kept: ${kept}`);
  assert.ok(inBackup.some((f) => f.startsWith("claude-home/projects/")), "the conversation is kept");
  const left = Object.fromEntries(manifest.skipped!.map((x) => [x.path, x]));
  for (const gone of ["work/theme/tools/node_modules/", "work/theme/tools/browsers/", "work/py/.venv/", "work/py/__pycache__/", "work/.cache/", "work/app/.next/", "work/app/.vite/", "work/big.bin"]) {
    assert.ok(left[rel(gone)], `left out: ${gone}`);
    assert.ok(!inBackup.some((f) => f.startsWith(rel(gone))), `not in the backup: ${gone}`);
  }
  assert.equal(left[rel("work/theme/tools/browsers/")]!.bytes, 5101, "a folder's size counts everything in it");
  assert.match(left[rel("work/big.bin")]!.why, /larger than 1 MB/);
  assert.equal(manifest.skipped![0]!.path, rel("work/big.bin"), "largest first");
  // Named everywhere: the manifest's readable list, what the backup says, and the summary beside it.
  assert.ok(manifest.leftOut.some((x) => x.startsWith(rel("work/theme/tools/browsers/")) && /playwright/.test(x)));
  assert.ok(said.some((l) => /^Left out as remade by a tool or too large: 8 item\(s\)/.test(l) && l.includes("and 3 more")), said.join("\n"));
  const summary = JSON.parse(fs.readFileSync(`${file}.json`, "utf8"));
  assert.equal(summary.skipped.length, 8);
  assert.equal(summary.skippedBytes, manifest.skipped!.reduce((n, x) => n + x.bytes, 0));
  // Toby's kind of folder goes only when the owner lists it; 0 turns the cap off.
  store.saveSettings({ ...store.settings(), backupMaxFileMb: 0, backupSkip: ["employees/*/tools/pg"] });
  const second = await backup(store, { pidStarted: () => null });
  const left2 = second.manifest.skipped!.map((x) => x.path);
  assert.ok(left2.includes(rel("tools/pg/")) && !left2.includes(rel("work/big.bin")));
  assert.equal(second.manifest.skipped!.find((x) => x.path === rel("tools/pg/"))!.why, "left out in Settings");
  // The summary goes with its backup when the backup is pruned.
  store.saveSettings({ ...store.settings(), backupsKeep: 1 });
  const third = await backup(store, { pidStarted: () => null });
  assert.deepEqual(fs.readdirSync(store.p("backups")).filter((n) => n.endsWith(".json")), [`${path.basename(third.file)}.json`]);
  assert.ok(!fs.existsSync(`${file}.json`));

  // A restore does not count them as missing, and says how to make them again.
  const report = restore(third.file, path.join(tmp("skip-restore"), "data"));
  assert.deepEqual(report.missing, []);
  assert.ok(report.ok, JSON.stringify(report.counts));
  assert.ok(report.leftOut.some((x) => x.startsWith(rel("tools/pg/"))));
  assert.ok(report.next.some((x) => /npm ci/.test(x) && /playwright install/.test(x)));
});

test("a reviewer's checkout under review/ is left out of a backup; other things there are kept", async () => {
  const store = new Store(path.join(tmp("review-skip"), "data"));
  store.init();
  const boss = store.addEmployee({ name: "Jan", role: "lead" });
  const dir = store.employeeDir(boss.id);
  const put = (rel: string, bytes = 10) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x".repeat(bytes)); };
  put("review/r-1/.git/HEAD"); put("review/r-1/src/a.ts", 4000);   // a checkout: left out
  put("review/notes.md");                                           // notes: kept
  put("review/plain/x.md");                                         // a folder with no .git: kept
  put("work/r-2/.git/HEAD");                                        // a repository elsewhere: kept
  const { manifest } = await backup(store, { pidStarted: () => null });
  const rel = (p: string) => `employees/${boss.id}/${p}`;
  const files = Object.keys(manifest.files);
  assert.ok(!files.some((f) => f.startsWith(rel("review/r-1/"))));
  for (const kept of ["review/notes.md", "review/plain/x.md", "work/r-2/.git/HEAD"]) assert.ok(files.includes(rel(kept)), kept);
  const left = manifest.skipped!.find((x) => x.path === rel("review/r-1/"))!;
  assert.match(left.why, /review checkout/);
  assert.equal(left.bytes, 4010);
});

test("OpenCode's folder never goes in a backup (its login, settings, caches); of Codex's folder only the conversations", async () => {
  const store = new Store(path.join(tmp("tool-homes"), "data"));
  store.init();
  const put = (rel: string) => { const f = store.p(rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x"); };
  for (const f of ["opencode-home/data/opencode/auth.json", "opencode-home/employees/e1/opencode.json", "opencode-home/db/e1.db",
    "opencode-home/config/opencode/node_modules/@opencode-ai/plugin/package.json", "opencode-home/logs/e1.log",
    "codex-home/auth.json", "codex-home/config.toml", "codex-home/sessions/2026/12/17/rollout-1.jsonl"]) put(f);
  const { manifest } = await backup(store, { pidStarted: () => null });
  const files = Object.keys(manifest.files);
  assert.ok(!files.some((f) => f.startsWith("opencode-home")), files.filter((f) => f.startsWith("opencode-home")).join(", "));
  assert.ok(files.includes("codex-home/sessions/2026/12/17/rollout-1.jsonl"));
  assert.ok(!files.includes("codex-home/auth.json") && !files.includes("codex-home/config.toml"));
});

test("an OpenCode employee's conversations go in a backup as a consistent copy of its database, even while it is open, and come back on a restore", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const store = new Store(path.join(tmp("oc-db"), "data"));
  store.init();
  const oscar = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode" });
  const nora = store.addEmployee({ name: "Nora", role: "Clerk", engine: "opencode" });
  store.setState(oscar.id, { sessionId: "ses_1" });
  const db = path.join(store.opencodeHome(), "db");
  fs.mkdirSync(db, { recursive: true });
  // Oscar's database is open, as a running OpenCode server holds it, in WAL mode, with rows written after it opened.
  const live = new DatabaseSync(path.join(db, `${oscar.id}.db`));
  live.exec("PRAGMA journal_mode = WAL; CREATE TABLE message (id TEXT, text TEXT)");
  for (let i = 0; i < 50; i++) live.prepare("INSERT INTO message VALUES (?, ?)").run(`m${i}`, `line ${i}`);
  // OpenCode's own sign-ins live in tables of the same database: they never reach a backup, not even in free pages.
  live.exec("CREATE TABLE account (id TEXT, email TEXT, access_token TEXT, refresh_token TEXT); CREATE TABLE credential (id TEXT, value TEXT)");
  live.prepare("INSERT INTO account VALUES ('a1', 'someone@example.com', 'ACCESS-TOKEN-PLANTED', 'REFRESH-TOKEN-PLANTED')").run();
  live.prepare("INSERT INTO credential VALUES ('c1', 'CREDENTIAL-PLANTED')").run();
  // Nora's is not a database at all: it is named, and the backup goes on. The Settings page's server's and a stranger's are not taken.
  fs.writeFileSync(path.join(db, `${nora.id}.db`), "not a database");
  for (const f of ["_settings.db", "someone-gone.db"]) fs.writeFileSync(path.join(db, f), "x");
  fs.mkdirSync(path.join(store.opencodeHome(), "data", "opencode"), { recursive: true });
  fs.writeFileSync(path.join(store.opencodeHome(), "data", "opencode", "auth.json"), "{}");
  // A copy a crashed backup left staged is not taken for a fresh one.
  fs.mkdirSync(store.p("opencode-db"), { recursive: true });
  fs.writeFileSync(store.p("opencode-db", "stale.db"), "old");
  assert.ok(!listFiles(store.root).files.some((f) => f.startsWith("opencode-db")), "a staged copy is never listed as the office's own file");

  const out = path.join(tmp("oc-db-out"), "b.tar.gz");
  const { manifest } = await backup(store, { pidStarted: () => null, out });
  live.close();
  const files = Object.keys(manifest.files);
  assert.deepEqual(files.filter((f) => f.startsWith("opencode")), [`opencode-db/${oscar.id}.db`], "only the employees' copies, never the login");
  assert.ok(manifest.leftOut.some((l) => l.startsWith(`opencode-home/db/${nora.id}.db`) && /could not be copied/.test(l)), manifest.leftOut.join(" | "));
  assert.ok(!fs.existsSync(store.p("opencode-db")), "the staged copies are gone");
  const listed = execFileSync("tar", ["-t", "-z", "-f", out], { encoding: "utf8" }).split("\n");
  assert.ok(listed.includes(`opencode-db/${oscar.id}.db`) && !listed.some((l) => l.startsWith("opencode-home")));

  const back = path.join(tmp("oc-db-back"), "data");
  const report = restore(out, back);
  assert.ok(report.ok, JSON.stringify({ missing: report.missing, changed: report.changed, noTranscript: report.employeesWithoutTranscript }));
  const restored = path.join(back, "opencode-home", "db", `${oscar.id}.db`);
  assert.equal(fs.statSync(restored).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(restored)).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(path.join(back, "opencode-db")), "nothing left staged after a restore");
  const raw = zlib.gunzipSync(fs.readFileSync(out)).toString("latin1");
  for (const w of ["ACCESS-TOKEN-PLANTED", "REFRESH-TOKEN-PLANTED", "CREDENTIAL-PLANTED", "someone@example.com"]) assert.ok(!raw.includes(w), `${w} is not in the backup's bytes`);
  const again = new DatabaseSync(restored, { readOnly: true });
  for (const t of ["account", "credential"]) assert.equal((again.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n, 0, `${t} is empty in the copy`);
  assert.equal((again.prepare("SELECT count(*) AS n FROM message").get() as { n: number }).n, 50, "every row, those written while it was open too");
  again.close();
  assert.ok(!fs.existsSync(path.join(back, "opencode-home", "data")), "no login came back");
});
