// Engine tests with the fake runtime. No Claude calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { appendLine, readLines, writeAtomic } from "../src/store/files.ts";
import type { Procs } from "../src/engine/proc.ts";

function office() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-test-"));
  const store = new Store(root);
  store.init();
  return store;
}
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener("abort", () => r()));

test("atomic write leaves no temporary file, and a torn last line is skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "office-files-"));
  writeAtomic(path.join(dir, "a.json"), "{}");
  assert.deepEqual(fs.readdirSync(dir), ["a.json"]);
  const f = path.join(dir, "l.jsonl");
  appendLine(f, { n: 1 });
  fs.appendFileSync(f, '{"n":2');
  assert.deepEqual(readLines(f), [{ n: 1 }]);
});

test("a message starts a turn; the record holds the wake first, then the work", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Pam", role: "Writer" });
  const rt = new FakeRuntime(async (_req, emit) => {
    emit({ type: "text", text: "On it." });
    emit({ type: "tool_use", id: "u1", name: "Write", input: { file_path: "a.txt" } });
    emit({ type: "tool_result", id: "u1", content: "ok", isError: false });
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Write a note." });
  await engine.settle();

  const st = store.state(emp.id);
  assert.equal(st.sessionId, "fake-session-1");
  assert.equal(st.lock, null);
  assert.equal(st.turns, 1);
  assert.equal(store.queue(emp.id).length, 0);
  assert.equal(fs.readdirSync(path.join(store.employeeDir(emp.id), "inbox", "done")).length, 1);
  const types = store.readRecord(emp.id, st.sessionId).map((e) => e.type);
  assert.deepEqual(types, ["wake", "turn_started", "text", "tool_use", "tool_result", "turn_ended"]);
  assert.ok(!fs.existsSync(path.join(store.employeeDir(emp.id), "events", "_new.jsonl")));
  assert.match(rt.calls[0]!.prompt, /From the owner/);
  assert.match(rt.calls[0]!.prompt, /Write a note\./);
  assert.equal(rt.calls[0]!.resume, null);
  assert.equal(readLines(store.p("usage.jsonl")).length, 1);
});

test("the next turn resumes the same session, and mail that arrives mid-turn is delivered together after it", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Jim", role: "Sales" });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const rt = new FakeRuntime(async () => { if (first) { first = false; await gate; } });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "one" });
  engine.tick();
  await sleep(20);
  store.enqueue(emp.id, { source: "mail", from: "pam", text: "two" });
  store.enqueue(emp.id, { source: "mail", from: "dwight", text: "three" });
  engine.tick();
  engine.tick();
  assert.equal(rt.calls.length, 1, "a busy employee is not started again");
  release();
  await engine.settle();

  assert.equal(rt.calls.length, 2);
  assert.equal(rt.calls[1]!.resume, "fake-session-1");
  assert.match(rt.calls[1]!.prompt, /Mail from pam[\s\S]*two[\s\S]*Mail from dwight[\s\S]*three/);
  assert.equal(rt.maxAtOncePerEmployee, 1);
  const rec = store.readRecord(emp.id, "fake-session-1");
  assert.equal(rec.filter((e) => e.type === "wake").length, 2);
});

test("after a crash mid-turn a new server run recovers: leftover killed, same session, notice and the unfinished mail again", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Dwight", role: "Builder" });

  // Server run A: a turn that never ends, with a known child process.
  const rtA = new FakeRuntime(async (req, emit) => {
    emit({ type: "spawned", pid: 4242 });
    await never(req.signal);
  });
  const procsA: Procs = { pidStarted: () => "Mon Nov 17 10:00:00 2026", killGroup: () => false };
  const a = new Engine(store, rtA, { procs: procsA });
  const item = store.enqueue(emp.id, { source: "owner", from: "owner", text: "Build three files." });
  a.tick();
  await sleep(30);
  const locked = store.state(emp.id);
  assert.equal(locked.lock?.pid, 4242);
  assert.equal(locked.sessionId, "fake-session-1");
  // The crash: run A simply vanishes. Nothing is cleaned up.

  // Server run B.
  const killed: number[] = [];
  const procsB: Procs = { pidStarted: () => "Mon Nov 17 10:00:00 2026", killGroup: (p) => { killed.push(p); return true; } };
  const rtB = new FakeRuntime();
  const b = new Engine(store, rtB, { procs: procsB });
  assert.equal(b.recover(), 1);
  assert.deepEqual(killed, [4242]);
  assert.equal(store.state(emp.id).lock, null);
  await b.settle();

  assert.equal(rtB.calls.length, 1);
  const call = rtB.calls[0]!;
  assert.equal(call.resume, "fake-session-1");
  assert.match(call.prompt, /Recovery notice/);
  assert.match(call.prompt, /From the owner ---\n\(Repeated: a turn/);
  assert.match(call.prompt, /Build three files\./);
  const st = store.state(emp.id);
  assert.equal(st.lock, null);
  assert.deepEqual(st.redeliver, []);
  assert.equal(store.queue(emp.id).length, 0);
  assert.ok(fs.existsSync(path.join(store.employeeDir(emp.id), "inbox", "done", `${item.id}.json`)));
  await a.stop();
});

test("a leftover process is not killed when its start time does not match (reused pid)", () => {
  const store = office();
  const emp = store.addEmployee({ name: "Kev", role: "Accounts" });
  store.setState(emp.id, { lock: { serverRunId: "run-old", turnId: "t1", pid: 99, pidStarted: "then", items: [], since: "x" } });
  const killed: number[] = [];
  const e = new Engine(store, new FakeRuntime(), { procs: { pidStarted: () => "now", killGroup: (p) => { killed.push(p); return true; } } });
  assert.equal(e.recover(), 1);
  assert.deepEqual(killed, []);
});

test("a clean stop cuts the turn and the next start recovers it", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Oscar", role: "Accounts" });
  const a = new Engine(store, new FakeRuntime(async (req) => never(req.signal)), { procs: noProcs, pollMs: 10 });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Long job." });
  a.start();
  await sleep(40);
  await a.stop();
  assert.ok(store.state(emp.id).lock, "the lock stays for the next run to find");
  const last = store.readRecord(emp.id, "fake-session-1").at(-1)!;
  assert.equal(last.type, "turn_failed");

  const rtB = new FakeRuntime();
  const b = new Engine(store, rtB, { procs: noProcs });
  b.recover();
  await b.settle();
  assert.match(rtB.calls[0]!.prompt, /Recovery notice/);
  assert.equal(rtB.calls[0]!.resume, "fake-session-1");
});

test("a failed turn keeps the mail, waits, and five in a row stop the employee", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Ryan", role: "Temp" });
  const rt = new FakeRuntime(async () => ({ ok: false, error: "boom" }));
  const engine = new Engine(store, rt, { procs: noProcs, retryBaseMs: 1 });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Try." });
  await engine.settle();
  await sleep(40);
  await engine.settle();
  for (let i = 0; i < 6 && store.employee(emp.id)!.status === "active"; i++) { await sleep(40); await engine.settle(); }

  assert.equal(store.employee(emp.id)!.status, "stopped");
  assert.equal(rt.calls.length, 5);
  assert.equal(store.queue(emp.id).length, 1, "the mail is still waiting");
  assert.equal(store.state(emp.id).lastError, "boom");
  assert.match(rt.calls[1]!.prompt, /Repeated: a turn/);
});

test("run slots cap the turns at once, and the owner's words go first", async () => {
  const store = office();
  fs.writeFileSync(store.p("office.json"), JSON.stringify({ runSlots: 2 }));
  const emps = ["A", "B", "C", "D"].map((n) => store.addEmployee({ name: n, role: "r" }));
  const order: string[] = [];
  const rt = new FakeRuntime(async (req) => { order.push(req.employeeId); await sleep(15); });
  const engine = new Engine(store, rt, { procs: noProcs });
  for (const e of emps.slice(0, 3)) { store.enqueue(e.id, { source: "mail", from: "x", text: "hi" }); await sleep(3); }
  store.enqueue(emps[3]!.id, { source: "owner", from: "owner", text: "urgent" });
  await engine.settle();
  assert.equal(rt.maxAtOnce, 2);
  assert.equal(order[0], emps[3]!.id);
  assert.equal(order.length, 4);
});

test("a paused employee is not woken; a missing transcript starts a new session and keeps the old id", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Toby", role: "HR" });
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  store.updateEmployee(emp.id, { status: "paused" });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "hello" });
  await engine.settle();
  assert.equal(rt.calls.length, 0);
  store.updateEmployee(emp.id, { status: "active" });
  await engine.settle();
  assert.equal(rt.calls.length, 1);

  fs.rmSync(store.transcript(emp.id, "fake-session-1"));
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "again" });
  await engine.settle();
  assert.equal(rt.calls[1]!.resume, null);
  const st = store.state(emp.id);
  assert.equal(st.sessionId, "fake-session-2");
  assert.deepEqual(st.pastSessions, ["fake-session-1"]);
});

test("attached files are saved under the employee, listed in the wake, and limited in size", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Angela", role: "Accounts" });
  const src = path.join(os.tmpdir(), `office-up-${process.pid}.pdf`);
  fs.writeFileSync(src, "%PDF-1.4 test");
  const att = store.saveUpload(emp.id, "m-1", src, "../../evil report.pdf");
  assert.equal(att.kind, "application/pdf");
  assert.ok(att.path.startsWith("uploads/m-1/"));
  assert.ok(!att.path.includes(".."));
  assert.ok(fs.existsSync(path.join(store.employeeDir(emp.id), att.path)));
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(emp.id, { id: "m-1", source: "owner", from: "owner", text: "Read this.", attachments: [att] });
  await engine.settle();
  assert.match(rt.calls[0]!.prompt, new RegExp(`- ${att.path.replace(/[.]/g, "\\.")} \\(application/pdf, 13 B\\)`));
  const wake = store.readRecord(emp.id, "fake-session-1")[0]!;
  assert.equal(wake.type === "wake" && wake.attachments.length, 1);

  fs.writeFileSync(store.p("office.json"), JSON.stringify({ maxUploadBytes: 5 }));
  assert.throws(() => store.saveUpload(emp.id, "m-2", src), /limit/);
});

test("nothing the app stores names the data folder's own path", async () => {
  const store = office();
  const emp = store.addEmployee({ name: "Stanley", role: "Manager" });
  const engine = new Engine(store, new FakeRuntime(), { procs: noProcs });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "hello" });
  await engine.settle();
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const n of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, n.name);
      if (n.isDirectory()) { if (n.name !== "claude-home") walk(f); }
      else if (fs.readFileSync(f, "utf8").includes(store.root)) bad.push(f);
    }
  };
  walk(store.root);
  assert.deepEqual(bad, []);
});
