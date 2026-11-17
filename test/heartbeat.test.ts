// The floor heartbeat and the floor manager's stand-up.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { heartbeatDue, digest } from "../src/engine/heartbeat.ts";
import { sendMessage } from "../src/engine/mail.ts";
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const MIN = 60_000;

function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-beat-")));
  store.init();
  const fm = store.ensureFloorManager();
  const ram = store.addEmployee({ name: "Ram", role: "Lead" });
  const sita = store.addEmployee({ name: "Sita", role: "Builder", reportsTo: ram.id });
  return { store, fm, ram, sita };
}

test("heartbeat: due when the floor goes quiet after work, once, and again only for open tasks after a long while", () => {
  const { store, fm, ram, sita } = office();
  const now = Date.now();
  const none = new Set<string>();
  assert.equal(heartbeatDue(store, fm, none, 0, now), null, "nobody has worked: nothing to tell");
  store.setState(sita.id, { lastTurnAt: new Date(now - 2 * MIN).toISOString() });
  assert.equal(heartbeatDue(store, fm, none, 0, now), null, "work two minutes ago: not quiet yet");
  store.setState(sita.id, { lastTurnAt: new Date(now - 6 * MIN).toISOString() });
  sendMessage(store, sita.id, { to: ram.id, type: "done", work: "m3", subject: "M3 alerts are built", body: "see branch" });
  assert.equal(heartbeatDue(store, fm, new Set([ram.id]), 0, now), null, "someone is running: not quiet");
  assert.equal(heartbeatDue(store, fm, none, 0, now), null, "Ram has mail to read and will start: not quiet");
  store.setState(ram.id, { waitingOn: "ask-1" }); // held up, so he will not start by himself
  const text = heartbeatDue(store, fm, none, 0, now)!;
  assert.match(text, /quiet for 6 minute/);
  assert.match(text, /Sita to Ram \[done\] M3 alerts are built/);
  assert.match(text, /Worked since then: Sita/);
  assert.equal(heartbeatDue(store, fm, none, now, now + MIN), null, "told once: not again while nothing moves");
  store.saveTasks([{ id: "t1", title: "Ship M4", status: "doing", owner: sita.id, note: "", createdBy: fm.id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as never]);
  assert.equal(heartbeatDue(store, fm, none, now, now + 10 * MIN), null, "open task, but looked ten minutes ago");
  assert.match(heartbeatDue(store, fm, none, now, now + 31 * MIN)!, /tasks are still open[\s\S]*\[doing\] Ship M4 · Sita/);
  store.saveSettings({ ...store.settings(), heartbeat: false });
  assert.equal(heartbeatDue(store, fm, none, now, now + 31 * MIN), null, "switched off");
  assert.match(digest(store, fm, 0), /Mail between others/);
});

test("the stand-up comes with the office once, wakes Michael with a digest, and is skipped on a floor that did not move", async () => {
  const { store, fm, sita } = office();
  const standup = store.schedules().find((s) => s.kind === "standup")!;
  assert.equal(standup.employee, fm.id);
  assert.equal(standup.everyMinutes, 60);
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10 });
  // An hour passed and nobody worked: no turn for Michael.
  store.saveScheduleState({ standup: new Date(Date.now() - 61 * MIN).toISOString() });
  engine.tick();
  await engine.settle();
  assert.equal(rt.calls.length, 0);
  // An hour passed and Sita worked: Michael gets the stand-up with the digest.
  const last = Date.now() - 61 * MIN;
  store.saveScheduleState({ standup: new Date(last).toISOString(), heartbeat: new Date().toISOString() });
  store.setState(sita.id, { lastTurnAt: new Date(Date.now() - 20 * MIN).toISOString() });
  engine.tick();
  await engine.settle();
  assert.equal(rt.calls.length, 1);
  assert.equal(rt.calls[0]!.employeeId, fm.id);
  assert.match(rt.calls[0]!.prompt, /Stand-up\.[\s\S]*Worked since then: Sita/);
  await engine.stop();
  // Deleted by the owner: not made again.
  store.saveSchedules([]);
  store.ensureFloorManager();
  assert.equal(store.schedules().length, 0);
});
