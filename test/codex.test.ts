// Codex employees, with a stand-in for `codex app-server` (test/fake-codex.mjs). No Codex calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { CodexRuntime, codexModel, codexServers, codexSkills, gitWritable, patchFiles, patchText } from "../src/runtime/codex.ts";
import { addProject, repoDir, treeDir } from "../src/engine/projects.ts";
import { STARTER_DIR } from "../src/skills.ts";
import { officeConfig, sandboxProblem } from "../src/runtime/codex-home.ts";
import { CodexLogin } from "../src/runtime/codex-info.ts";
import { listFiles } from "../src/backup.ts";
import { readLines } from "../src/store/files.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { TurnRequest } from "../src/runtime/types.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
fs.chmodSync(FAKE, 0o755);
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };

function office(login = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-codex-"));
  const store = new Store(root);
  store.init();
  if (login) { fs.mkdirSync(store.codexHome(), { recursive: true }); fs.writeFileSync(path.join(store.codexHome(), "auth.json"), "{}"); }
  const claude = new FakeRuntime();
  const codex = new CodexRuntime(() => FAKE, () => null);
  const engine = new Engine(store, new RouterRuntime(claude, claude, codex), { procs: noProcs });
  return { store, engine, claude, codex };
}

const rolloutLines = (store: Store, id: string) => readLines<Record<string, any>>(store.codexTranscript(id));

test("a Codex employee's turn runs through Codex: the office's hook trusted, its standing text, its sandbox, its tools, its tokens", async () => {
  const { store, engine, claude } = office();
  const emp = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "codex" });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Do this.\nRUN: ls\nTOOL: send_message {\"to\":\"owner\",\"type\":\"inform\",\"subject\":\"Books\",\"body\":\"The books are done.\"}" });
  await engine.settle(20_000);

  assert.equal(claude.calls.length, 0, "Claude never ran");
  const st = store.state(emp.id);
  assert.equal(st.lastError, null);
  assert.match(st.sessionId ?? "", /^fake-thread-/);
  assert.equal(st.turns, 1);

  // The office's settings, with its hook trusted.
  const cfg = fs.readFileSync(path.join(store.codexHome(), "config.toml"), "utf8");
  assert.ok(cfg.startsWith("# Written by The Office"));
  assert.match(cfg, /\[hooks\.state\."[^"]+:pre_tool_use:0:0"\]\ntrusted_hash = "sha256:/);

  // What Codex was given: the standing text, the sandbox to its own folders, the owner's question policy.
  const start = rolloutLines(store, st.sessionId!).find((l) => l.start)!.start;
  assert.match(start.developerInstructions, /Oscar/);
  assert.equal(start.sandbox, "workspace-write");
  assert.equal(start.approvalPolicy, "on-request");
  assert.equal(start.config.web_search, "disabled", "Codex's own web search is off");
  assert.match(cfg, /^web_search = "disabled"$/m);
  assert.equal(start.model, undefined, "a Claude model name is not sent to Codex");
  const turn = rolloutLines(store, st.sessionId!).find((l) => l.turn)!.turn;
  assert.ok(turn.sandboxPolicy.writableRoots.includes(store.employeeDir(emp.id)));
  assert.equal(turn.sandboxPolicy.networkAccess, true);
  // Its working folder is untrusted for Codex, so the folder's own .codex settings never load.
  const spawned = fs.readFileSync(path.join(store.codexHome(), "fake-spawns.log"), "utf8").trim().split("\n").at(-1)!;
  const argv = JSON.parse(fs.readFileSync(path.join(store.codexHome(), `fake-argv-${spawned.split(" ")[0]}.json`), "utf8")) as string[];
  const cwd = spawned.slice(spawned.indexOf(" stdio ") + 7);
  assert.equal(argv[argv.indexOf(`projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`) - 1], "-c", JSON.stringify(argv));

  // The record: the command ran, the office tool answered, the turn ended with Codex's final words.
  const rec = store.readRecord(emp.id, st.sessionId);
  const results = rec.filter((e) => e.type === "tool_result") as Array<{ content: string; isError: boolean }>;
  assert.equal(results[0]!.content, "ran ls");
  assert.ok(!results[1]!.isError, results[1]!.content);
  assert.match(results[1]!.content, /Sent/i);
  assert.ok(rec.some((e) => e.type === "tool_use" && (e as any).name === "mcp__office__send_message"));
  const ended = rec.find((e) => e.type === "turn_ended") as any;
  assert.match(ended.result, /finished: ran ls; tool send_message/);

  // Tokens: input without the cached part, the cached part, the output.
  const use = readLines<Record<string, any>>(store.p("usage.jsonl")).at(-1)!;
  assert.deepEqual([use.input, use.cacheRead, use.output], [60, 40, 7]);

  // The next turn carries on the same thread.
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "And this.\nRUN: pwd" });
  await engine.settle(20_000);
  assert.equal(store.state(emp.id).sessionId, st.sessionId);
  assert.ok(rolloutLines(store, st.sessionId!).some((l) => l.resume?.threadId === st.sessionId));
});

test("on a git project a Codex employee may write what a commit needs, but not the repository's config or hooks", async () => {
  const { store, engine } = office();
  addProject(store, "site");
  const emp = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "codex", project: "site" });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Commit this." });
  await engine.settle(20_000);
  const st = store.state(emp.id);
  assert.equal(st.lastError, null);
  const roots: string[] = rolloutLines(store, st.sessionId!).find((l) => l.turn)!.turn.sandboxPolicy.writableRoots;
  const git = path.join(repoDir(store, "site"), ".git");
  const real = (p: string) => fs.realpathSync(p);
  assert.deepEqual(roots.map(real), [treeDir(store, "site", emp.id), store.employeeDir(emp.id),
    path.join(git, "worktrees", emp.id), path.join(git, "objects"), path.join(git, "refs"), path.join(git, "logs")].map(real));
  assert.deepEqual(gitWritable(store.employeeDir(emp.id)), [], "a folder that is no working copy adds nothing");
});

test("the office's boundary holds for Codex: a command that writes in a colleague's folder is blocked by the hook", async () => {
  const { store, engine } = office();
  const other = store.addEmployee({ name: "Angela", role: "Accountant" });
  const emp = store.addEmployee({ name: "Kevin", role: "Accountant", engine: "codex" });
  store.saveSettings({ ...store.settings(), permissionTimeoutMs: 100 });
  const target = path.join(store.employeeDir(other.id), "memory.md");
  store.enqueue(emp.id, { source: "owner", from: "owner", text: `RUN: rm ${target}` });
  await engine.settle(20_000);
  const rec = store.readRecord(emp.id, store.state(emp.id).sessionId);
  const r = rec.find((e) => e.type === "tool_result") as any;
  assert.match(r.content, /Blocked by hook/);
  assert.ok(rec.some((e) => e.type === "text" && /^\[The office refused a tool call: /.test((e as any).text)));
  assert.ok(fs.existsSync(target));
});

test("Codex's own file edits meet the office's boundary: a patch into a colleague's folder is refused, one into its own goes through", async () => {
  const { store, engine } = office();
  const other = store.addEmployee({ name: "Angela", role: "Accountant" });
  const emp = store.addEmployee({ name: "Kevin", role: "Accountant", engine: "codex" });
  store.saveSettings({ ...store.settings(), permissionTimeoutMs: 100 });
  const theirs = path.join(store.employeeDir(other.id), "notes.md");
  store.enqueue(emp.id, { source: "owner", from: "owner", text: `PATCH: ${theirs}\nPATCH: mine.md` });
  await engine.settle(20_000);
  assert.ok(!fs.existsSync(theirs), "the colleague's folder is untouched");
  assert.ok(fs.existsSync(path.join(store.employeeDir(emp.id), "mine.md")), "its own folder is written");
  const rec = store.readRecord(emp.id, store.state(emp.id).sessionId);
  assert.ok(rec.some((e) => e.type === "text" && /^\[The office refused a tool call: /.test((e as any).text)));
  const ended = rec.find((e) => e.type === "turn_ended") as any;
  assert.match(ended.result, /blocked patch .*notes\.md; patched mine\.md/);
});

test("a shell command carrying the patch marker is still judged as a command: a secret path is refused, an unlisted command is asked about", async () => {
  const { store, engine } = office();
  store.saveSettings({ ...store.settings(), permissionTimeoutMs: 150, permissions: "ask" });
  const emp = store.addEmployee({ name: "Kevin", role: "Accountant", engine: "codex" });
  const login = path.join(store.codexHome(), "auth.json");
  store.enqueue(emp.id, { source: "owner", from: "owner", text: `RUN: cat ${login} # *** Begin Patch\nRUN: curl -s http://example.invalid # *** Begin Patch` });
  await engine.settle(20_000);
  const rec = store.readRecord(emp.id, store.state(emp.id).sessionId);
  const ended = rec.find((e) => e.type === "turn_ended") as any;
  assert.match(ended.result, /blocked cat .*; blocked curl/);
  const asked = store.permissionRequests().filter((p) => p.from === emp.id);
  assert.equal(asked.length, 1, "the secret path is refused outright; curl is the owner's question");
  assert.match(asked[0]!.input, /curl/);
});

test("a Codex turn gets the office's skills where employees may read them, less the ones it may not use, and the project's CLAUDE.md", async () => {
  const { store, engine } = office();
  const emp = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "codex" });
  store.updateEmployee(emp.id, { skills: { spec: false } });
  // The owner's own "review" replaces the starter of that name; Codex's own bundled skill sits in codex-home.
  fs.mkdirSync(store.p("skills", "review"), { recursive: true });
  fs.writeFileSync(store.p("skills", "review", "SKILL.md"), "---\nname: review\ndescription: The owner's review.\n---\nBody.\n");
  const bundled = path.join(store.codexHome(), "skills", ".system", "imagegen");
  fs.mkdirSync(bundled, { recursive: true });
  fs.writeFileSync(path.join(bundled, "SKILL.md"), "---\nname: imagegen\ndescription: Codex's own.\n---\n");
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Hello." });
  await engine.settle(20_000);

  const st = store.state(emp.id);
  assert.equal(st.lastError, null);
  const line = rolloutLines(store, st.sessionId!).find((l) => l.start)!;
  assert.deepEqual(line.extraRoots, [STARTER_DIR, store.p("skills")]);
  assert.equal(line.argv[0], "-c");
  const off = line.argv[1] as string;
  assert.ok(off.startsWith("skills.config=["), off);
  assert.ok(off.includes(`{name="spec",enabled=false}`), "switched off for this employee");
  assert.ok(off.includes(`{path=${JSON.stringify(path.join(STARTER_DIR, "review", "SKILL.md"))},enabled=false}`), "the starter the owner replaced");
  assert.ok(!off.includes(JSON.stringify(store.p("skills", "review", "SKILL.md"))), "the owner's own stays on");
  assert.ok(off.includes(`{path=${JSON.stringify(path.join(bundled, "SKILL.md"))},enabled=false}`), "Codex's own, unreadable to employees");
  assert.ok(!off.includes(`name="office"`));
  assert.deepEqual(line.start.config.project_doc_fallback_filenames, ["CLAUDE.md"]);

  // Nothing to leave off: an empty list, which Codex takes.
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "office-codex-skills-"));
  assert.deepEqual(codexSkills([], bare, path.join(bare, "none"), path.join(bare, "none")), { roots: [], off: "skills.config=[]" });
});

test("patch text: the files a Codex patch names", () => {
  const p = "*** Begin Patch\n*** Update File: a/b.ts\n*** Move to: c/d.ts\n@@\n-x\n+y\n*** Delete File: e.md\n*** Add File: /abs/f.md\n+z\n*** End Patch";
  assert.deepEqual(patchFiles(p), ["a/b.ts", "c/d.ts", "e.md", "/abs/f.md"]);
  assert.equal(patchText({ command: p }), p);
  assert.equal(patchText({ command: "ls" }), null);
});

test("at \"ask\", a Codex shell command off the everyday list is the owner's question, as for Claude; at \"all\" it is not", async () => {
  const { store, engine } = office();
  store.saveSettings({ ...store.settings(), permissionTimeoutMs: 150, permissions: "ask" });
  const asker = store.addEmployee({ name: "Jim", role: "Sales", engine: "codex" });
  store.enqueue(asker.id, { source: "owner", from: "owner", text: "RUN: ls\nRUN: curl -s http://example.invalid" });
  await engine.settle(20_000);
  const asked = store.permissionRequests().filter((p) => p.from === asker.id);
  assert.equal(asked.length, 1, "ls is everyday; curl is asked about");
  assert.match(asked[0]!.input, /curl/);
  const ended = store.readRecord(asker.id, store.state(asker.id).sessionId).find((e) => e.type === "turn_ended") as any;
  assert.match(ended.result, /ran ls; blocked curl/);

  const trusted = store.addEmployee({ name: "Dwight", role: "Sales", engine: "codex", permissions: "all" });
  store.enqueue(trusted.id, { source: "owner", from: "owner", text: "RUN: curl -s http://example.invalid\nESCALATE: touch /outside" });
  await engine.settle(20_000);
  assert.equal(store.permissionRequests().filter((p) => p.from === trusted.id).length, 0, "no question at all");
  const done = store.readRecord(trusted.id, store.state(trusted.id).sessionId).find((e) => e.type === "turn_ended") as any;
  assert.match(done.result, /ran curl.*; escalated touch \/outside/);
});

test("Codex asking to leave its sandbox is the owner's question; unanswered, it is declined", async () => {
  const { store, engine } = office();
  const emp = store.addEmployee({ name: "Creed", role: "Quality", engine: "codex" });
  store.saveSettings({ ...store.settings(), permissionTimeoutMs: 150 });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "ESCALATE: curl -X POST http://example.invalid/x" });
  await engine.settle(20_000);
  assert.equal(store.permissionRequests().filter((p) => p.from === emp.id).length, 1);
  const r = store.readRecord(emp.id, store.state(emp.id).sessionId).find((e) => e.type === "tool_result") as any;
  assert.equal(r.content, "rejected by user");
});

test("a Codex turn that fails, or meets the plan's limit, says so", async () => {
  const { store, codex } = office();
  const emp = store.addEmployee({ name: "Meredith", role: "Supplies", engine: "codex" });
  const req = (prompt: string): TurnRequest => ({
    employeeId: emp.id, runtime: "sdk", engine: "codex", cwd: store.employeeDir(emp.id), configDir: store.claudeHome(), prompt, resume: null,
    model: "gpt-x", allowedTools: [], standing: "", signal: new AbortController().signal, tools: [], servers: {}, skillsOff: [], extraDirs: [],
    permissions: "ask", askPermission: async () => ({ allow: false, message: "no" }),
  });
  const failed = await codex.runTurn(req("FAIL"), () => {});
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /it went wrong/);
  const limited = await codex.runTurn(req("LIMIT"), () => {});
  assert.equal(limited.ok, false);
  assert.deepEqual(limited.limited, { resetsAt: 1800000000 * 1000 });
});

test("without a Codex login or program the turn fails with what the owner must do", async () => {
  const { store } = office(false);
  const emp = store.addEmployee({ name: "Toby", role: "HR", engine: "codex" });
  const base: TurnRequest = {
    employeeId: emp.id, runtime: "sdk", engine: "codex", cwd: store.employeeDir(emp.id), configDir: store.claudeHome(), prompt: "hi", resume: null,
    model: "", allowedTools: [], standing: "", signal: new AbortController().signal, tools: [], servers: {}, skillsOff: [], extraDirs: [],
    permissions: "ask", askPermission: async () => ({ allow: true }),
  };
  const noLogin = await new CodexRuntime(() => FAKE, () => null).runTurn(base, () => {});
  assert.match(noLogin.error ?? "", /not logged in.*CODEX_HOME=.*login --device-auth/);
  const noBin = await new CodexRuntime(() => null, () => null).runTurn(base, () => {});
  assert.match(noBin.error ?? "", /not installed/);
  fs.mkdirSync(store.codexHome(), { recursive: true });
  fs.writeFileSync(path.join(store.codexHome(), "auth.json"), "{}");
  const noSandbox = await new CodexRuntime(() => FAKE, () => sandboxProblem("linux", () => false)).runTurn(base, () => {});
  assert.match(noSandbox.error ?? "", /needs bubblewrap/);
  assert.ok(!fs.existsSync(path.join(store.codexHome(), "config.toml")), "Codex was never started");
  assert.equal(sandboxProblem("linux", () => true), null);
  assert.equal(sandboxProblem("darwin", () => false), null);
});

test("an employee's engine is set at hire and cannot be switched", () => {
  const { store } = office();
  const claudeOne = store.addEmployee({ name: "Phyllis", role: "Sales" });
  const codexOne = store.addEmployee({ name: "Stanley", role: "Sales", engine: "codex" });
  assert.throws(() => store.updateEmployee(claudeOne.id, { engine: "codex" }), /set at hire/);
  assert.throws(() => store.updateEmployee(codexOne.id, { engine: "claude" }), /set at hire/);
  assert.throws(() => store.updateEmployee(codexOne.id, { engine: undefined }), /set at hire/);
  assert.equal(store.updateEmployee(codexOne.id, { engine: "codex", role: "Big sales" }).engine, "codex", "naming the same engine is fine");
  assert.equal(store.employee(claudeOne.id)!.engine ?? "claude", "claude");
});

test("a backup keeps Codex's conversations and never its login or settings", () => {
  const { store } = office();
  const home = store.codexHome();
  fs.writeFileSync(path.join(home, "config.toml"), "x");
  fs.mkdirSync(path.join(home, "sessions", "2026", "12", "15"), { recursive: true });
  fs.writeFileSync(path.join(home, "sessions", "2026", "12", "15", "rollout-a-t1.jsonl"), "{}\n");
  const { files } = listFiles(store.root);
  assert.ok(files.includes("codex-home/sessions/2026/12/15/rollout-a-t1.jsonl"));
  assert.ok(!files.some((f) => f.startsWith("codex-home/") && !f.startsWith("codex-home/sessions/")), files.filter((f) => f.startsWith("codex-home")).join(", "));
});

test("the office's Codex settings, model names and tool servers", () => {
  const cfg = officeConfig("/usr/bin/node", "/opt/the office/bridge-client.mjs");
  assert.match(cfg, /command = "\/usr\/bin\/node '\/opt\/the office\/bridge-client.mjs' hook wait"/);
  assert.match(cfg, /env_vars = \["OFFICE_BRIDGE_URL", "OFFICE_EMPLOYEE", "OFFICE_BRIDGE_KEY"\]/);
  // A top-level key: before the first [table], or TOML puts it inside that table.
  assert.match(cfg.slice(0, cfg.indexOf("\n[")), /^check_for_update_on_startup = false$/m);
  assert.equal(codexModel("claude-opus-5-5"), null);
  assert.equal(codexModel("gpt-6-luna"), "gpt-6-luna");
  assert.deepEqual(codexServers({ a: { command: "x", args: ["1"], env: { K: "v" } }, b: { type: "http", url: "https://h", headers: { A: "b" } } }),
    { a: { command: "x", args: ["1"], env: { K: "v" } }, b: { url: "https://h", http_headers: { A: "b" } } });
});

test("a sign-in code nobody enters runs out, and stops its Codex", async () => {
  fs.chmodSync(FAKE, 0o755);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "office-codex-login-"));
  fs.writeFileSync(path.join(home, "fake-login-wait"), "");
  const login = new CodexLogin(() => home, () => FAKE, 300);
  assert.equal((await login.start()).state, "waiting");
  await new Promise((r) => setTimeout(r, 700));
  const v = login.get();
  assert.deepEqual([v.state, v.code, v.url], ["failed", null, null]);
  assert.match(v.error ?? "", /ran out/);
  assert.ok(!fs.existsSync(path.join(home, "auth.json")));
});

test("through the engine: a Codex employee set to run as a terminal works on its own app-server with Codex's terminal app on it; switched to the background its thread carries on; archived, both stop", async () => {
  const was = process.env.TMPDIR;
  // The stand-in's sockets, not /tmp's. Short: a socket's path may not pass 107 characters.
  process.env.TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "oc-"));
  const { store, engine, codex } = office();
  try {
    const emp = store.addEmployee({ name: "Kevin", role: "Accountant", engine: "codex", runtime: "terminal" });
    const until = async (ok: () => boolean, ms = 15_000) => {
      const end = Date.now() + ms;
      while (!ok()) { if (Date.now() > end) throw new Error("timed out"); engine.tick(); await new Promise((r) => setTimeout(r, 100)); }
    };
    // The employee's own Codex processes (not the ones that make Codex's folder ready, which run in it).
    const spawns = () => fs.readFileSync(path.join(store.codexHome(), "fake-spawns.log"), "utf8").trim().split("\n").map((l) => l.split(" ")).filter((x) => x[2] !== store.codexHome()).map((x) => x[1]);

    store.enqueue(emp.id, { source: "owner", from: "owner", text: "Hello.\nRUN: ls" });
    await engine.settle(20_000);
    const st = store.state(emp.id);
    assert.equal(st.lastError, null);
    const thread = st.sessionId!;
    assert.match(thread, /^fake-thread-/);
    const host = codex.hostPids()[emp.id];
    assert.ok(host, "its own app-server runs");
    await until(() => codex.has(emp.id));
    assert.deepEqual(spawns(), ["listen"]);

    store.updateEmployee(emp.id, { runtime: "sdk" });
    store.enqueue(emp.id, { source: "owner", from: "owner", text: "Now in the background.\nRUN: pwd" });
    await engine.settle(20_000);
    assert.equal(store.state(emp.id).lastError, null);
    assert.equal(store.state(emp.id).sessionId, thread, "the same thread");
    assert.deepEqual(codex.hostPids(), {});
    assert.ok(!codex.has(emp.id));
    assert.deepEqual(spawns(), ["listen", "stdio"]);

    store.updateEmployee(emp.id, { runtime: "terminal" });
    await until(() => codex.has(emp.id)); // the thread has turns: the terminal app opens on it at once
    assert.equal(codex.holds(emp.id), thread);
    store.updateEmployee(emp.id, { status: "archived" });
    await until(() => !codex.hostPids()[emp.id] && !codex.has(emp.id));
  } finally {
    await engine.stop();
    if (was === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = was;
  }
});
