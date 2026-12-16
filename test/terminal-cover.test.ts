// A picker or panel left open over a terminal's input box (/model, /usage, a menu) is closed with Esc before the
// office types, unless the owner is using it. Against the Claude Code stand-in (test/fake-claude.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { boxAt, isTerminalReply } from "../src/runtime/terminal.ts";
import { sleep, until, withTerminal } from "./terminal-box.ts";

test("a picker covering the box is seen, and what the browser's terminal answers by itself is not the owner's typing", () => {
  const rule = "─".repeat(60);
  assert.equal(boxAt(["reply", rule, "❯ ", rule]), 2);
  assert.equal(boxAt(["❯ /model", rule, "  Select model", "  ❯ 2. Opus", "  Esc to cancel"]), -1, "a picker's own ❯ is not the box");
  for (const k of ["\x1b[I", "\x1b[O", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[12;40R", "\x1b]11;rgb:0000/0000/0000\x07"]) assert.ok(isTerminalReply(k), JSON.stringify(k));
  for (const k of ["\x1b", "\x1b[A", "\x1b[B", "\x1bOA", "a", "\r", "\x1b[5~"]) assert.ok(!isTerminalReply(k), JSON.stringify(k));
});

test("a picker left open over the box is closed with Esc, and the office's message gets in", async () => {
  await withTerminal(async ({ terminals, id, say, texts, turns, screen, escs }) => {
    terminals.draftQuietMs = 300;
    terminals.coverSettleMs = 300;
    terminals.input(id, "/panel\r");
    await sleep(500);
    assert.match(await screen(), /Esc to cancel/);
    say("second");
    await until(turns(2), "the second turn");
    assert.match(texts().at(-1)!, /^echo: /);
    assert.doesNotMatch(texts().at(-1)!, /panel/);
    assert.deepEqual(escs(), ["esc /panel"], "one Esc, pressed on the picker");
  });
});

test("while the owner moves in a picker, the office waits and presses no Esc", async () => {
  await withTerminal(async ({ terminals, id, say, turns, escs }) => {
    terminals.draftQuietMs = 2_000;
    terminals.coverSettleMs = 300;
    terminals.input(id, "/panel\r");
    const started = Date.now();
    say("second");
    await sleep(1_000);
    terminals.input(id, "\x1b[B"); // the owner moves down the list
    await sleep(1_500);
    assert.deepEqual(escs(), [], "no Esc while the owner uses the picker");
    assert.ok(!turns(2)());
    await until(turns(2), "the second turn");
    assert.ok(Date.now() - started >= 2_800, `the office waited only ${Date.now() - started} ms after the owner's last key`);
    assert.deepEqual(escs(), ["esc /panel"]);
  });
});

test("a picker that will not close: three Esc, a line in the log, and the message is typed anyway", async () => {
  await withTerminal(async ({ terminals, id, say, log, escs }) => {
    terminals.draftQuietMs = 300;
    terminals.coverSettleMs = 300;
    terminals.input(id, "/stuckpanel\r");
    await sleep(500);
    say("second");
    await until(() => /no input box on the terminal's screen after 3 Esc/.test(log()), "the line in the log");
    assert.deepEqual(escs(), ["esc /stuckpanel", "esc /stuckpanel", "esc /stuckpanel"]);
    terminals.input(id, "\x03"); // end it here rather than wait for the turn to give up on the message
  });
});
