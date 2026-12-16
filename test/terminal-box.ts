// An office with one Claude terminal employee on the stand-in (test/fake-claude.mjs), for the tests of what the
// office does with the terminal's input box (terminal-draft, terminal-cover). Not a test file itself.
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
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
export const until = async (ok: () => boolean, what: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
};

/** An office with one terminal employee that has had a first turn; `run` gets what the tests need. */
export async function withTerminal(run: (o: {
  terminals: TerminalRuntime; id: string; say: (text: string) => void; texts: () => string[]; turns: (n: number) => () => boolean; screen: () => Promise<string>; log: () => string;
  escs: () => string[];
}) => Promise<void>): Promise<void> {
  process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-token";
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-draft-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager", runtime: "terminal" });
  const escLog = path.join(store.root, "escs.txt");
  const terminals = new TerminalRuntime({ bin: process.execPath, binArgs: [fake, "--esc-log", escLog] });
  const escs = () => (fs.existsSync(escLog) ? fs.readFileSync(escLog, "utf8").trim().split("\n") : []);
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
    await run({ terminals, id: jan.id, say: (text) => ownerSay(store, jan.id, text), texts, turns, screen, escs, log: () => fs.readFileSync(path.join(store.root, "log.jsonl"), "utf8") });
  } finally {
    store.updateEmployee(jan.id, { runtime: "sdk" });
    await until(() => !terminals.has(jan.id), "the terminal to close").catch(() => {});
    await engine.stop();
  }
}

