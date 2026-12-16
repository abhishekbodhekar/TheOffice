// What the owner left typed in a terminal's input box does not go out with the office's message: it is put aside
// with Ctrl+S and comes back once the message is taken. Against the Claude Code stand-in (test/fake-claude.mjs).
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
import { draftOf, TerminalRuntime } from "../src/runtime/terminal.ts";
import { ownerSay } from "../src/engine/mail.ts";
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const until = async (ok: () => boolean, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
};

/** An office with one terminal employee that has had a first turn; `run` gets what the tests need. */
async function withTerminal(run: (o: {
  terminals: TerminalRuntime; id: string; say: (text: string) => void; texts: () => string[]; turns: (n: number) => () => boolean; screen: () => Promise<string>; log: () => string;
}) => Promise<void>): Promise<void> {
  process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-token";
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-draft-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(new FakeRuntime(), terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  const texts = () => store.readRecord(jan.id, store.state(jan.id).sessionId).filter((e) => e.type === "text").map((e) => (e as { text: string }).text);
  const turns = (n: number) => () => store.state(jan.id).turns >= n && !store.state(jan.id).lock;
  // The screen as a view opened now is shown it.
  const screen = () => new Promise<string>((resolve) => {
    const v = terminals.attach(jan.id, { open: (s) => { resolve(s); queueMicrotask(() => v?.detach()); }, data: () => {}, size: () => {} });
  });
  try {
    await until(() => terminals.has(jan.id), "the terminal to open");
    ownerSay(store, jan.id, "first");
    await until(turns(1), "the first turn");
    await run({ terminals, id: jan.id, say: (text) => ownerSay(store, jan.id, text), texts, turns, screen, log: () => fs.readFileSync(path.join(store.root, "log.jsonl"), "utf8") });
  } finally {
    store.updateEmployee(jan.id, { runtime: "sdk" });
    await until(() => !terminals.has(jan.id), "the terminal to close").catch(() => {});
    await engine.stop();
  }
}

test("the box's text is read from the screen, and the grey hint in an empty box is not text", () => {
  const rule = "─".repeat(60);
  assert.equal(draftOf(["❯ an old prompt", "reply", rule, "❯ half typed", rule, "  ⏵⏵ auto mode on"]), "half typed");
  assert.equal(draftOf(["reply", rule, "❯ first line", "  second line", rule]), "first line\n  second line");
  assert.equal(draftOf(["reply", rule, "❯   \"             …\"", rule]), "\"             …\"".trim(), "only dim cells are blanked");
  assert.equal(draftOf(["reply", rule, "❯", rule]), "");
  assert.equal(draftOf(["❯ a prompt in the history", "no box on screen"]), "");
});

test("text the owner left in the box is put aside, the office's message goes alone, and the text comes back", async () => {
  await withTerminal(async ({ terminals, id, say, texts, turns, screen }) => {
    terminals.draftQuietMs = 300;
    terminals.input(id, "half typed");
    await sleep(500);
    assert.match(await screen(), /❯ half typed/);
    say("second");
    await until(turns(2), "the second turn");
    const last = texts().at(-1)!;
    assert.match(last, /^echo: /);
    assert.doesNotMatch(last, /half typed/, "the owner's text did not go with the office's message");
    await until(() => texts().length >= 2, "the reply");
    assert.match(await screen(), /❯ half typed\s*$/, "the owner's text is back in the box");
  });
});

test("while the owner is still typing, the office waits and leaves the box alone", async () => {
  await withTerminal(async ({ terminals, id, say, texts, turns }) => {
    terminals.draftQuietMs = 2_000;
    terminals.input(id, "still typing");
    const started = Date.now();
    say("second");
    await sleep(1_000);
    assert.ok(!turns(2)(), "not typed while the owner types");
    await until(turns(2), "the second turn");
    assert.ok(Date.now() - started >= 1_800, `the office waited only ${Date.now() - started} ms`);
    assert.doesNotMatch(texts().at(-1)!, /still typing/);
  });
});

test("an empty box gets no Ctrl+S: an older stash is not brought back into the office's message", async () => {
  await withTerminal(async ({ terminals, id, say, texts, turns }) => {
    terminals.draftQuietMs = 300;
    terminals.input(id, "zq-stashed\x13"); // the owner stashed it themselves; the box is empty again
    await sleep(500);
    say("second");
    await until(turns(2), "the second turn");
    assert.doesNotMatch(texts().at(-1)!, /zq-stashed/);
  });
});

test("text that will not go aside is never sent: the office's turn fails instead of typing on top of it", async () => {
  await withTerminal(async ({ terminals, id, say, texts, log }) => {
    terminals.draftQuietMs = 300;
    terminals.input(id, "NOSTASH half typed");
    await sleep(500);
    say("second");
    await until(() => /could not be put aside/.test(log()), "the failed turn in the log");
    assert.ok(!texts().some((t) => /NOSTASH/.test(t)), "the owner's text was not sent");
  });
});
