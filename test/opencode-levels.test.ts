// OpenCode employees, step 5 of docs/opencode-plan.md: the permission levels. The level is given to OpenCode as its
// own rules; what they leave to "ask" comes as permission.asked and the office answers it as it answers a Claude
// employee's question: the everyday commands and what the owner allowed for good pass, the rest goes to the owner.
// With the stand-in (test/fake-opencode.mjs), which reads OPENCODE_PERMISSION as 1.19.6 does and runs calls for real.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { answerPermission } from "../src/engine/permissions.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { OpenCodeServers } from "../src/runtime/opencode-server.ts";
import { NOT_ALLOWED, OpenCodeRuntime } from "../src/runtime/opencode.ts";
import { OPENCODE_TESTED, PLUGIN_PACKAGE, opencodePermission } from "../src/runtime/opencode-home.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { PermissionRequest } from "../src/types.ts";
import type { RuntimeEvent, TurnRequest } from "../src/runtime/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-opencode.mjs");
fs.chmodSync(FAKE, 0o755);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "office-oclevel-"));
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const made: OpenCodeRuntime[] = [];
const homes: string[] = [];
after(async () => {
  await Promise.allSettled(made.map((r) => r.close()));
  for (const h of homes) for (const s of lines(h, "fake-starts.log")) { try { process.kill(-s.pid, "SIGKILL"); } catch { /* gone */ } }
});

function lines(home: string, file: string): any[] {
  try { return fs.readFileSync(path.join(home, file), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

async function fakeInstall(dir: string): Promise<void> {
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { [PLUGIN_PACKAGE]: OPENCODE_TESTED } }));
  const mod = path.join(dir, "node_modules", "@opencode-ai", "plugin");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, "package.json"), JSON.stringify({ name: PLUGIN_PACKAGE, version: OPENCODE_TESTED }));
}

function office() {
  const store = new Store(fs.mkdtempSync(path.join(TMP, "office-")));
  store.init();
  const home = store.opencodeHome();
  fs.mkdirSync(home, { recursive: true });
  homes.push(home);
  const servers = new OpenCodeServers({ bin: () => FAKE, install: fakeInstall, startMs: 5_000, stopMs: 2_000 });
  const opencode = new OpenCodeRuntime({ servers, cutGraceMs: 400, helloMs: 2_000 });
  made.push(opencode);
  const claude = new FakeRuntime();
  const engine = new Engine(store, new RouterRuntime(claude, claude, null, opencode), { procs: noProcs });
  return { store, engine, opencode, servers, home };
}

function request(store: Store, employeeId: string, prompt: string, more: Partial<TurnRequest> = {}): TurnRequest {
  return {
    employeeId, runtime: "sdk", engine: "opencode", cwd: store.employeeDir(employeeId), configDir: store.claudeHome(), prompt, resume: null,
    model: "", allowedTools: [], standing: "", signal: new AbortController().signal, tools: [], servers: {}, skillsOff: [], extraDirs: [],
    permissions: "ask", askPermission: async () => ({ allow: false, message: "no" }), ...more,
  };
}

/** The owner, answering every question as `decide` says while `run` goes on. Returns what was asked, in order. */
async function owner<T>(store: Store, decide: (p: PermissionRequest) => { allow: boolean; reason?: string } | null, run: () => Promise<T>): Promise<{ result: T; asked: PermissionRequest[] }> {
  let on = true;
  const asked: PermissionRequest[] = [];
  const loop = (async () => {
    while (on) {
      for (const p of store.permissionRequests()) {
        if (p.status !== "open" || asked.some((a) => a.id === p.id)) continue;
        const d = decide(p);
        if (!d) continue; // left open: nobody answers it
        asked.push(p);
        answerPermission(store, p.id, d.allow, d.reason ? { reason: d.reason } : {});
      }
      await wait(20);
    }
  })();
  try { return { result: await run(), asked }; } finally { on = false; await loop; }
}

/** One owner's turn through the engine, its record afterwards. */
async function turn(o: ReturnType<typeof office>, id: string, text: string, decide: Parameters<typeof owner>[1]) {
  o.store.enqueue(id, { source: "owner", from: "owner", text });
  const { asked } = await owner(o.store, decide, () => o.engine.settle(30_000));
  const st = o.store.state(id);
  const rec = o.store.readRecord(id, st.sessionId) as any[];
  const result = (name: string, k = 0) => {
    const use = rec.filter((e) => e.type === "tool_use" && e.name === name)[k];
    return use ? rec.find((e) => e.type === "tool_result" && e.id === use.id) : undefined;
  };
  return { asked, st, rec, result };
}

const tool = (name: string, args: Record<string, unknown>) => `TOOL: ${name} ${JSON.stringify(args)}`;

test("the levels as OpenCode's own rules: all runs everything, auto asks only for leaving the working copy and loops, ask lets through what a Claude employee runs unasked", () => {
  // Skills: every one runs but OpenCode's own (step 6 adds the ones switched off for the employee).
  const skill = { "*": "allow", "customize-opencode": "deny" };
  assert.deepEqual(opencodePermission("all", ["/own"], ["files"]), { "*": "allow", skill, question: "deny" });
  assert.deepEqual(opencodePermission("auto", ["/own", "/also"], []), {
    "*": "allow", external_directory: { "*": "ask", "/own/*": "allow", "/also/*": "allow" }, doom_loop: "ask", skill, question: "deny",
  });
  const ask = opencodePermission("ask", [], ["files", "my.tools"]);
  assert.equal(ask["*"], "ask");
  for (const k of ["read", "glob", "grep", "list", "edit", "todowrite", "todoread", "external_directory", "office_*", "files_*", "my_tools_*"]) assert.equal(ask[k], "allow", k);
  assert.deepEqual(ask.skill, skill);
  for (const k of ["bash", "webfetch", "websearch", "task"]) assert.equal(ask[k], undefined, `${k} is asked`);
  assert.equal(ask.question, "deny");
  assert.equal(Object.keys(ask).at(-1), "question", "the question rule comes last, so it wins");
});

test("at ask: what a Claude employee runs unasked runs; a command off the everyday list, the web and the owner's yes or no; one question for a call the guard already asked about", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Angela", role: "Accountant", engine: "opencode", permissions: "ask" });
  const kevin = o.store.addEmployee({ name: "Kevin", role: "Accountant" });
  const own = o.store.employeeDir(emp.id);
  const theirs = o.store.employeeDir(kevin.id);
  fs.writeFileSync(path.join(theirs, "ledger.txt"), "balanced");
  fs.writeFileSync(path.join(own, "gone.txt"), "x");
  const prompt = [
    tool("bash", { command: "ls", description: "list" }),
    tool("write", { filePath: path.join(own, "w.txt"), content: "w" }),
    tool("read", { filePath: path.join(theirs, "ledger.txt") }),
    tool("bash", { command: "rm -f gone.txt", description: "remove" }),
    tool("webfetch", { url: "https://example.com" }),
    tool("bash", { command: `touch ${path.join(theirs, "note.txt")}`, description: "leave a note" }),
    "ANSWER: done",
  ].join("\n");
  const t = await turn(o, emp.id, prompt, (p) => (p.tool === "WebFetch" ? { allow: false, reason: "not today" } : { allow: true }));
  assert.equal(t.st.lastError, null);
  assert.equal(t.rec.find((e) => e.type === "turn_ended").result, "fake answer: done", "the turn went on after the no");

  // Asked: the command off the everyday list, the web, and the colleague's folder once (by the guard), nothing else.
  assert.deepEqual(t.asked.map((p) => p.tool), ["Bash", "WebFetch", "Bash"]);
  assert.match(t.asked[0]!.input, /rm -f gone\.txt/);
  assert.match(t.asked[2]!.input, /note\.txt/);
  // OpenCode asks about every command (it does not know the office's everyday list) and the web; not about the
  // write or the read. The office answered `ls` itself; the guard had put the colleague's folder to the owner, so
  // OpenCode's own question about that same call was answered from the owner's yes.
  const asks = lines(o.home, "fake-asks.log");
  assert.deepEqual(asks.map((a) => a.permission), ["bash", "bash", "webfetch", "bash"]);
  const replies = lines(o.home, "fake-replies.log").filter((r) => r.permission);
  assert.deepEqual(replies.map((r) => r.reply), ["once", "once", "reject", "once"]);
  assert.match(replies[2].message, /^The owner denied this: not today/, "a no carries the owner's words");

  assert.equal(t.result("Bash", 0).isError, false);
  assert.equal(fs.readFileSync(path.join(own, "w.txt"), "utf8"), "w");
  assert.equal(t.result("Read").content, "balanced", "reading a colleague's folder is no question");
  assert.ok(!fs.existsSync(path.join(own, "gone.txt")), "the owner's yes ran it");
  assert.equal(t.result("WebFetch").isError, true);
  assert.match(t.result("WebFetch").content, /following feedback: The owner denied this: not today/);
  assert.ok(fs.existsSync(path.join(theirs, "note.txt")), "the owner allowed it, once");
});

test("at auto: commands run unasked; reading outside the working copy is answered by the office; a write outside the data folder is the owner's question once; the own folder is not outside; a loop is the owner's", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Dwight", role: "Sales", engine: "opencode", permissions: "auto" });
  const kevin = o.store.addEmployee({ name: "Kevin", role: "Accountant" });
  const own = o.store.employeeDir(emp.id);
  const theirs = o.store.employeeDir(kevin.id);
  fs.writeFileSync(path.join(theirs, "ledger.txt"), "balanced");
  fs.writeFileSync(path.join(own, "gone.txt"), "x");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "office-outside-"));
  const prompt = [
    tool("bash", { command: "rm -f gone.txt", description: "remove" }),
    tool("read", { filePath: path.join(theirs, "ledger.txt") }),
    tool("write", { filePath: path.join(outside, "out.txt"), content: "o" }),
    "ANSWER: done",
  ].join("\n");
  const t = await turn(o, emp.id, prompt, () => ({ allow: true }));
  assert.equal(t.st.lastError, null);
  assert.ok(!fs.existsSync(path.join(own, "gone.txt")), "a command off the everyday list ran unasked");
  assert.equal(t.result("Read").content, "balanced");
  assert.equal(fs.readFileSync(path.join(outside, "out.txt"), "utf8"), "o");
  assert.deepEqual(t.asked.map((p) => p.tool), ["Write"], "only the write outside the data folder was the owner's, and only once");
  assert.deepEqual(lines(o.home, "fake-asks.log").map((a) => a.permission), ["external_directory", "external_directory"], "OpenCode asked about leaving, twice; the office answered both");
  assert.deepEqual(lines(o.home, "fake-replies.log").filter((r) => r.permission).map((r) => r.reply), ["once", "once"]);

  // The own folder, given beside a working copy, is not outside: no question.
  const elsewhere = fs.mkdtempSync(path.join(TMP, "copy-"));
  const before = lines(o.home, "fake-asks.log").length;
  const out = await o.opencode.runTurn(request(o.store, emp.id, tool("write", { filePath: path.join(own, "mine.txt"), content: "m" }), { cwd: elsewhere, extraDirs: [own], permissions: "auto" }), () => {});
  assert.equal(out.ok, true, out.error ?? "");
  assert.equal(fs.readFileSync(path.join(own, "mine.txt"), "utf8"), "m");
  assert.equal(lines(o.home, "fake-asks.log").length, before, "nothing was asked");

  // The same call over and over: the owner's question; a no ends the turn with the owner's words, recorded as ended.
  const loop = await turn(o, emp.id, "LOOP\nANSWER: never", (p) => (p.tool === "doom_loop" ? { allow: false, reason: "stop going round" } : { allow: true }));
  assert.deepEqual(loop.asked.map((p) => p.tool), ["doom_loop"]);
  const no = lines(o.home, "fake-replies.log").filter((r) => r.permission).at(-1);
  assert.deepEqual([no.reply, no.message.startsWith("The owner denied this: stop going round")], ["reject", true]);
  // OpenCode ends the turn on it, even with words; the engine records it as a failed turn (its mail kept for a retry).
  assert.match(loop.st.lastError ?? "", /UnknownError: The owner denied this: stop going round/);
  assert.equal(o.store.state(emp.id).lock, null, "the turn is over, not hung");
});

test("at all: nothing is asked, by OpenCode or the office; the guard's own questions still are", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Jim", role: "Sales", engine: "opencode", permissions: "all" });
  const own = o.store.employeeDir(emp.id);
  fs.writeFileSync(path.join(own, "gone.txt"), "x");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "office-outside-"));
  const prompt = [
    tool("bash", { command: "rm -f gone.txt", description: "remove" }),
    tool("webfetch", { url: "https://example.com" }),
    tool("write", { filePath: path.join(outside, "out.txt"), content: "o" }),
    "ANSWER: done",
  ].join("\n");
  const t = await turn(o, emp.id, prompt, () => ({ allow: true }));
  assert.equal(t.st.lastError, null);
  assert.ok(!fs.existsSync(path.join(own, "gone.txt")));
  assert.equal(t.result("WebFetch").isError, false);
  assert.deepEqual(lines(o.home, "fake-asks.log"), [], "OpenCode asked nothing");
  assert.deepEqual(t.asked.map((p) => p.tool), ["Write"], "the boundary's question about a write outside the data folder still goes to the owner");
});

test("a no always carries words, so the turn goes on; a no without words from another client ends the turn, which is recorded as ended, and the office's own question is closed", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Ryan", role: "Temp", engine: "opencode" });
  // The office's no had no words of its own: OpenCode still gets some.
  const out = await o.opencode.runTurn(request(o.store, emp.id, "ASK\nANSWER: went on", { askPermission: async () => ({ allow: false, message: "" }) }), () => {});
  assert.equal(out.ok, true, out.error ?? "");
  assert.equal(out.result, "fake answer: went on");
  assert.deepEqual(lines(o.home, "fake-replies.log").filter((r) => r.permission).map((r) => [r.reply, r.message]), [["reject", NOT_ALLOWED]]);

  // Another client (a terminal) rejects first, without words: OpenCode ends the turn; the office's question to the
  // owner, still open, is closed with it.
  const t0 = Date.now();
  const t = await turn(o, emp.id, "OTHER-REJECTS\nASK\nANSWER: never said", () => null);
  assert.ok(Date.now() - t0 < 10_000, "not hung");
  assert.equal(t.st.lastError, null, "ended, not failed");
  assert.equal(o.store.queue(emp.id).length, 0);
  const ended = t.rec.filter((e) => e.type === "turn_ended").at(-1);
  assert.ok(ended, "recorded as ended");
  assert.notEqual(ended.result, "fake answer: never said", "the model was not called again");
  const q = o.store.permissionRequests().find((p) => p.from === emp.id);
  assert.ok(q, "the office had put it to the owner");
  assert.equal(q!.status, "expired");
  assert.equal(q!.answer, "answered in the terminal");
});

test("a quiet session before the office's own message is not the turn's end (Michael's note on step 3)", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Toby", role: "HR", engine: "opencode" });
  const events: RuntimeEvent[] = [];
  const out = await o.opencode.runTurn(request(o.store, emp.id, "STALE\nANSWER: the whole turn", { permissions: "all" }), (e) => events.push(e));
  assert.equal(out.ok, true, out.error ?? "");
  assert.equal(out.result, "fake answer: the whole turn");
});
