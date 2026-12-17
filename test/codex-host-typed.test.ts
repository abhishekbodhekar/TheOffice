// A Codex employee that runs as a terminal: an office turn waits for a turn typed in the terminal app to end, but
// not for ever. A typed turn Codex has said nothing about for a while is let go, and the drop is logged. With the
// stand-in for Codex (test/fake-codex.mjs).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { CodexRuntime, codexHomeOf } from "../src/runtime/codex.ts";
import { checkSocket, linkOf } from "../src/runtime/codex-sock.ts";
import { CodexRpc, socketLine } from "../src/runtime/codex-rpc.ts";
import type { LooseEvent, SessionSpec, TurnRequest } from "../src/runtime/types.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
fs.chmodSync(FAKE, 0o755);
// Short: the stand-in's sockets live under it, and a socket's path may not pass 107 characters (scripts/test.mjs).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "y"));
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
  codex.typedQuietMs = 1_000;
  runtimes.push(codex);
  const loose: { id: string; e: LooseEvent }[] = [];
  codex.onLoose = (id, e) => loose.push({ id, e });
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
  return { home, codex, spec, turn, loose };
}

async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("timed out"); await wait(25); }
}

/** Codex's terminal app, as a second client of the host, on the thread. */
async function terminalApp(link: string, threadId: string): Promise<{ rpc: CodexRpc; close: () => void }> {
  const r = checkSocket(link);
  assert.ok("target" in r);
  const ws = new WebSocket(`ws+unix://${r.target}:/`);
  await new Promise((ok, no) => { ws.once("open", ok); ws.once("error", no); });
  const rpc = new CodexRpc(socketLine(ws));
  await rpc.request("initialize", { clientInfo: { name: "tui", version: "1" } }, 5_000);
  await rpc.request("thread/resume", { threadId }, 5_000);
  return { rpc, close: () => ws.close() };
}

test("a typed turn Codex says nothing more about is let go after the quiet limit, and the drop is logged", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-q");
  const t1 = await turn(s, "First.");
  assert.ok(t1.ok, t1.error ?? "");
  const app = await terminalApp(linkOf(home, "emp-q"), t1.sessionId!);
  await app.rpc.request("turn/start", { threadId: t1.sessionId, input: [{ type: "text", text: "Typed by the owner.\nWAIT: 20000" }] }, 5_000);
  await until(() => loose.some((l) => l.id === "emp-q" && l.e.type === "typed"));
  const started = Date.now();
  const t2 = await turn({ ...s, resume: t1.sessionId }, "From the office.", t1.sessionId);
  const took = Date.now() - started;
  assert.equal(t2.error, null);
  assert.ok(took >= 900 && took < 5_000, `the office turn waited ${took} ms: about the quiet limit, not the typed turn's 20 s`);
  const problem = loose.find((l) => l.id === "emp-q" && l.e.type === "problem");
  assert.ok(problem, "the drop is logged");
  assert.match((problem!.e as { text: string }).text, /stopped waiting for turn \S+, .*\(last event: item\/started\)/);
  assert.ok(loose.some((l) => l.id === "emp-q" && l.e.type === "idle" && l.e.contextTokens == null), "the typed turn's record is ended");
  app.close();
  await codex.close();
});

test("a typed turn still at work is waited for past the quiet limit", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-b");
  const t1 = await turn(s, "First.");
  assert.ok(t1.ok, t1.error ?? "");
  const app = await terminalApp(linkOf(home, "emp-b"), t1.sessionId!);
  await app.rpc.request("turn/start", { threadId: t1.sessionId, input: [{ type: "text", text: "Typed by the owner.\nBUSY: 2500" }] }, 5_000);
  await until(() => loose.some((l) => l.id === "emp-b" && l.e.type === "typed"));
  const started = Date.now();
  const t2 = await turn({ ...s, resume: t1.sessionId }, "From the office.", t1.sessionId);
  assert.equal(t2.error, null);
  assert.ok(Date.now() - started >= 2_000, `the office turn waited only ${Date.now() - started} ms`);
  assert.ok(!loose.some((l) => l.id === "emp-b" && l.e.type === "problem"), "nothing was dropped");
  app.close();
  await codex.close();
});
