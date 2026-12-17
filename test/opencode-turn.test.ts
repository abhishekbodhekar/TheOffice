// OpenCode employees, step 3 of docs/opencode-plan.md: a turn in the background on the employee's own server,
// with the stand-in (test/fake-opencode.mjs, its events cloned from the real 1.19.6's recordings). No OpenCode calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { OpenCodeServers } from "../src/runtime/opencode-server.ts";
import { OpenCodeRuntime, opencodeId, toolName } from "../src/runtime/opencode.ts";
import { OPENCODE_TESTED, PLUGIN_PACKAGE } from "../src/runtime/opencode-home.ts";
import { pidStarted, type Procs } from "../src/engine/proc.ts";
import { readLines } from "../src/store/files.ts";
import type { RuntimeEvent, TurnRequest } from "../src/runtime/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-opencode.mjs");
fs.chmodSync(FAKE, 0o755);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "office-octurn-"));
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("waited too long"); await wait(20); }
}

/** Everything made here is closed at the end, even after a failed test: nothing is left running. */
const made: OpenCodeRuntime[] = [];
const homes: string[] = [];
const strays: number[] = [];
after(async () => {
  await Promise.allSettled(made.map((r) => r.close()));
  for (const h of homes) for (const s of lines(h, "fake-starts.log")) { try { process.kill(-s.pid, "SIGKILL"); } catch { /* gone */ } }
  for (const pid of strays) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
});

function lines(home: string, file: string): any[] {
  try { return fs.readFileSync(path.join(home, file), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

/** The plugin package, as the office's own install would leave it: no npm in tests. */
async function fakeInstall(dir: string): Promise<void> {
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { [PLUGIN_PACKAGE]: OPENCODE_TESTED } }));
  const mod = path.join(dir, "node_modules", "@opencode-ai", "plugin");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, "package.json"), JSON.stringify({ name: PLUGIN_PACKAGE, version: OPENCODE_TESTED }));
}

function office(fake?: Record<string, unknown>) {
  const store = new Store(fs.mkdtempSync(path.join(TMP, "office-")));
  store.init();
  const home = store.opencodeHome();
  fs.mkdirSync(home, { recursive: true });
  homes.push(home);
  if (fake) fs.writeFileSync(path.join(home, "fake-opencode.json"), JSON.stringify(fake));
  const servers = new OpenCodeServers({ bin: () => FAKE, install: fakeInstall, startMs: 5_000, stopMs: 2_000 });
  const opencode = new OpenCodeRuntime({ servers, cutGraceMs: 400 });
  made.push(opencode);
  const claude = new FakeRuntime();
  const engine = new Engine(store, new RouterRuntime(claude, claude, null, opencode), { procs: noProcs });
  const problems: { id: string; text: string }[] = [];
  opencode.onLoose = (id, e) => { if (e.type === "problem") problems.push({ id, text: e.text }); };
  return { store, engine, claude, opencode, servers, home, problems };
}

function request(store: Store, employeeId: string, prompt: string, more: Partial<TurnRequest> = {}): TurnRequest {
  return {
    employeeId, runtime: "sdk", engine: "opencode", cwd: store.employeeDir(employeeId), configDir: store.claudeHome(), prompt, resume: null,
    model: "", allowedTools: [], standing: "", signal: new AbortController().signal, tools: [], servers: {}, skillsOff: [], extraDirs: [],
    // "all": these tests are about the turn; the levels have their own (opencode-levels.test.ts).
    permissions: "all", askPermission: async () => ({ allow: false, message: "no" }), ...more,
  };
}

/** No server of this office is running, and every one it started has ended. */
function allStopped(o: ReturnType<typeof office>): void {
  assert.deepEqual(o.servers.pids(), {}, "no server is held");
  for (const s of lines(o.home, "fake-starts.log")) assert.ok(!alive(s.pid), `the server ${s.pid} has ended`);
  assert.deepEqual(fs.readdirSync(path.join(o.home, "run")), [], "no process id file is left");
}

test("a woken OpenCode employee's turn runs on its own server: it reads its mail, answers, its calls and tokens are kept, and the server stops", async () => {
  const o = office();
  const { store, engine, claude } = o;
  const emp = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode" });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Please check the books.\nRUN: ls\nANSWER: the books balance" });
  await engine.settle(20_000);

  assert.equal(claude.calls.length, 0, "Claude never ran");
  const st = store.state(emp.id);
  assert.equal(st.lastError, null);
  assert.match(st.sessionId ?? "", /^ses_fake/);
  assert.equal(st.turns, 1);
  assert.equal(store.queue(emp.id).length, 0, "the mail was taken");
  assert.equal(st.contextTokens, 155, "the context is the last step's total");

  // What went to OpenCode: the mail in the prompt, an id of the office's in OpenCode's form, the default model.
  const sent = lines(o.home, "fake-prompts.log");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionID, st.sessionId);
  assert.match(sent[0].body.messageID, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.deepEqual(sent[0].body.model, { providerID: "opencode", modelID: "big-pickle" }, "no model set: the login's default");
  assert.match(sent[0].body.parts[0].text, /Please check the books\./);
  // The server ran in the employee's working copy, and the session has the office's title (no title model call).
  const start = lines(o.home, "fake-starts.log")[0];
  assert.equal(start.cwd, fs.realpathSync(store.employeeDir(emp.id)));

  // The record: the turn's start with its model, the command and its result, the answer.
  const rec = store.readRecord(emp.id, st.sessionId) as any[];
  assert.equal(rec.find((e) => e.type === "turn_started").model, "opencode/big-pickle");
  const use = rec.find((e) => e.type === "tool_use");
  assert.deepEqual([use.name, use.input.command], ["Bash", "ls"]);
  const res = rec.find((e) => e.type === "tool_result");
  assert.deepEqual([res.id, res.content, res.isError], [use.id, "ran ls", false]);
  assert.ok(rec.some((e) => e.type === "text" && e.text === "fake answer: the books balance"));
  assert.equal(rec.find((e) => e.type === "turn_ended").result, "fake answer: the books balance");

  // Tokens and cost of both model steps: in the usage log, and in the employee's budget.
  const row = readLines<Record<string, any>>(store.p("usage.jsonl")).at(-1)!;
  assert.deepEqual([row.input, row.output, row.cacheRead, row.cacheWrite], [200, 20, 80, 10], "output counts the reasoning tokens");
  assert.ok(Math.abs(row.costUsd - 0.0246) < 1e-9, String(row.costUsd));
  assert.equal(engine.tokensUsed(emp.id), 230, "the budget counts input, output and cache writes");
  allStopped(o);

  // The next turn carries on the same session, on a new server, with a later id of the office's.
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "And the invoices." });
  await engine.settle(20_000);
  assert.equal(store.state(emp.id).sessionId, st.sessionId);
  assert.equal(store.state(emp.id).lastError, null);
  const again = lines(o.home, "fake-prompts.log");
  assert.equal(again.length, 2);
  assert.equal(again[1].sessionID, st.sessionId);
  assert.ok(again[1].body.messageID > again[0].body.messageID, "the office's ids go up, as OpenCode's do");
  assert.equal(lines(o.home, "fake-starts.log").length, 2, "one server for each turn");
  allStopped(o);
});

test("the model: an OpenCode model name is sent as it is; a Claude name or none takes the login's default; no login fails with what to run", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Kevin", role: "Accountant", engine: "opencode" });
  const events: RuntimeEvent[] = [];
  const set = await o.opencode.runTurn(request(o.store, emp.id, "hi", { model: "opencode/gpt-5-nano" }), (e) => events.push(e));
  assert.equal(set.ok, true, set.error ?? "");
  assert.deepEqual(lines(o.home, "fake-prompts.log")[0].body.model, { providerID: "opencode", modelID: "gpt-5-nano" });
  assert.deepEqual(events.find((e) => e.type === "session"), { type: "session", sessionId: set.sessionId, model: "opencode/gpt-5-nano", login: "opencode" });
  assert.ok(events.some((e) => e.type === "spawned" && e.pid > 0));
  const claudeName = await o.opencode.runTurn(request(o.store, emp.id, "hi", { model: "claude-opus-4-5" }), () => {});
  assert.equal(claudeName.ok, true);
  assert.deepEqual(lines(o.home, "fake-prompts.log")[1].body.model, { providerID: "opencode", modelID: "big-pickle" });
  allStopped(o);

  const none = office({ noLogin: true });
  const who = none.store.addEmployee({ name: "Angela", role: "Accountant", engine: "opencode" });
  const out = await none.opencode.runTurn(request(none.store, who.id, "hi"), () => {});
  assert.equal(out.ok, false);
  assert.equal(out.error, `OpenCode has no login for the office. Run: XDG_DATA_HOME=${none.home}/data opencode auth login`);
  assert.equal(lines(none.home, "fake-prompts.log").length, 0, "nothing was sent");
  allStopped(none);
});

test("a failed turn says what OpenCode said; a session OpenCode no longer has is started anew; a server that dies ends the turn", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Creed", role: "Quality", engine: "opencode" });
  const failed = await o.opencode.runTurn(request(o.store, emp.id, "FAIL"), () => {});
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "opencode: APIError: it went wrong");
  assert.match(failed.sessionId ?? "", /^ses_fake/, "the session is kept for the next turn");

  const events: RuntimeEvent[] = [];
  const fresh = await o.opencode.runTurn(request(o.store, emp.id, "hi", { resume: "ses_gone" }), (e) => events.push(e));
  assert.equal(fresh.ok, true, fresh.error ?? "");
  assert.notEqual(fresh.sessionId, "ses_gone");
  assert.ok(events.some((e) => e.type === "text" && e.text === "[OpenCode had no session ses_gone; a new one was started]"));
  const resumed = await o.opencode.runTurn(request(o.store, emp.id, "hi", { resume: fresh.sessionId }), () => {});
  assert.equal(resumed.sessionId, fresh.sessionId, "a session OpenCode has is carried on");

  const t = Date.now();
  const died = await o.opencode.runTurn(request(o.store, emp.id, "DIE"), () => {});
  assert.equal(died.ok, false);
  assert.match(died.error ?? "", /OpenCode's (server stopped during the turn|event stream)/);
  assert.ok(Date.now() - t < 5_000, "the turn did not wait for the dead server");
  allStopped(o);
});

test("turns one after another on servers at the same address (OpenCode's --port 0 takes 4096 whenever it is free) each get their events", async () => {
  // A free port, taken by every server of this office in turn, as 4096 is on the real 1.19.6.
  const port = await new Promise<number>((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); });
  const o = office({ port });
  const emp = o.store.addEmployee({ name: "Andy", role: "Sales", engine: "opencode" });
  let resume: string | null = null;
  for (let k = 0; k < 4; k++) {
    const out = await o.opencode.runTurn(request(o.store, emp.id, `turn ${k}\nRUN: ls`, { resume }), () => {});
    assert.equal(out.ok, true, `turn ${k}: ${out.error}`);
    assert.equal(out.result, `fake answer: turn ${k}`);
    resume = out.sessionId;
  }
  const at = fs.readFileSync(path.join(o.home, "logs", `${emp.id}.log`), "utf8").match(/listening on \S+/g) ?? [];
  assert.deepEqual(at, Array(4).fill(`listening on http://127.0.0.1:${port}`), "every server had the same address");
  allStopped(o);
});

test("a cut turn: OpenCode is asked to stop it, and a server that goes on regardless is stopped", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Phyllis", role: "Sales", engine: "opencode" });
  const cutAfterPrompt = async (prompt: string) => {
    const ctl = new AbortController();
    const before = lines(o.home, "fake-prompts.log").length;
    const running = o.opencode.runTurn(request(o.store, emp.id, prompt, { signal: ctl.signal }), () => {});
    await until(() => lines(o.home, "fake-prompts.log").length > before);
    const t = Date.now();
    ctl.abort();
    const out = await running;
    return { out, ms: Date.now() - t };
  };

  const slow = await cutAfterPrompt("SLOW");
  assert.equal(slow.out.ok, false);
  assert.equal(slow.out.error, "the turn was cut");
  assert.ok(lines(o.home, "fake-replies.log").some((r) => r.abort === slow.out.sessionId), "OpenCode was asked to stop the session");
  assert.ok(slow.ms < 400, `OpenCode stopped at once (${slow.ms} ms), within the grace`);
  allStopped(o);

  const hang = await cutAfterPrompt("HANG");
  assert.equal(hang.out.error, "the turn was cut");
  assert.ok(hang.ms >= 400, `the grace was waited (${hang.ms} ms)`);
  assert.ok(hang.ms < 4_000, `then the server was stopped (${hang.ms} ms)`);
  allStopped(o);

  // Cut before it started: nothing is sent.
  const ctl = new AbortController();
  ctl.abort();
  const sentBefore = lines(o.home, "fake-prompts.log").length;
  const early = await o.opencode.runTurn(request(o.store, emp.id, "hi", { signal: ctl.signal }), () => {});
  assert.equal(early.error, "the turn was cut");
  assert.equal(lines(o.home, "fake-prompts.log").length, sentBefore);
  allStopped(o);
});

test("a subagent's tokens and cost count in the turn's; the record keeps the turn's own words and calls", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Stanley", role: "Sales", engine: "opencode" });
  const events: RuntimeEvent[] = [];
  const out = await o.opencode.runTurn(request(o.store, emp.id, "CHILD\nANSWER: done"), (e) => events.push(e));
  assert.equal(out.ok, true, out.error ?? "");
  // Three model steps: the turn's call of the subagent, the subagent's own, the turn's answer.
  assert.deepEqual(out.usage, { input: 300, output: 30, cacheRead: 120, cacheWrite: 15 });
  assert.ok(Math.abs(out.costUsd - 0.0369) < 1e-9, String(out.costUsd));
  assert.equal(events.filter((e) => e.type === "usage").length, 3);
  assert.equal(out.contextTokens, 155, "the context is the turn's session's, not the subagent's");
  const task = events.find((e) => e.type === "tool_use") as any;
  assert.equal(task.name, "Task");
  assert.ok(!events.some((e) => e.type === "text" && e.text === "the subagent's words"), "the subagent's words are not the turn's");
  assert.equal(out.result, "fake answer: done");
  allStopped(o);
});

test("OpenCode's question tool is off at every level: a call of it is refused by OpenCode's own rule, nothing waits, the turn goes on", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Meredith", role: "Supplies", engine: "opencode" });
  for (const permissions of ["ask", "auto", "all"] as const) {
    const events: RuntimeEvent[] = [];
    const out = await o.opencode.runTurn(request(o.store, emp.id, "QUESTION\nANSWER: went on", { permissions }), (e) => events.push(e));
    assert.equal(out.ok, true, out.error ?? "");
    assert.equal(out.result, "fake answer: went on");
    const refused = events.find((e) => e.type === "tool_result" && e.isError);
    assert.match((refused as { content: string } | undefined)?.content ?? "", /prevents you from using this specific tool call/, permissions);
  }
  assert.equal(lines(o.home, "fake-asks.log").length, 0, "nothing was asked");
  allStopped(o);
});

test("compaction: OpenCode's own shows in the record; the office's /compact is refused plainly and starts nothing", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Toby", role: "HR", engine: "opencode" });
  const events: RuntimeEvent[] = [];
  const out = await o.opencode.runTurn(request(o.store, emp.id, "COMPACTED"), (e) => events.push(e));
  assert.equal(out.ok, true);
  assert.ok(events.some((e) => e.type === "compacted"));
  const before = lines(o.home, "fake-starts.log").length;
  const compact = await o.opencode.runTurn(request(o.store, emp.id, "/compact keep the handoff"), () => {});
  assert.equal(compact.ok, false);
  assert.match(compact.error ?? "", /^OpenCode compacts its own sessions/);
  assert.equal(lines(o.home, "fake-starts.log").length, before, "no server was started for it");
  allStopped(o);
});

test("a server an earlier run of the office left behind is ended before the first turn", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Ryan", role: "Temp", engine: "opencode" });
  // A process standing in for a leftover server of another employee, written down as the office does.
  const ghost = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
  strays.push(ghost.pid!);
  fs.mkdirSync(path.join(o.home, "run"), { recursive: true });
  await until(() => pidStarted(ghost.pid!) !== null);
  fs.writeFileSync(path.join(o.home, "run", "ghost.pid"), JSON.stringify({ pid: ghost.pid, started: pidStarted(ghost.pid!) }));
  const out = await o.opencode.runTurn(request(o.store, emp.id, "hi"), () => {});
  assert.equal(out.ok, true, out.error ?? "");
  await until(() => !alive(ghost.pid!), 3_000);
  allStopped(o);
});

test("the router hands an OpenCode turn to the OpenCode runtime when there is one, a terminal-set one too; the running office is given one", async () => {
  const opencode = new FakeRuntime();
  const claude = new FakeRuntime();
  const router = new RouterRuntime(claude, claude, null, opencode);
  const store = new Store(fs.mkdtempSync(path.join(TMP, "office-")));
  store.init();
  for (const runtime of ["sdk", "terminal"] as const) {
    const out = await router.runTurn(request(store, "oscar", "hi", { runtime }), () => {});
    assert.equal(out.ok, true);
  }
  assert.equal(opencode.calls.length, 2);
  assert.equal(claude.calls.length, 0);
  // Since the guard (step 4) and the levels (step 5): src/cli.ts gives its router the OpenCode runtime.
  const cli = fs.readFileSync(path.join(HERE, "..", "src", "cli.ts"), "utf8");
  assert.match(cli, /const opencode = new OpenCodeRuntime\(\{ servers: opencodeServers \}\);/);
  // The Settings page asks OpenCode through the same servers (step 8).
  assert.match(cli, /opencode: new OpenCodeInfo\(\{ servers: opencodeServers,/);
  assert.match(cli, /new RouterRuntime\(new ClaudeRuntime\(\), terminals, codex, opencode\)/);
  // Without one, the router refuses an OpenCode turn rather than run it on another engine.
  const bare = await new RouterRuntime(claude, claude).runTurn(request(store, "oscar", "hi"), () => {});
  assert.deepEqual([bare.ok, bare.error], [false, "this office runs no OpenCode"]);
  assert.equal(claude.calls.length, 0);
});

test("names and ids: OpenCode's tools as the record knows them; the office's message ids in OpenCode's form", () => {
  assert.deepEqual(["bash", "read", "edit", "write", "task", "office_send_message", "trialmcp_write_note", "apply_patch"].map(toolName),
    ["Bash", "Read", "Edit", "Write", "Task", "mcp__office__send_message", "trialmcp_write_note", "apply_patch"]);
  // The recorded user message msg_283048770001… was made at 1797494441840 ms, the first id of that millisecond.
  assert.match(opencodeId("msg", 1797494441840), /^msg_283048770001[0-9A-Za-z]{14}$/);
  assert.match(opencodeId("msg", 1797494441840), /^msg_283048770002/, "a second id in the same millisecond counts on");
});
