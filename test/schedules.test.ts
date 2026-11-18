// The schedule tools: who may make, see and drop a recurring schedule, and that one made by a tool fires.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { scheduleTools } from "../src/engine/schedules.ts";
import type { Employee } from "../src/types.ts";

const noProcs = { pidStarted: () => null, killGroup: () => false };
function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-sched-")));
  store.init();
  const michael = store.ensureFloorManager() ?? store.employees().find((e) => e.isFloorManager)!;
  store.saveSchedules([]);
  const stanley = store.addEmployee({ name: "Stanley", role: "Lead", runtime: "sdk", reportsTo: michael.id });
  const pam = store.addEmployee({ name: "Pam", role: "Writer", runtime: "sdk", reportsTo: stanley.id });
  const jim = store.addEmployee({ name: "Jim", role: "Sales", runtime: "sdk", reportsTo: michael.id });
  const call = (who: Employee, tool: string, args: Record<string, unknown> = {}) => scheduleTools(store, who).find((t) => t.name === tool)!.run(args);
  return { store, michael, stanley, pam, jim, call };
}

test("an employee schedules itself and those below it, and nobody else", async () => {
  const { store, michael, stanley, pam, jim, call } = office();
  assert.match((await call(pam, "schedule_add", { every_minutes: 1440, text: "Write the daily note." })).text, /made/);
  assert.match((await call(stanley, "schedule_add", { every_minutes: 60, text: "Check the queue.", employee: "Pam" })).text, /Pam is woken every 60/);
  assert.match((await call(michael, "schedule_add", { every_minutes: 10080, text: "Weekly numbers.", employee: jim.id })).text, /made/);
  const no = await call(pam, "schedule_add", { every_minutes: 60, text: "Do my work.", employee: "Jim" });
  assert.ok(no.isError); assert.match(no.text, /not one of them/);
  assert.ok((await call(jim, "schedule_add", { every_minutes: 60, text: "x", employee: "Stanley" })).isError, "a peer's lead is not below you");
  assert.equal(store.schedules().length, 3);
  assert.deepEqual(store.schedules().map((s) => s.createdBy), [pam.id, stanley.id, michael.id]);
});

test("bad input is refused with the reason", async () => {
  const { store, pam, call } = office();
  for (const args of [
    { every_minutes: 1, text: "too often" }, { every_minutes: "soon", text: "no number" }, { every_minutes: 60, text: "  " },
    { every_minutes: 60, text: "x".repeat(5000) }, { every_minutes: 9e9, text: "too rare" }, { every_minutes: 60, text: "x", employee: "Nobody" },
  ]) assert.ok((await call(pam, "schedule_add", args)).isError, JSON.stringify(args).slice(0, 60));
  assert.ok(!(await call(pam, "schedule_add", { every_minutes: 60, text: "same" })).isError);
  assert.match((await call(pam, "schedule_add", { every_minutes: 60, text: "same" })).text, /already exists/);
  for (let i = 0; i < 19; i++) await call(pam, "schedule_add", { every_minutes: 60, text: `job ${i}` });
  assert.match((await call(pam, "schedule_add", { every_minutes: 60, text: "one too many" })).text, /already has 20/);
  assert.equal(store.schedules().length, 20);
});

test("list shows what you may see; drop is for the maker and the managers above, never for the owner's own", async () => {
  const { store, michael, stanley, pam, jim, call } = office();
  await call(pam, "schedule_add", { every_minutes: 60, text: "Pam's own." });
  await call(jim, "schedule_add", { every_minutes: 60, text: "Jim's own." });
  store.saveSchedules([...store.schedules(), { id: "sch-owner", employee: pam.id, everyMinutes: 30, text: "From the owner.", createdAt: new Date().toISOString() }]);
  const [pams, jims] = store.schedules();
  assert.match((await call(stanley, "schedule_list")).text, /Pam's own/);
  assert.doesNotMatch((await call(stanley, "schedule_list")).text, /Jim's own/);
  assert.match((await call(michael, "schedule_list")).text, /Jim's own[\s\S]*From the owner|From the owner[\s\S]*Jim's own/);
  assert.match((await call(jim, "schedule_drop", { id: pams!.id })).text, /Not dropped/);
  assert.match((await call(pam, "schedule_drop", { id: "sch-owner" })).text, /owner made this/);
  assert.match((await call(stanley, "schedule_drop", { id: pams!.id })).text, /dropped\.$/);
  assert.match((await call(jim, "schedule_drop", { id: jims!.id })).text, /dropped\.$/);
  assert.ok((await call(jim, "schedule_drop", { id: "sch-none" })).isError);
  assert.deepEqual(store.schedules().map((s) => s.id), ["sch-owner"]);
});

test("a temp gets no schedule tools, and a schedule made by a tool wakes its employee when due", async () => {
  const { store, pam, call } = office();
  assert.deepEqual(scheduleTools(store, { ...pam, kind: "temp" }), []);
  await call(pam, "schedule_add", { every_minutes: 5, text: "Say TICK." });
  const seen: string[] = [];
  const rt = new FakeRuntime(async (req) => { seen.push(req.prompt); return {}; });
  const engine = new Engine(store, rt, { procs: noProcs });
  engine.tick(); await engine.settle();
  assert.equal(seen.length, 0, "not due yet");
  // Six minutes later: the schedule is past its five.
  store.saveSchedules(store.schedules().map((s) => ({ ...s, createdAt: new Date(Date.now() - 6 * 60_000).toISOString() })));
  engine.tick(); await engine.settle();
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /Say TICK\./);
});
