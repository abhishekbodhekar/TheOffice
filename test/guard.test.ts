// Guardrails, schedules, compact, clear and interrupt. Fake runtime; each rule is tripped on purpose.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { TurnGuard } from "../src/engine/guard.ts";
import { ownerSay } from "../src/engine/mail.ts";
import { answerPermission } from "../src/engine/permissions.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { RuntimeEvent, TurnRequest } from "../src/runtime/types.ts";

function office(settings: Record<string, unknown> = {}) {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-guard-")));
  store.init();
  fs.writeFileSync(store.p("office.json"), JSON.stringify(settings));
  const stanley = store.addEmployee({ name: "Stanley", role: "Manager" });
  const pam = store.addEmployee({ name: "Pam", role: "Builder", reportsTo: stanley.id });
  return { store, stanley, pam };
}
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cutOrDone = (req: TurnRequest, ms = 2000) => new Promise<void>((r) => {
  const t = setTimeout(r, ms);
  req.signal.addEventListener("abort", () => { clearTimeout(t); r(); });
});
const promptsOf = (rt: FakeRuntime, id: string) => rt.calls.filter((c) => c.employeeId === id).map((c) => c.prompt);

test("the guard rules, one by one", () => {
  const limits = { loopLimit: 3, errorLimit: 2, outputTokensPerMinute: 100 };
  const call = (input: unknown): RuntimeEvent => ({ type: "tool_use", id: "x", name: "Bash", input });
  const res = (isError: boolean): RuntimeEvent => ({ type: "tool_result", id: "x", content: "", isError });

  let g = new TurnGuard(limits);
  assert.equal(g.see(call({ c: "ls" })), null);
  assert.equal(g.see(call({ c: "ls" })), null);
  assert.equal(g.see(call({ c: "pwd" })), null, "a different call starts the count again");
  assert.equal(g.see(call({ c: "pwd" })), null);
  assert.equal(g.see(call({ c: "pwd" }))?.rule, "loop");

  g = new TurnGuard(limits);
  assert.equal(g.see(res(true)), null);
  assert.equal(g.see(res(false)), null, "a call that works clears the count");
  assert.equal(g.see(res(true)), null);
  assert.equal(g.see(res(true))?.rule, "errors");

  let now = 0;
  g = new TurnGuard(limits, () => now);
  assert.equal(g.see({ type: "usage", outputTokens: 60 }), null);
  now = 61_000;
  assert.equal(g.see({ type: "usage", outputTokens: 60 }), null, "tokens older than a minute do not count");
  now = 62_000;
  assert.equal(g.see({ type: "usage", outputTokens: 60 })?.rule, "spend");
});

test("a looping employee is warned, then restricted, then stopped; its manager is told each time and the owner at the stop", async () => {
  const { store, stanley, pam } = office({ loopLimit: 4 });
  const boss = store.addEmployee({ name: "Michael", role: "Floor", isFloorManager: true });
  store.updateEmployee(stanley.id, { reportsTo: boss.id });
  const rt = new FakeRuntime(async (req, emit) => {
    if (req.employeeId !== pam.id) return;
    for (let i = 0; i < 10 && !req.signal.aborted; i++) emit({ type: "tool_use", id: `u${i}`, name: "Bash", input: { command: "npm test" } });
    await cutOrDone(req);
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(pam.id, { source: "mail", from: stanley.id, text: "Fix the build." });
  await engine.settle();

  const pamPrompts = promptsOf(rt, pam.id);
  assert.equal(pamPrompts.length, 3);
  assert.match(pamPrompts[1]!, /Notice from The Office: guardrail[\s\S]*Guardrail warning: you made the same Bash call 4 times in a row/);
  assert.match(pamPrompts[1]!, /Fix the build\./, "the unfinished mail comes again");
  assert.match(pamPrompts[2]!, /Guardrail, second time/);
  assert.equal(store.employee(pam.id)!.status, "stopped");
  const told = promptsOf(rt, stanley.id).join("\n");
  assert.match(told, /Pam was warned by a guardrail/);
  assert.match(told, /Pam was restricted by a guardrail/);
  assert.match(told, /Pam was stopped by a guardrail/);
  assert.ok(store.messages().some((m) => m.to === "owner" && /stopped by a guardrail/.test(m.subject)));
  const rec = store.readRecord(pam.id, store.state(pam.id).sessionId);
  assert.deepEqual(rec.filter((e) => e.type === "guard").map((e) => (e as { level: number }).level), [1, 2, 3]);
  assert.equal(store.queue(pam.id).length > 0, true, "its mail is kept");
});

test("an error storm trips too, and a clean turn steps the level back down", async () => {
  const { store, pam } = office({ errorLimit: 3 });
  let bad = true;
  const rt = new FakeRuntime(async (req, emit) => {
    if (req.employeeId !== pam.id || !bad) return;
    bad = false;
    for (let i = 0; i < 5 && !req.signal.aborted; i++) emit({ type: "tool_result", id: `u${i}`, content: "no", isError: true });
    await cutOrDone(req);
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(pam.id, { source: "schedule", from: "x", text: "go" });
  await engine.settle();
  assert.match(promptsOf(rt, pam.id)[1]!, /3 tool calls in a row failed/);
  assert.equal(store.state(pam.id).guardLevel, 0, "warned, then a clean turn");
  assert.equal(store.employee(pam.id)!.status, "active");
});

test("a turn that goes silent is cut and its manager told, but waiting on the owner is not a stall", async () => {
  const { store, stanley, pam } = office({ stallMs: 80, permissionTimeoutMs: 5000 });
  let n = 0;
  const rt = new FakeRuntime(async (req) => {
    if (req.employeeId !== pam.id) return;
    n++;
    if (n === 1) await cutOrDone(req, 5000); // silent
    if (n === 2) await req.askPermission("Bash", { command: "docker ps" }, req.signal); // waits on the owner
  });
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10, retryBaseMs: 1 });
  engine.start();
  store.enqueue(pam.id, { source: "schedule", from: "x", text: "go" });
  while (store.state(pam.id).failures === 0) await sleep(10);
  assert.match(store.state(pam.id).lastError!, /stalled/);
  while (!store.permissionRequests().some((p) => p.status === "open")) await sleep(10);
  await sleep(250); // well past the stall time
  assert.ok(store.state(pam.id).lock, "still running, waiting on the owner");
  answerPermission(store, store.permissionRequests().find((p) => p.status === "open")!.id, true);
  while (store.state(pam.id).turns === 0) await sleep(10);
  while (!promptsOf(rt, stanley.id).length) await sleep(10);
  await engine.stop();
  assert.match(promptsOf(rt, stanley.id).join("\n"), /Pam stalled/);
});

test("the Claude plan's usage limit holds only Claude employees, keeps their queues, and their work resumes after the reset", async () => {
  const { store, stanley, pam } = office();
  const dwight = store.addEmployee({ name: "Dwight", role: "Builder", reportsTo: stanley.id, engine: "codex" });
  let limited = true;
  const rt = new FakeRuntime(async (req) => {
    if (!limited || req.employeeId !== pam.id) return;
    limited = false;
    return { ok: false, error: "rate_limit", limited: { resetsAt: Date.now() - 29_000 } }; // the hold ends about a second from now
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(stanley.id, { source: "schedule", from: "x", text: "zero" }); // gives Stanley a session, so a compact would run
  await engine.settle();
  store.enqueue(pam.id, { source: "schedule", from: "x", text: "one" });
  await engine.settle();
  assert.equal(store.pause(), null, "a plan's limit does not pause the floor");
  assert.ok(store.planHolds().claude, "the Claude plan is held");
  assert.equal(store.planHolds().codex, undefined);
  assert.equal(store.state(pam.id).failures, 0, "a limit is nobody's failure");
  assert.equal(store.queue(pam.id).length, 1);

  store.enqueue(stanley.id, { source: "schedule", from: "x", text: "two" });
  store.enqueue(dwight.id, { source: "schedule", from: "x", text: "three" });
  store.setState(stanley.id, { compactDue: true });
  await engine.settle();
  assert.equal(promptsOf(rt, dwight.id).length, 1, "a Codex employee works on through a Claude limit");
  assert.equal(promptsOf(rt, stanley.id).length, 1, "a Claude employee waits, even for a compact");
  assert.equal(rt.calls.length, 3);

  await sleep(1100);
  await engine.settle();
  assert.deepEqual(store.planHolds(), {}, "the hold ends at the reset");
  assert.ok(promptsOf(rt, stanley.id).length >= 2);
  assert.match(promptsOf(rt, pam.id)[1]!, /Repeated: a turn that did not finish/);
  assert.equal(store.queue(pam.id).length, 0);
});

test("the ChatGPT plan's usage limit holds only Codex employees: Claude employees' mail runs meanwhile", async () => {
  const { store, stanley, pam } = office();
  const suraj = store.addEmployee({ name: "Suraj", role: "Builder", reportsTo: stanley.id, engine: "codex" });
  const amol = store.addEmployee({ name: "Amol", role: "Builder", reportsTo: stanley.id, engine: "codex" });
  let limited = true;
  const rt = new FakeRuntime(async (req) => {
    if (!limited || req.employeeId !== suraj.id) return;
    limited = false;
    return { ok: false, error: "usageLimitExceeded", limited: { resetsAt: Date.now() - 29_000 } };
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(suraj.id, { source: "schedule", from: "x", text: "one" });
  await engine.settle();
  assert.equal(store.pause(), null, "a Codex limit does not pause the floor");
  const hold = store.planHolds().codex;
  assert.ok(hold);
  assert.match(hold.reason, /ChatGPT plan/);
  assert.equal(store.planHolds().claude, undefined);

  store.enqueue(amol.id, { source: "schedule", from: "x", text: "two" });
  ownerSay(store, pam.id, "A job for Pam.");
  store.enqueue(stanley.id, { source: "schedule", from: "x", text: "three" });
  await engine.settle();
  assert.equal(promptsOf(rt, pam.id).length, 1, "a Claude employee's mail runs during a Codex limit");
  assert.equal(promptsOf(rt, stanley.id).length, 1);
  assert.equal(promptsOf(rt, amol.id).length, 0, "every Codex employee waits, not only the one that hit the limit");
  assert.equal(store.queue(amol.id).length, 1);

  await sleep(1100);
  await engine.settle();
  assert.deepEqual(store.planHolds(), {});
  assert.equal(promptsOf(rt, amol.id).length, 1);
  assert.match(promptsOf(rt, suraj.id)[1]!, /Repeated: a turn that did not finish/);
});

test("a temp on a held plan is not retired for idling", () => {
  const { store, stanley } = office({ tempIdleMs: 1 });
  const temp = store.addEmployee({ name: "Tem", role: "Temp", reportsTo: stanley.id, kind: "temp", engine: "codex" });
  const engine = new Engine(store, new FakeRuntime(), { procs: noProcs });
  store.setPlanHold("codex", { until: new Date(Date.now() + 60_000).toISOString(), reason: "test", employee: temp.id });
  engine.housekeeping(Date.now() + 10_000);
  assert.equal(store.employee(temp.id)?.status, "active", "quiet time on a held plan is not idling");
  store.setPlanHold("codex", null);
  engine.housekeeping(Date.now() + 10_000);
  assert.notEqual(store.employee(temp.id)?.status, "active");
});

test("a schedule wakes an employee again and again, without piling up", async () => {
  const { store, stanley } = office();
  store.saveSchedules([{ id: "sch-1", employee: stanley.id, everyMinutes: 0.001, text: "Check your team.", createdAt: new Date(Date.now() - 1000).toISOString() }]);
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  engine.tick();
  await engine.settle();
  assert.match(rt.calls[0]!.prompt, /Schedule: sch-1 ---\nCheck your team\./);
  store.updateEmployee(stanley.id, { status: "paused" });
  await sleep(80);
  engine.tick();
  assert.equal(store.queue(stanley.id).length, 0, "a paused employee gets none");
  store.updateEmployee(stanley.id, { status: "active" });
  const hold = new FakeRuntime(async (req) => cutOrDone(req, 150));
  const e2 = new Engine(store, hold, { procs: noProcs });
  await sleep(80);
  e2.tick();
  await sleep(80);
  e2.tick();
  await sleep(80);
  e2.tick();
  assert.ok(store.queue(stanley.id).filter((i) => i.source === "schedule").length <= 2, "an unread firing is not doubled");
  await e2.stop();
});

test("a big context is compacted when the turn ends, before the next turn, and at most once in the set time", async () => {
  const { store, pam } = office({ compactAt200k: 1000 });
  const rt = new FakeRuntime(async (req, emit) => {
    if (req.prompt.startsWith("/compact")) {
      emit({ type: "compacted", preTokens: 5000, postTokens: 400 });
      return { contextTokens: 400 };
    }
    return { contextTokens: 5000 };
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(pam.id, { source: "schedule", from: "x", text: "one" });
  await engine.settle();
  assert.equal(rt.calls.length, 2);
  assert.match(rt.calls[1]!.prompt, /^\/compact Keep: the current task/);
  assert.equal(rt.calls[1]!.resume, "fake-session-1");
  assert.equal(store.state(pam.id).contextTokens, 400);
  assert.equal(store.state(pam.id).compactDue, false);
  assert.ok(store.readRecord(pam.id, "fake-session-1").some((e) => e.type === "compacted"));

  store.enqueue(pam.id, { source: "schedule", from: "x", text: "two" });
  await engine.settle();
  assert.equal(rt.calls.length, 3, "big again, but compacted a moment ago");

  const small = office({});
  const rt2 = new FakeRuntime(async () => ({ contextTokens: 50_000 }));
  const e2 = new Engine(small.store, rt2, { procs: noProcs });
  small.store.enqueue(small.pam.id, { source: "schedule", from: "x", text: "one" });
  await e2.settle();
  assert.equal(rt2.calls.length, 1, "under the bar: no compact");
});

test("the owner's commands: interrupt, compact, clear", async () => {
  const { store, pam } = office();
  let hold = true;
  const rt = new FakeRuntime(async (req, emit) => {
    if (req.prompt.startsWith("/compact")) { emit({ type: "compacted", preTokens: 900, postTokens: 300 }); return { contextTokens: 300 }; }
    if (hold && /Long job/.test(req.prompt)) await cutOrDone(req, 5000);
  });
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10 });
  engine.start();
  ownerSay(store, pam.id, "Long job.");
  while (!store.state(pam.id).lock) await sleep(10);
  store.addControl("interrupt", pam.id);
  while (store.state(pam.id).lock) await sleep(10);
  hold = false;
  await sleep(60);
  assert.equal(promptsOf(rt, pam.id).length, 1, "an interrupted employee waits; it is not woken again by the same words");
  assert.equal(store.queue(pam.id).length, 0);
  const last = store.readRecord(pam.id, "fake-session-1").at(-1)!;
  assert.ok(last.type === "turn_failed" && /interrupted by the owner/.test(last.error));

  store.addControl("compact", pam.id);
  while (store.state(pam.id).contextTokens !== 300) await sleep(10);

  store.addControl("clear", pam.id);
  while (store.state(pam.id).sessionId !== null) await sleep(10);
  assert.match(promptsOf(rt, pam.id).at(-1)!, /about to end this session[\s\S]*handoff\.md/);
  assert.deepEqual(store.state(pam.id).pastSessions, ["fake-session-1"]);
  ownerSay(store, pam.id, "Carry on.");
  while (store.state(pam.id).turns < 1) await sleep(10);
  await engine.stop();
  const lastPam = rt.calls.filter((c) => c.employeeId === pam.id).at(-1)!;
  assert.equal(lastPam.resume, null, "a fresh session");
  assert.notEqual(store.state(pam.id).sessionId, "fake-session-1");
  assert.match(lastPam.standing, /read handoff\.md/);
});

test("a lead can ask for a report's compact, and only for someone it leads", async () => {
  const { store, stanley, pam } = office();
  const other = store.addEmployee({ name: "Jim", role: "r" });
  const out: string[] = [];
  const rt = new FakeRuntime(async (req, emit) => {
    if (req.prompt.startsWith("/compact")) { emit({ type: "compacted", preTokens: 9, postTokens: 3 }); return; }
    if (req.employeeId !== stanley.id) return;
    const t = req.tools.find((x) => x.name === "request_compact")!;
    out.push((await t.run({ employee: "Jim" })).text);
    out.push((await t.run({ employee: "Pam" })).text);
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  store.enqueue(pam.id, { source: "schedule", from: "x", text: "work" });
  await engine.settle();
  store.enqueue(stanley.id, { source: "schedule", from: "x", text: "check" });
  await engine.settle();
  assert.match(out[0]!, /only ask this for someone you lead/);
  assert.match(out[1]!, /Pam will be compacted/);
  assert.ok(rt.calls.some((c) => c.employeeId === pam.id && c.prompt.startsWith("/compact")));
  assert.ok(!rt.calls.some((c) => c.employeeId === other.id));
});
