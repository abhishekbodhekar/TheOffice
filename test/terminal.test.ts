// The terminal runtime, against a stand-in for the Claude Code program (test/fake-claude.mjs) in a real terminal.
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
import { TerminalRuntime } from "../src/runtime/terminal.ts";
import { ownerSay } from "../src/engine/mail.ts";
import { answerPermission } from "../src/engine/permissions.ts";
import type { Procs } from "../src/engine/proc.ts";
import { saveSecret } from "../src/secrets.ts";
import { saveToolServer } from "../src/tool-servers.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const until = async (ok: () => boolean, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
};

/** A browser's view of a terminal, as the runtime sees it: what it was shown and told. */
function watch(terminals: TerminalRuntime, id: string) {
  const w = { snapshot: null as string | null, seen: "", yours: false, cols: 0, rows: 0, sizes: [] as string[] };
  const view = terminals.attach(id, {
    open: (snapshot, cols, rows, yours) => Object.assign(w, { snapshot, cols, rows, yours }),
    data: (d) => { w.seen += d; },
    size: (cols, rows, yours) => { Object.assign(w, { cols, rows, yours }); w.sizes.push(`${cols}x${rows}${yours ? " mine" : ""}`); },
  })!;
  return Object.assign(w, { view });
}

test("an employee set to run as a terminal: turns, a permission question, an office tool, compact, and the owner typing into it", async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-token";
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-term-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const pam = store.addEmployee({ name: "Pam", role: "Builder", reportsTo: jan.id, runtime: "sdk" });
  const sdk = new FakeRuntime();
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(sdk, terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  const texts = () => store.readRecord(jan.id, store.state(jan.id).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text);
  const turns = (n: number) => () => store.state(jan.id).turns >= n && !store.state(jan.id).lock;

  // The terminal is opened without being asked, so the owner can look at it.
  await until(() => terminals.has(jan.id), "the terminal to open");
  assert.equal(terminals.has(pam.id), false, "an SDK employee has no terminal");

  // A turn: the wake is typed in, the words come back from the transcript, the session is kept.
  ownerSay(store, jan.id, "First job.\nOn two lines.");
  await until(turns(1), "the first turn");
  assert.match(texts().at(-1)!, /^echo: \[The Office\] Wake at/);
  const session = store.state(jan.id).sessionId!;
  assert.ok(fs.existsSync(store.transcript(jan.id, session)));
  assert.equal(store.state(jan.id).contextTokens, 105);
  assert.equal(sdk.calls.length, 0, "the SDK runtime was not used for a terminal employee");

  // A permission prompt in the terminal becomes a question to the owner, and the answer goes back.
  ownerSay(store, jan.id, "PERMISSION please.");
  await until(() => store.permissionRequests().some((p) => p.status === "open"), "the permission question");
  assert.equal(store.state(jan.id).waitingOn?.startsWith("perm-"), true);
  answerPermission(store, store.permissionRequests()[0]!.id, true);
  await until(turns(2), "the second turn");
  assert.equal(texts().at(-1), "permission: allow");
  assert.equal(store.state(jan.id).sessionId, session, "the same session");

  // An office tool, served to the terminal by the bridge, runs inside the server.
  ownerSay(store, jan.id, "Use a TOOL.");
  await until(turns(3), "the third turn");
  assert.match(texts().at(-1)!, /^tools: \d+$/);
  assert.equal(store.tasks().some((t) => t.title === "From the terminal"), true);
  const rec = store.readRecord(jan.id, session);
  assert.ok(rec.some((e) => e.type === "tool_use" && e.name === "mcp__office__task_update"));
  assert.ok(rec.some((e) => e.type === "tool_result" && !e.isError));

  // The model changed inside the terminal (/model): the employee's setting follows and the terminal is not started again.
  assert.equal(store.employee(jan.id)!.model, "sonnet");
  ownerSay(store, jan.id, "Now on MODEL claude-sonnet-5-5 as before.");
  await until(turns(4), "the fourth turn");
  assert.equal(store.employee(jan.id)!.model, "sonnet", "the same family: nothing changes");
  ownerSay(store, jan.id, "Now on MODEL claude-opus-5-5 please.");
  await until(turns(5), "the fifth turn");
  assert.equal(store.employee(jan.id)!.model, "opus");
  // /model typed by the owner, with no turn after it: the setting follows from what the command printed.
  terminals.input(jan.id, "/model Haiku 5.5\r");
  await until(() => store.employee(jan.id)!.model === "haiku", "the model switch to be seen");
  assert.equal(store.state(jan.id).turns, 5, "no turn was needed");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(store.state(jan.id).sessionId, session, "the same session and terminal");
  assert.ok(terminals.has(jan.id));

  // Compact, asked for by the owner, is typed as the slash command.
  store.setState(jan.id, { compactDue: true });
  await until(() => Boolean(store.state(jan.id).lastCompactAt) && !store.state(jan.id).lock, "the compact");
  assert.equal(store.state(jan.id).contextTokens, 400);
  assert.ok(store.readRecord(jan.id, session).some((e) => e.type === "compacted" && e.postTokens === 400));

  // A tool server the owner adds reaches the terminal with its key filled in from the secrets store; the
  // terminal is started again for it, on the same session.
  saveSecret(store, "DOCS_KEY", "k-12345");
  saveToolServer(store, "docs", { kind: "command", command: "node docs-server.js", vars: { DOCS_KEY: "${DOCS_KEY}" } });
  saveToolServer(store, "needs-a-key", { kind: "url", url: "https://example.com/mcp", vars: { Authorization: "Bearer ${NOT_SAVED}" } });
  saveToolServer(store, "off-here", { kind: "command", command: "node x.js", on: false });
  ownerSay(store, jan.id, "Which SERVERS do you have?");
  await until(() => texts().at(-1)?.startsWith("servers:") === true, "the turn with the tool server");
  assert.equal(texts().at(-1), "servers: docs,office key=k-12345");
  assert.equal(store.state(jan.id).sessionId, session, "the same session after the restart");
  // A project's own settings file is never read, and nothing may switch the office's hooks off.
  ownerSay(store, jan.id, "Which setting SOURCES do you read?");
  // The turn's words reach the record before its end does: wait for the end, so the count below is the final one.
  await until(() => texts().at(-1)?.startsWith("sources:") === true && !store.state(jan.id).lock, "the turn about settings");
  assert.equal(texts().at(-1), "sources: user hooks-off: false");
  const turnsNow = store.state(jan.id).turns;

  // The owner looks at the terminal and types into it: it is on the record as theirs.
  const w = watch(terminals, jan.id);
  await until(() => w.snapshot !== null, "the view to open");
  assert.match(w.snapshot!, /Fake Claude Code/);
  terminals.input(jan.id, "hello from the keyboard\r");
  await until(() => texts().at(-1) === "echo: hello from the keyboard", "the typed prompt's answer");
  assert.match(w.seen, /echo: hello from the keyboard/);
  const wakes = store.readRecord(jan.id, session).filter((e) => e.type === "wake");
  assert.match((wakes.at(-1) as { text: string }).text, /Typed into the terminal by the owner[\s\S]*hello from the keyboard/);
  assert.equal(store.state(jan.id).turns, turnsNow, "what the owner types is not counted as a turn of the office");

  // The permission mode changed inside the terminal (Shift+Tab): the employee's level follows with the next
  // prompt, and the terminal is not started again. Plan mode is not a level: nothing changes for it.
  assert.equal(store.employee(jan.id)!.permissions, undefined);
  terminals.input(jan.id, "/mode plan\r");
  terminals.input(jan.id, "in plan mode\r");
  await until(() => texts().at(-1) === "echo: in plan mode", "the answer in plan mode");
  assert.equal(store.employee(jan.id)!.permissions, undefined);
  terminals.input(jan.id, "/mode auto\r");
  terminals.input(jan.id, "in auto mode\r");
  await until(() => store.employee(jan.id)!.permissions === "auto", "the mode switch to be seen");
  await until(() => texts().at(-1) === "echo: in auto mode", "the answer in auto mode");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(store.state(jan.id).sessionId, session, "the same session and terminal after the mode switch");
  assert.doesNotMatch(w.seen, /Fake Claude Code/, "the terminal was not started again");
  w.view.detach();

  // Set back to the SDK: the terminal is closed and the next turn goes to the SDK runtime, on the same session.
  store.updateEmployee(jan.id, { runtime: "sdk" });
  await until(() => !terminals.has(jan.id), "the terminal to close");
  ownerSay(store, jan.id, "Now through the SDK.");
  await until(() => sdk.calls.length === 1, "an SDK turn");
  assert.equal(sdk.calls[0]!.resume, session);
  await engine.stop();
});

test("/clear typed into the terminal: the new session is kept, and the terminal is not started again", async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-token";
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-term-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(new FakeRuntime(), terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  const turns = (n: number) => () => store.state(jan.id).turns >= n && !store.state(jan.id).lock;
  try {
  await until(() => terminals.has(jan.id), "the terminal to open");
  ownerSay(store, jan.id, "first");
  await until(turns(1), "the first turn");
  const before = store.state(jan.id).sessionId!;

  const w = watch(terminals, jan.id);
  terminals.input(jan.id, "/clear\r");
  await until(() => store.state(jan.id).sessionId !== before, "the new session to be seen");
  const cleared = store.state(jan.id).sessionId!;
  // The new session has no transcript yet. The office looks at its terminals every four seconds: wait past that.
  await sleep(5000);
  assert.equal(store.state(jan.id).sessionId, cleared, "the session begun by /clear is kept");
  assert.doesNotMatch(w.seen, /Fake Claude Code/, "the terminal was not started again");
  const log = fs.readFileSync(path.join(store.root, "log.jsonl"), "utf8");
  assert.doesNotMatch(log, /session-lost/);

  // The next wake goes into that session.
  ownerSay(store, jan.id, "second");
  await until(turns(2), "the turn after the clear");
  assert.equal(store.state(jan.id).sessionId, cleared);
  assert.deepEqual(store.state(jan.id).pastSessions, [before]);
  w.view.detach();
  } finally {
    // The terminal is closed before the engine stops, as in the test above.
    store.updateEmployee(jan.id, { runtime: "sdk" });
    await until(() => !terminals.has(jan.id), "the terminal to close").catch(() => {});
    await engine.stop();
  }
});

test("a view opened later is shown the screen as it is, and one view sets the terminal's size", async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-term-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(new FakeRuntime(), terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  try {
  await until(() => terminals.has(jan.id), "the terminal to open");
  const a = watch(terminals, jan.id);
  await until(() => a.snapshot !== null, "the first view to open");
  assert.equal(a.yours, true, "the first view sets the size");
  assert.deepEqual([a.cols, a.rows], [120, 36]);
  ownerSay(store, jan.id, "first");
  await until(() => store.state(jan.id).turns >= 1 && !store.state(jan.id).lock, "a first turn");

  // A line drawn over in place: a view opened afterwards gets the screen, not the old output replayed.
  terminals.input(jan.id, "/redraw\r");
  await until(() => a.seen.includes("done ⏺ ok"), "the redrawn line");
  const b = watch(terminals, jan.id);
  await until(() => b.snapshot !== null, "the second view to open");
  assert.match(b.snapshot!, /done ⏺ ok/);
  assert.doesNotMatch(b.snapshot!, /spinner/, "what was drawn over is not in the copy");
  assert.equal(b.yours, false);

  // The second view's own size is not taken while the first one sets it: it is told the size there is.
  b.view.resize(80, 24, false);
  assert.deepEqual(b.sizes, ["120x36"]);
  // The first view resizes: both are told, and Claude Code gets the new size.
  a.view.resize(100, 30, false);
  assert.deepEqual([a.sizes.at(-1), b.sizes.at(-1)], ["100x30 mine", "100x30"]);
  terminals.input(jan.id, "/size\r");
  await until(() => a.seen.includes("size 100x30"), "the size inside the terminal");
  // The owner types in the second view: it claims the size.
  b.view.resize(70, 20, true);
  assert.deepEqual([a.sizes.at(-1), b.sizes.at(-1)], ["70x20", "70x20 mine"]);
  // It closes: the first view sets the size again.
  b.view.detach();
  assert.equal(a.sizes.at(-1), "70x20 mine");
  a.view.detach();
  } finally {
    store.updateEmployee(jan.id, { runtime: "sdk" });
    await until(() => !terminals.has(jan.id), "the terminal to close").catch(() => {});
    await engine.stop();
  }
});
