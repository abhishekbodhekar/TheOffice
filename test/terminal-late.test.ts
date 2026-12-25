// A Claude terminal turn ends only once the transcript holds its last reply (test/fake-claude.mjs LATE writes it after
// the Stop hook, as the real one does). Its own file: terminal.test.ts is near the suite's 30 s limit per file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { readLines } from "../src/store/files.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { TerminalRuntime } from "../src/runtime/terminal.ts";
import { ownerSay } from "../src/engine/mail.ts";
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const until = async (ok: () => boolean, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
};

test("a reply Claude Code writes after its Stop hook is still read into the turn: its words and its tokens", async () => {
  // The real one writes the turn's last reply to its transcript about 0.2 s after the Stop hook (2.1.326 and 2.1.358).
  // Ended at the hook, the turn would miss that line: its words recorded after the turn, its tokens never counted.
  process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-token";
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-term-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(new FakeRuntime(), terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  try {
    await until(() => terminals.has(jan.id), "the terminal to open");
    const done = (n: number) => () => store.state(jan.id).turns >= n && !store.state(jan.id).lock;
    const order = () => store.readRecord(jan.id, store.state(jan.id).sessionId)
      .filter((e) => e.type === "text" || e.type === "turn_ended")
      .map((e) => e.type);
    ownerSay(store, jan.id, "Answer LATE, please.");
    await until(done(1), "the late turn");
    assert.deepEqual(order(), ["text", "turn_ended"], "the reply is recorded inside its turn");
    // ...and the turn ends as soon as the reply is in, not at the 2 s limit.
    const rec = store.readRecord(jan.id, store.state(jan.id).sessionId) as { type: string; t: string }[];
    const gap = Date.parse(rec.find((e) => e.type === "turn_ended")!.t) - Date.parse(rec.find((e) => e.type === "text")!.t);
    assert.ok(gap < 1000, `the turn ended ${gap} ms after its reply was read`);
    const late = readLines<Record<string, any>>(store.p("usage.jsonl")).at(-1)!;
    assert.deepEqual([late.input, late.output, late.cacheRead], [5, 7, 100], "the reply's tokens are the turn's");
    // A reply written before the hook, as before: the turn ends at the hook, with the same words and tokens.
    ownerSay(store, jan.id, "Answer on time.");
    await until(done(2), "the turn on time");
    assert.deepEqual(order(), ["text", "turn_ended", "text", "turn_ended"]);
    assert.equal(readLines<Record<string, any>>(store.p("usage.jsonl")).at(-1)!.output, 7);
  } finally {
    await engine.stop();
  }
});
