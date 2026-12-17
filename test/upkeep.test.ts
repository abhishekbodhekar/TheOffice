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
import { checkRules, lastCompactSummary, rulesBytes, searchNotes, trimHandoff, trimMemory, writeLastSession } from "../src/engine/upkeep.ts";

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

test("Rules have their own cap: they never move, do not use up the room of other notes, and the employee is told once a day", () => {
  const { store, pam, file } = office();
  store.saveSettings({ ...store.settings(), memoryCapKb: 4, rulesCapKb: 2 });
  const rules = `## Rules\n${"- always check the tests before done\n".repeat(80)}`; // about 3 KB: over its own cap
  const notes = Array.from({ length: 4 }, (_, i) => `## topic-${i}\n${"a fact worth keeping. ".repeat(20)}\n`).join("\n"); // about 1.7 KB
  fs.writeFileSync(file("memory.md"), `# Memory\n\n${rules}\n${notes}`);
  assert.ok(rulesBytes(store, pam.id) > 2048);
  assert.equal(trimMemory(store, pam.id), 0, "the file is over 4 KB only because of its Rules: no note is moved for that");
  assert.ok(fs.readFileSync(file("memory.md"), "utf8").includes("topic-0"));

  const t0 = Date.parse("2026-11-23T10:00:00Z");
  assert.equal(checkRules(store, pam.id, t0), true);
  const told = store.queue(pam.id).at(-1)!;
  assert.equal(told.source, "office");
  assert.match(told.text, /Rules part of your memory\.md is [\d.]+ KB; the office's limit is 2\.0 KB/);
  assert.equal(checkRules(store, pam.id, t0 + 3600_000), false, "not again within a day");
  assert.equal(checkRules(store, pam.id, t0 + 25 * 3600_000), true, "again the next day while it is still over");
  fs.writeFileSync(file("memory.md"), `# Memory\n\n## Rules\n- one rule\n\n${notes}`);
  assert.equal(checkRules(store, pam.id, t0 + 50 * 3600_000), false, "tidied: nothing more is said");
  assert.equal(store.settings().rulesCapKb, 2);
  assert.equal(new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-upkeep-"))).settings().rulesCapKb, 48, "48 KB unless the owner changes it");
});

test("a clear leaves last-session.md: the cleared session's compact summary and the paths of the transcripts", async () => {
  const { store, pam, file } = office();
  let n = 0;
  const rt = new FakeRuntime(async () => ({ sessionId: `sess-${++n}` }));
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10 });
  engine.start();
  const turns = (k: number) => new Promise<void>((r) => { const t = setInterval(() => { if (store.state(pam.id).turns >= k && !store.state(pam.id).lock) { clearInterval(t); r(); } }, 10); });
  ownerSay(store, pam.id, "First job.");
  await turns(1);
  const first = store.state(pam.id).sessionId!;
  // What Claude Code writes into a transcript when it compacts; the newest one counts.
  fs.mkdirSync(path.dirname(store.transcript(pam.id, first)), { recursive: true });
  fs.writeFileSync(store.transcript(pam.id, first), [
    JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }),
    JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: "An older summary." } }),
    JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: [{ type: "text", text: "The summary: Pam was building the login page." }] } }),
    "{ a torn line",
  ].join("\n"));
  assert.equal(lastCompactSummary(store.transcript(pam.id, first)), "The summary: Pam was building the login page.");
  store.setState(pam.id, { clearDue: true });
  engine.tick();
  await new Promise<void>((r) => { const t = setInterval(() => { if (store.state(pam.id).lastClearAt && !store.state(pam.id).lock) { clearInterval(t); r(); } }, 10); });
  const text = fs.readFileSync(file("last-session.md"), "utf8");
  assert.match(text, new RegExp(`session ${first} was cleared`));
  assert.ok(text.includes(store.transcript(pam.id, first)));
  assert.match(text, /The summary: Pam was building the login page\./);
  assert.doesNotMatch(text, /An older summary/);
  await engine.stop();

  // A session that was never compacted says so, and earlier sessions are listed newest first, ten at most.
  writeLastSession(store, pam.id, "sess-new", Array.from({ length: 12 }, (_, i) => `old-${i}`));
  const again = fs.readFileSync(file("last-session.md"), "utf8");
  assert.match(again, /never compacted/);
  const listed = again.split("\n").filter((l) => l.startsWith("- ")).map((l) => path.basename(l, ".jsonl"));
  assert.deepEqual(listed, ["sess-new", "old-11", "old-10", "old-9", "old-8", "old-7", "old-6", "old-5", "old-4", "old-3"]);
});

test("an OpenCode employee's last-session.md points at the office's own record of its sessions, not OpenCode's database", () => {
  const { store } = office();
  const oscar = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode" });
  // OpenCode keeps all of an employee's sessions in one database: that is its transcript, for a restore's check.
  assert.equal(store.transcript(oscar.id, "ses_1"), path.join(store.opencodeHome(), "db", `${oscar.id}.db`));
  store.record(oscar.id, "ses_2", { type: "text", text: "the ledger is balanced", at: "2026-12-17T00:00:00Z" } as never);
  writeLastSession(store, oscar.id, "ses_2", ["ses_1"]);
  const text = fs.readFileSync(path.join(store.employeeDir(oscar.id), "last-session.md"), "utf8");
  const listed = text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  assert.deepEqual(listed, [store.recordPath(oscar.id, "ses_2"), store.recordPath(oscar.id, "ses_1")]);
  assert.ok(fs.readFileSync(listed[0]!, "utf8").includes("the ledger is balanced"), "a listed record is the real one");
  assert.ok(!text.includes("opencode-home"), "no path into OpenCode's folder");
  assert.doesNotMatch(text, /Claude Code/);
});
