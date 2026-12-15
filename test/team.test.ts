// Team tests with the fake runtime. No Claude calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { ownerSay } from "../src/engine/mail.ts";
import { answerAsk, approveHire, declineHire } from "../src/engine/team.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { TurnRequest } from "../src/runtime/types.ts";

function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-team-")));
  store.init();
  const michael = store.addEmployee({ name: "Michael", role: "Floor manager", isFloorManager: true });
  const stanley = store.addEmployee({ name: "Stanley", role: "Manager", reportsTo: michael.id });
  const pam = store.addEmployee({ name: "Pam", role: "Builder", reportsTo: stanley.id });
  const jim = store.addEmployee({ name: "Jim", role: "Builder", reportsTo: stanley.id });
  return { store, michael, stanley, pam, jim };
}
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const call = (req: TurnRequest, name: string, args: Record<string, unknown> = {}) => {
  const t = req.tools.find((x) => x.name === name);
  assert.ok(t, `tool ${name} is not given to ${req.employeeId}`);
  return t.run(args);
};
const names = (req: TurnRequest) => req.tools.map((t) => t.name).sort();

test("work goes down the line: Michael to a manager, the manager to a report, and results come back up", async () => {
  const { store, michael, stanley, pam } = office();
  const rt = new FakeRuntime(async (req, emit) => {
    const id = /id: (m-\w+)/.exec(req.prompt)?.[1];
    const who = req.employeeId;
    if (who === michael.id && /From the owner/.test(req.prompt)) await call(req, "send_message", { to: "Stanley", type: "request", subject: "Build the page", body: "Goal...", work: "page" });
    else if (who === stanley.id && /request/.test(req.prompt)) {
      await call(req, "task_update", { title: "Build the page", owner: "Pam", status: "doing" });
      await call(req, "send_message", { to: "Pam", type: "request", subject: "Build it", body: "Goal...", work: "page" });
    } else if (who === pam.id) await call(req, "send_message", { to: "manager", type: "done", subject: "Built", body: "It is built.", replyTo: id });
    else if (who === stanley.id) await call(req, "send_message", { to: "michael", type: "done", subject: "Page done", body: "Pam built it.", work: "page" });
    else if (who === michael.id) emit({ type: "text", text: "The page is done." });
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, michael.id, "Get a page built.");
  await engine.settle();
  assert.deepEqual(rt.calls.map((c) => c.employeeId), [michael.id, stanley.id, pam.id, stanley.id, michael.id]);
  assert.equal(store.tasks()[0]!.owner, pam.id);
  assert.equal(store.tasks()[0]!.status, "doing");
});

test("a lead sees its people at each wake: the floor manager everyone, a manager its reports, a report nobody", async () => {
  const { store, michael, stanley, pam } = office();
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  for (const e of [michael, stanley, pam]) store.enqueue(e.id, { source: "schedule", from: "check", text: "check" });
  await engine.settle();
  const of = (id: string) => rt.calls.find((c) => c.employeeId === id)!;
  assert.match(of(michael.id).prompt, /The floor now:\n- Stanley[^\n]*\n- Pam[^\n]*\n- Jim/);
  assert.match(of(stanley.id).prompt, /Your reports now:\n- Pam \(pam-\w+\) · Builder · reports to Stanley · [a-z]+ · context \d+ tokens · mail waiting \d+ · last turn/);
  assert.ok(!/Michael \(/.test(of(stanley.id).prompt.split("Your reports now:")[1]!));
  assert.ok(!/reports now|The floor now/.test(of(pam.id).prompt));
  assert.match(of(michael.id).standing, /THE FLOOR\. You run the floor/);
  assert.match(of(stanley.id).standing, /LEADING\./);
  assert.ok(!/THE FLOOR\./.test(of(stanley.id).standing));
  assert.ok(!/LEADING\./.test(of(pam.id).standing));
  assert.ok(names(of(stanley.id)).includes("roster"));
  assert.ok(!names(of(pam.id)).includes("roster"));
});

test("an agent can only ask for a hire; the owner creates the employee and the asker is told", async () => {
  const { store, stanley } = office();
  let toolNames: string[] = [];
  const rt = new FakeRuntime(async (req) => {
    toolNames = names(req);
    if (/From the owner/.test(req.prompt)) {
      const bad = await call(req, "request_hire", { role: "Tester", reason: "" });
      assert.ok(bad.isError);
      const r = await call(req, "request_hire", { role: "Tester of the page", reason: "Nobody tests.", name: "Dwight" });
      assert.match(r.text, /Filed as hire-/);
    }
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  const before = store.employees().length;
  ownerSay(store, stanley.id, "You need a tester.");
  await engine.settle();

  assert.deepEqual(toolNames, ["ask_owner", "backup_list", "backup_request", "memory_search", "request_clear", "request_compact", "request_hire", "review_close", "review_list", "roster", "schedule_add", "schedule_drop", "schedule_list", "send_message", "start_temp", "task_list", "task_update"]);
  assert.equal(store.employees().length, before, "the request created nobody");
  const req = store.hireRequests()[0]!;
  assert.equal(req.status, "open");
  assert.equal(req.reportsTo, stanley.id);

  const emp = approveHire(store, req.id);
  assert.equal(emp.name, "Dwight");
  assert.equal(emp.reportsTo, stanley.id);
  assert.equal(store.hireRequests()[0]!.status, "approved");
  assert.throws(() => approveHire(store, req.id), /already approved/);
  await engine.settle();
  assert.match(rt.calls.at(-1)!.prompt, /Hire approved: Dwight has joined/);
  assert.match(rt.calls.at(-1)!.prompt, /Your reports now:[\s\S]*Dwight/);
});

test("a declined hire tells the asker why", async () => {
  const { store, stanley } = office();
  const rt = new FakeRuntime(async (req) => { if (/From the owner/.test(req.prompt)) await call(req, "request_hire", { role: "Designer", reason: "Looks." }); });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, stanley.id, "x");
  await engine.settle();
  const n = store.employees().length;
  declineHire(store, store.hireRequests()[0]!.id, "Not this month.");
  await engine.settle();
  assert.equal(store.employees().length, n);
  assert.match(rt.calls.at(-1)!.prompt, /Hire request declined[\s\S]*Not this month\./);
});

test("a question to the owner holds that employee and not the floor, and the answer wakes it", async () => {
  const { store, pam, jim } = office();
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId === pam.id && /Which database/.test(req.prompt) && !/Answer to your question/.test(req.prompt)) {
      const r = await call(req, "ask_owner", { question: "Postgres or SQLite?", choices: "Postgres | SQLite" });
      assert.match(r.text, /Asked as ask-/);
      const again = await call(req, "ask_owner", { question: "And?" });
      assert.ok(again.isError);
    }
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(pam.id, { source: "mail", from: jim.id, text: "Which database do we use?" });
  await engine.settle();
  const ask = store.askRequests()[0]!;
  assert.deepEqual(ask.choices, ["Postgres", "SQLite"]);
  assert.equal(store.state(pam.id).waitingOn, ask.id);

  store.enqueue(pam.id, { source: "mail", from: jim.id, text: "ping" });
  store.enqueue(jim.id, { source: "mail", from: pam.id, text: "other work" });
  await engine.settle();
  assert.equal(rt.calls.filter((c) => c.employeeId === pam.id).length, 1, "Pam is held");
  assert.equal(rt.calls.filter((c) => c.employeeId === jim.id).length, 1, "the floor carries on");

  answerAsk(store, ask.id, "SQLite");
  assert.throws(() => answerAsk(store, ask.id, "again"), /already answered/);
  await engine.settle();
  const last = rt.calls.at(-1)!;
  assert.equal(last.employeeId, pam.id);
  assert.match(last.prompt, /Answer to your question ask-[\s\S]*SQLite/);
  assert.match(last.prompt, /ping/);
  assert.equal(store.state(pam.id).waitingOn, null);
});

test("the task list: add, change, and refusals", async () => {
  const { store, pam } = office();
  const out: string[] = [];
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId !== pam.id) return;
    out.push((await call(req, "task_update", { status: "doing" })).text);
    const added = await call(req, "task_update", { title: "Write tests", owner: "Jim" });
    const id = /task-\w+/.exec(added.text)![0];
    out.push((await call(req, "task_update", { id, status: "blocked", note: "No spec." })).text);
    out.push((await call(req, "task_update", { id: "task-nope", status: "done" })).text);
    out.push((await call(req, "task_update", { id, owner: "Creed" })).text);
    out.push((await call(req, "task_list", { status: "blocked" })).text);
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "x");
  await engine.settle();
  assert.match(out[0]!, /needs a title/);
  assert.match(out[1]!, /\(blocked\)/);
  assert.match(out[2]!, /No task has the id/);
  assert.match(out[3]!, /No employee is called "Creed"/);
  assert.match(out[4]!, /blocked · owner Jim · Write tests\n    note: No spec\./);
  assert.equal(store.tasks().length, 1);
});

test("reporting lines: the owner can move an employee, never into a circle; a stopped report's manager is told", async () => {
  const { store, michael, stanley, pam } = office();
  store.updateEmployee(pam.id, { reportsTo: michael.id });
  assert.equal(store.employee(pam.id)!.reportsTo, michael.id);
  assert.throws(() => store.updateEmployee(michael.id, { reportsTo: pam.id }), /floor manager's reportsTo cannot be changed/);
  store.updateEmployee(stanley.id, { reportsTo: pam.id === stanley.id ? michael.id : michael.id });
  assert.throws(() => store.updateEmployee(michael.id, { name: "Mike" }), /cannot be changed/);
  assert.throws(() => store.dropEmployee(michael.id), /cannot be deleted/);
  assert.throws(() => store.addEmployee({ name: "Second", role: "r", isFloorManager: true }), /already a floor manager/);
  assert.throws(() => store.updateEmployee(pam.id, { reportsTo: pam.id }), /circle/);
  assert.throws(() => store.updateEmployee(stanley.id, { reportsTo: stanley.id }), /circle/);
  assert.throws(() => store.updateEmployee(stanley.id, { reportsTo: "nobody" }), /names no employee/);

  store.updateEmployee(pam.id, { reportsTo: stanley.id });
  const rt = new FakeRuntime(async (req) => (req.employeeId === pam.id ? { ok: false, error: "boom" } : undefined));
  const engine = new Engine(store, rt, { procs: noProcs, retryBaseMs: 1 });
  store.enqueue(pam.id, { source: "schedule", from: "x", text: "go" });
  for (let i = 0; i < 12 && store.employee(pam.id)!.status === "active"; i++) { await engine.settle(); await new Promise((r) => setTimeout(r, 40)); }
  await engine.settle();
  assert.equal(store.employee(pam.id)!.status, "stopped");
  const told = rt.calls.filter((c) => c.employeeId === stanley.id).at(-1)!;
  assert.match(told.prompt, /Pam was stopped by the office/);
});

test("the floor is told in full once per session, then only when it has changed", async () => {
  const { store, michael, stanley, pam } = office();
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  const wake = async (ids: string[]) => {
    const from = rt.calls.length;
    for (const id of ids) store.enqueue(id, { source: "schedule", from: "check", text: "check" });
    await engine.settle();
    return (id: string) => rt.calls.slice(from).find((c) => c.employeeId === id)!.prompt;
  };
  const all = [michael.id, stanley.id, pam.id];

  // First wake of a session: everything in full.
  let of = await wake(all);
  assert.match(of(stanley.id), /On the floor:\n- Michael/);
  assert.match(of(stanley.id), /Your reports now:\n- Pam/);
  assert.match(of(pam.id), /On the floor:\n- Michael/);

  // Nothing changed: one line each, no list.
  of = await wake(all);
  assert.match(of(stanley.id), /The floor and the people you lead: as in your last wake \(the roster tool shows their state now\)\./);
  assert.ok(!/On the floor:\n|reports now:|Pam \(/.test(of(stanley.id)));
  assert.match(of(pam.id), /On the floor: the same people as in your last wake\./);
  assert.ok(!/Michael \(/.test(of(pam.id)));
  assert.ok(!/The floor now:/.test(of(michael.id)));

  // A report is paused: its lead and the floor manager hear the roster again, and everyone the list (the status is in it).
  store.updateEmployee(pam.id, { status: "paused" });
  of = await wake([michael.id, stanley.id]);
  assert.match(of(stanley.id), /Your reports now:\n- Pam[^\n]* · paused · /);
  assert.match(of(stanley.id), /On the floor:\n[\s\S]*- Pam \(pam-\w+\): Builder \[paused\]/);
  assert.match(of(michael.id), /The floor now:/);

  // A hire elsewhere on the floor: the list again, but a lead it does not report to keeps the short roster line.
  store.addEmployee({ name: "Oscar", role: "Counter", reportsTo: michael.id });
  of = await wake([michael.id, stanley.id]);
  assert.match(of(stanley.id), /On the floor:\n[\s\S]*- Oscar/);
  assert.match(of(stanley.id), /The people you lead: as in your last wake/);
  assert.ok(!/reports now:/.test(of(stanley.id)));
  assert.match(of(michael.id), /The floor now:[\s\S]*Oscar/);

  // A new session starts from nothing: in full again.
  store.setState(stanley.id, { sessionId: null });
  of = await wake([stanley.id]);
  assert.match(of(stanley.id), /On the floor:\n- Michael/);
  assert.match(of(stanley.id), /Your reports now:\n- Pam/);

  // After a compaction the list may be gone from the context: in full again.
  of = await wake([stanley.id]);
  assert.match(of(stanley.id), /as in your last wake/);
  store.setState(stanley.id, { lastCompactAt: new Date(Date.now() + 1000).toISOString() });
  of = await wake([stanley.id]);
  assert.match(of(stanley.id), /Your reports now:\n- Pam/);
});
