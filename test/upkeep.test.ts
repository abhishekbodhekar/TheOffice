// Notes upkeep, token budgets and limits on temps.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { ownerSay, sendMessage } from "../src/engine/mail.ts";
import { searchNotes, trimHandoff, trimMemory } from "../src/engine/upkeep.ts";

const noProcs = { pidStarted: () => null, killGroup: () => false };
function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-upkeep-")));
  store.init();
  store.ensureFloorManager();
  store.saveSchedules([]);
  const pam = store.addEmployee({ name: "Pam", role: "Builder", runtime: "sdk" });
  return { store, pam, file: (n: string) => path.join(store.employeeDir(pam.id), n) };
}

test("handoff.md keeps its newest sections; older ones move to the archive word for word", () => {
  const { store, pam, file } = office();
  const sec = (n: number) => `## job-${n} | Job ${n}\n_touched: 2026-01-${String(n).padStart(2, "0")}T00:00:00Z_\nState: step ${n}\n`;
  fs.writeFileSync(file("handoff.md"), `# Handoff\n\n${Array.from({ length: 15 }, (_, i) => sec(i + 1)).join("\n")}`);
  assert.equal(trimHandoff(store, pam.id), 3);
  const now = fs.readFileSync(file("handoff.md"), "utf8");
  const old = fs.readFileSync(file("handoff-archive.md"), "utf8");
  assert.ok(now.startsWith("# Handoff") && !now.includes("job-3 |") && now.includes("job-4 |") && now.includes("job-15 |"));
  assert.ok(old.includes("State: step 1") && old.includes("State: step 3") && !old.includes("job-4 |"));
  assert.equal(trimHandoff(store, pam.id), 0);
});

test("memory.md stays under its cap; Rules never move; nothing is lost; search finds archived notes", () => {
  const { store, pam, file } = office();
  store.saveSettings({ ...store.settings(), memoryCapKb: 8 });
  const fact = (n: number) => `## Topic ${n}\nFact ${n}: the widget-${n} server lives at host-${n}.\n${"filler line about nothing much.\n".repeat(30)}`;
  const before = `# Memory\n\n## Rules (never moved)\n- Always run the tests.\n\n${Array.from({ length: 12 }, (_, i) => fact(i + 1)).join("\n")}`;
  fs.writeFileSync(file("memory.md"), before);
  assert.ok(trimMemory(store, pam.id) > 0);
  const now = fs.readFileSync(file("memory.md"), "utf8");
  const old = fs.readFileSync(file("memory-archive.md"), "utf8");
  assert.ok(Buffer.byteLength(now) <= 8 * 1024);
  assert.ok(now.includes("Always run the tests.") && now.includes("Topic 12") && !now.includes("Fact 1:"));
  for (let n = 1; n <= 12; n++) assert.ok((now + old).includes(`Fact ${n}: the widget-${n} server`), `fact ${n} is kept somewhere`);
  const found = searchNotes(store, pam.id, "widget-1 server");
  assert.ok(found.includes("memory-archive.md") && found.includes("host-1."));
  assert.ok(searchNotes(store, pam.id, "zebra").startsWith("Nothing"));
});

test("one huge section gives up its oldest lines", () => {
  const { store, pam, file } = office();
  store.saveSettings({ ...store.settings(), memoryCapKb: 4 });
  fs.writeFileSync(file("memory.md"), `# Memory\n\n## Rules\n- Keep.\n\n## Facts\n${Array.from({ length: 400 }, (_, i) => `- fact number ${i}`).join("\n")}\n`);
  trimMemory(store, pam.id);
  const now = fs.readFileSync(file("memory.md"), "utf8");
  assert.ok(Buffer.byteLength(now) <= 4 * 1024 && now.includes("fact number 399") && !now.includes("fact number 0\n"));
  assert.ok(fs.readFileSync(file("memory-archive.md"), "utf8").includes("- fact number 0\n"));
});

test("a token budget holds an employee's turns, except on the owner's word", async () => {
  const { store, pam } = office();
  store.saveSettings({ ...store.settings(), budgetEmployeeTokens: 100 });
  const rt = new FakeRuntime(async () => ({ usage: { input: 80, output: 40, cacheRead: 9999, cacheWrite: 0 } }));
  const engine = new Engine(store, rt, { procs: noProcs });
  sendMessage(store, "office", { to: pam.id, type: "inform", work: "w", subject: "one", body: "first" });
  await engine.settle();
  assert.equal(rt.calls.length, 1);
  assert.equal(engine.tokensUsed(pam.id), 120); // cache reads are not counted
  sendMessage(store, "office", { to: pam.id, type: "inform", work: "w", subject: "two", body: "second" });
  engine.tick(); engine.tick();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(rt.calls.length, 1, "over budget: the mail waits");
  assert.equal(store.state(pam.id).overBudget, true);
  ownerSay(store, pam.id, "carry on");
  engine.tick();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(rt.calls.length, 2, "the owner's word still starts a turn");
  await engine.stop();
});

test("a temp that goes quiet without reporting done is removed, and its starter is told", async () => {
  const { store, pam } = office();
  const temp = store.addEmployee({ kind: "temp", name: "Pam-temp-1", role: "Temp", startedBy: pam.id, reportsTo: pam.id, objective: "x", runtime: "sdk" });
  store.setState(temp.id, { lastTurnAt: new Date(Date.now() - 31 * 60_000).toISOString() });
  store.saveSettings({ ...store.settings(), tempIdleMs: 40 });
  const engine = new Engine(store, new FakeRuntime(), { procs: noProcs });
  engine.tick();
  assert.equal(store.employee(temp.id)?.status, "active", "quiet time from before the server started is not counted");
  await new Promise((r) => setTimeout(r, 80));
  store.setPause({ until: "9999-12-31T00:00:00.000Z", reason: "test", by: "owner" });
  engine.housekeeping(Date.now());
  assert.equal(store.employee(temp.id)?.status, "active", "nor while the floor is paused");
  store.setPause(null);
  engine.housekeeping(Date.now());
  assert.equal(store.employee(temp.id)?.status, "archived");
  assert.ok(store.messages().some((m) => m.to === pam.id && /removed without finishing/.test(m.subject)));
  await engine.stop();
});

test("review fixes: the newest handoff section is never the one archived; a damaged state file does not stop the floor; a dead backup's hold is removed", async () => {
  const { store, pam, file } = office();
  store.saveSettings({ ...store.settings(), handoffKeep: 3 });
  fs.writeFileSync(file("handoff.md"), "# Handoff\n\n## new | New\n_touched: 2026-11-18T00:00:00Z_\nState: now\n\n## none | No time\nState: old\n\n## a | A\n_touched: 2026-11-01T00:00:00Z_\n\n## b | B\n_touched: 2026-11-02T00:00:00Z_\n");
  trimHandoff(store, pam.id);
  const now = fs.readFileSync(file("handoff.md"), "utf8");
  assert.ok(now.includes("## new | New") && !now.includes("## none |"));

  fs.writeFileSync(path.join(store.employeeDir(pam.id), "state.json"), "{ broken");
  assert.equal(store.state(pam.id).turns, 0);
  fs.writeFileSync(store.p("hold.json"), JSON.stringify({ by: "backup", since: new Date().toISOString(), pid: 999_999_99 }));
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "hello");
  await engine.settle();
  assert.equal(rt.calls.length, 1, "the turn ran: the dead backup's hold was removed");
  assert.equal(fs.existsSync(store.p("hold.json")), false);
  await engine.stop();
});
