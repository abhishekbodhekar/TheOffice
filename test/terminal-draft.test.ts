// What the owner left typed in a terminal's input box does not go out with the office's message: it is put aside
// with Ctrl+S and comes back once the message is taken. Against the Claude Code stand-in (test/fake-claude.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { draftOf } from "../src/runtime/terminal.ts";
import { sleep, until, withTerminal } from "./terminal-box.ts";

test("the box's text is read from the screen, and the grey hint in an empty box is not text", () => {
  const rule = "─".repeat(60);
  assert.equal(draftOf(["❯ an old prompt", "reply", rule, "❯ half typed", rule, "  ⏵⏵ auto mode on"]), "half typed");
  assert.equal(draftOf(["reply", rule, "❯ first line", "  second line", rule]), "first line\n  second line");
  assert.equal(draftOf(["reply", rule, "❯   \"             …\"", rule]), "\"             …\"".trim(), "only dim cells are blanked");
  assert.equal(draftOf(["reply", rule, "❯", rule]), "");
  assert.equal(draftOf(["❯ a prompt in the history", "no box on screen"]), "");
});

test("text the owner left in the box is put aside, the office's message goes alone, and the text comes back", async () => {
  await withTerminal(async ({ terminals, id, say, texts, turns, screen, escs }) => {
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
    assert.match(await screen(), /❯ half typed(\s|\x1b\[[\d;?]*[A-Za-z])*$/, "the owner's text is back in the box (cursor moves may follow)");
    assert.deepEqual(escs(), [], "a box on the screen gets no Esc");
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
