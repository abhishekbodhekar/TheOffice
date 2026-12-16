// A terminal's permission question answered in the terminal itself, against the Claude Code stand-in.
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
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const until = async (ok: () => boolean, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
};

test("a question answered in the terminal closes the office's copy too, so the employee's mail is not held", async () => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-token";
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-asks-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(new FakeRuntime(), terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  const turns = (n: number) => () => store.state(jan.id).turns >= n && !store.state(jan.id).lock;
  try {
    await until(() => terminals.has(jan.id), "the terminal to open");
    // KEYED: Claude Code stops the hook once the owner answers in the terminal. KEYED-KEPT: the hook runs on
    // until the turn ends. Either way the office's question closes, and the hold on the mail lifts.
    for (const [n, say] of [[1, "KEYED please."], [2, "KEYED-KEPT please."]] as const) {
      ownerSay(store, jan.id, say);
      await until(() => store.permissionRequests().filter((p) => p.status === "open").length === 1, `the question (${say})`);
      assert.equal(store.state(jan.id).waitingOn?.startsWith("perm-"), true);
      terminals.input(jan.id, "\x07"); // the owner answers in the terminal
      await until(turns(n), `the turn (${say})`);
      await until(() => !store.state(jan.id).waitingOn, `the hold to lift (${say})`, 3000);
      const q = store.permissionRequests().at(-1)!;
      assert.equal(q.status, "expired");
      assert.equal(q.answer, "answered in the terminal");
    }
    assert.equal(store.permissionRequests().some((p) => p.status === "open"), false);
    ownerSay(store, jan.id, "Mail after the answer.");
    await until(turns(3), "the next mail's turn, at once", 5000);
  } finally {
    await engine.stop();
  }
});

test("a yes given in the terminal closes the office's question as soon as the call runs, not when the turn ends", async () => {
  // The first test in this file has set the stand-in's plan login.
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-asks-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake] });
  const engine = new Engine(store, new RouterRuntime(new FakeRuntime(), terminals), { procs: noProcs, pollMs: 20 });
  engine.start();
  const open = () => store.permissionRequests().filter((p) => p.status === "open");
  const flags = () => fs.readdirSync(store.claudeHome()).filter((f) => f.startsWith(".office-asking-"));
  try {
    await until(() => terminals.has(jan.id), "the terminal to open");
    ownerSay(store, jan.id, "KEYED-RAN please.");
    await until(() => open().length === 1, "the question");
    assert.equal(flags().length, 1, "the after-call hooks are let through while a question is open");
    terminals.input(jan.id, "\x07"); // yes in the terminal; another call ends first
    await sleep(800);
    assert.equal(open().length, 1, "another call ending does not close the question");
    terminals.input(jan.id, "\x07"); // the asked call ends
    await until(() => open().length === 0, "the question to close", 3000);
    assert.equal(store.state(jan.id).turns, 0, "closed while the turn still runs");
    assert.equal(store.state(jan.id).waitingOn, null);
    const q = store.permissionRequests().at(-1)!;
    assert.equal(q.status, "expired");
    assert.equal(q.answer, "answered in the terminal");
    assert.equal(flags().length, 0, "no question open: the after-call hooks stop at the shell");
    terminals.input(jan.id, "\x07"); // the turn goes on to its end
    await until(() => store.state(jan.id).turns >= 1 && !store.state(jan.id).lock, "the turn");
  } finally {
    await engine.stop();
  }
});
