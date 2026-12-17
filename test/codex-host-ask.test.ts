// A Codex employee that runs as a terminal: its questions to the owner close when Codex no longer waits for them,
// so a question left open does not hold the employee's mail. With the stand-in for Codex (test/fake-codex.mjs).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexRuntime, codexHomeOf } from "../src/runtime/codex.ts";
import type { SessionSpec, TurnRequest } from "../src/runtime/types.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
fs.chmodSync(FAKE, 0o755);
// Short: the stand-in's sockets live under it, and a socket's path may not pass 107 characters (scripts/test.mjs).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "a"));
process.env.TMPDIR = TMP;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runtimes: CodexRuntime[] = [];
after(async () => { await Promise.allSettled(runtimes.map((r) => r.close())); fs.rmSync(TMP, { recursive: true, force: true }); });

function office() {
  const root = fs.mkdtempSync(path.join(TMP, "office-"));
  const configDir = path.join(root, "claude-home");
  fs.mkdirSync(configDir, { recursive: true });
  const home = codexHomeOf(configDir);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "auth.json"), "{}");
  const codex = new CodexRuntime(() => FAKE, () => null);
  runtimes.push(codex);
  const spec = (id: string): SessionSpec => {
    const cwd = path.join(root, "work", id);
    fs.mkdirSync(cwd, { recursive: true });
    return {
      employeeId: id, runtime: "terminal", engine: "codex", cwd, configDir, resume: null, model: "", allowedTools: [], standing: `You are ${id}.`,
      tools: [], servers: {}, skillsOff: [], extraDirs: [], permissions: "all",
      askPermission: async () => ({ allow: true }),
    };
  };
  const turn = (s: SessionSpec, prompt: string, resume: string | null = null) =>
    codex.runTurn({ ...s, resume, prompt, signal: new AbortController().signal } as TurnRequest, () => {});
  return { codex, spec, turn };
}

async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("timed out"); await wait(25); }
}

/** A spec whose questions to the owner are never answered: each is noted, with when it stopped being waited for. */
function unanswered(s: SessionSpec) {
  const asks: { command: string; closed: number | null }[] = [];
  const spec: SessionSpec = {
    ...s, permissions: "ask",
    askPermission: (_tool, input, signal) => new Promise((resolve) => {
      const a = { command: String(input.command ?? ""), closed: null as number | null };
      asks.push(a);
      const close = () => { a.closed = Date.now(); resolve({ allow: false, message: "closed" }); };
      if (signal.aborted) close(); else signal.addEventListener("abort", close, { once: true });
    }),
  };
  return { spec, asks };
}

test("a question whose hook Codex ended closes at once, while the turn still runs (seen live 16 Dec: it held the mail 10 minutes)", async () => {
  const { codex, spec, turn } = office();
  const t1 = await turn(spec("emp-gone"), "First.");
  assert.ok(t1.ok, t1.error ?? "");
  const { spec: s, asks } = unanswered(spec("emp-gone"));
  const t2 = turn(s, "RUN-GONE: printf x >> /elsewhere\nWAIT: 3000", t1.sessionId);
  await until(() => asks.length === 1 && asks[0]!.closed !== null, 2_500);
  const out = await t2;
  assert.ok(out.ok, out.error ?? "");
  assert.ok(asks[0]!.closed! < Date.now() - 1_000, "closed before the turn ended, by the hook going");
  await codex.close();
});

test("a question still open when the office turn on the app-server ends is closed with the turn", async () => {
  const { codex, spec, turn } = office();
  const t1 = await turn(spec("emp-left"), "First.");
  assert.ok(t1.ok, t1.error ?? "");
  const { spec: s, asks } = unanswered(spec("emp-left"));
  const out = await turn(s, "RUN-LEFT: printf x >> /elsewhere", t1.sessionId);
  assert.ok(out.ok, out.error ?? "");
  await until(() => asks.length === 1 && asks[0]!.closed !== null, 2_000);
  await codex.close();
});
