// A Codex employee that runs as a terminal: its own long-lived app-server (a host), started and stopped by the
// office, and the only Codex process that ever writes its thread. With the stand-in for Codex (test/fake-codex.mjs).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexRuntime, codexHomeOf } from "../src/runtime/codex.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { joinViews } from "../src/runtime/pty-view.ts";
import { checkSocket, linkOf, makeRunDir, pidFileOf } from "../src/runtime/codex-sock.ts";
import { pidStarted } from "../src/engine/proc.ts";
import WebSocket from "ws";
import { CodexRpc, socketLine } from "../src/runtime/codex-rpc.ts";
import type { LooseEvent, RuntimeEvent, SessionSpec, TurnRequest } from "../src/runtime/types.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
fs.chmodSync(FAKE, 0o755);
// The fake makes its socket folder in the temp folder, as Codex does in /tmp: here one of the test's own.
// Short: the stand-in's sockets live under it, and a socket's path may not pass 107 characters (scripts/test.mjs).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h"));
process.env.TMPDIR = TMP;
const uid = process.getuid!();
const DAEMON = path.join(TMP, `codex-daemon-${uid}`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Every runtime made here is closed at the end, even after a failed test: no app-server is left running. */
const runtimes: CodexRuntime[] = [];
after(() => Promise.allSettled(runtimes.map((r) => r.close())));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function office() {
  const root = fs.mkdtempSync(path.join(TMP, "office-"));
  const configDir = path.join(root, "claude-home");
  fs.mkdirSync(configDir, { recursive: true });
  const home = codexHomeOf(configDir);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "auth.json"), "{}");
  const loose: { id: string; e: LooseEvent }[] = [];
  const codex = new CodexRuntime(() => FAKE, () => null);
  runtimes.push(codex);
  codex.onLoose = (id, e) => loose.push({ id, e });
  const spec = (id: string, runtime: "terminal" | "sdk" = "terminal"): SessionSpec => {
    const cwd = path.join(root, "work", id);
    fs.mkdirSync(cwd, { recursive: true });
    return {
      employeeId: id, runtime, engine: "codex", cwd, configDir, resume: null, model: "", allowedTools: [], standing: `You are ${id}.`,
      tools: [], servers: {}, skillsOff: [], extraDirs: [], permissions: "all",
      askPermission: async () => ({ allow: true }),
    };
  };
  const turn = (s: SessionSpec, prompt: string, resume: string | null = null, signal = new AbortController().signal, emit: (e: RuntimeEvent) => void = () => {}) =>
    codex.runTurn({ ...s, resume, prompt, signal } as TurnRequest, emit);
  const spawns = () => fs.readFileSync(path.join(home, "fake-spawns.log"), "utf8").trim().split("\n").map((l) => { const [pid, mode, cwd] = l.split(" "); return { pid: Number(pid), mode, cwd }; });
  return { root, home, codex, spec, turn, spawns, loose };
}

async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("timed out"); await wait(25); }
}

test("as a terminal, the employee's turns all go to its one app-server; nothing else is started for it (the two-runtimes rule)", async () => {
  const { home, codex, spec, turn, spawns } = office();
  const s = spec("emp-a");
  codex.keep([s]);
  await until(() => Boolean(codex.hostPids()["emp-a"]));
  const pid = codex.hostPids()["emp-a"]!;
  const link = linkOf(home, "emp-a");
  const r = checkSocket(link);
  assert.ok("target" in r && path.dirname(r.target) === DAEMON, JSON.stringify(r));

  const t1 = await turn(s, "One.\nRUN: ls");
  assert.equal(t1.error, null);
  assert.ok(t1.ok);
  // The thread is resumed on the same app-server: a second process would be refused as a second writer.
  const t2 = await turn(s, "Two.\nRUN: pwd", t1.sessionId);
  assert.equal(t2.error, null);
  assert.equal(t2.sessionId, t1.sessionId);
  assert.match(t2.result, /ran pwd/);

  assert.equal(codex.hostPids()["emp-a"], pid, "the same app-server, still running");
  const forIt = spawns().filter((x) => x.cwd === s.cwd);
  assert.deepEqual(forIt.map((x) => x.mode), ["listen"], "one app-server for the employee, and no app-server of a turn's own");
  await codex.close();
});

test("switched back to the background: the app-server is stopped and gone before the turn's own Codex starts", async () => {
  const { home, codex, spec, turn, spawns } = office();
  const s = spec("emp-b");
  const t1 = await turn(s, "As a terminal."); // a turn starts the host when keep has not yet
  assert.ok(t1.ok, t1.error ?? "");
  const pid = codex.hostPids()["emp-b"]!;
  assert.ok(alive(pid));

  const t2 = await turn({ ...s, runtime: "sdk" }, "In the background.\nRUN: ls", t1.sessionId);
  assert.equal(t2.error, null, "the thread was free: the app-server had exited");
  assert.equal(t2.sessionId, t1.sessionId);
  assert.ok(!alive(pid));
  assert.deepEqual(codex.hostPids(), {});
  assert.ok(!fs.existsSync(linkOf(home, "emp-b")) && !fs.existsSync(pidFileOf(home, "emp-b")));
  assert.deepEqual(spawns().filter((x) => x.cwd === s.cwd).map((x) => x.mode), ["listen", "stdio"]);
  await codex.close();
});

test("archived, deleted or switched (keep without it), and at office stop: the app-server is stopped, waited for, and leaves nothing", async () => {
  const { home, codex, spec } = office();
  const a = spec("emp-c");
  const b = spec("emp-d");
  codex.keep([a, b]);
  await until(() => Object.keys(codex.hostPids()).length === 2);
  const pids = codex.hostPids();
  const targets = ["emp-c", "emp-d"].map((id) => fs.readlinkSync(linkOf(home, id)));

  codex.keep([b]); // emp-c archived, deleted, or back to the background
  await until(() => !alive(pids["emp-c"]!));
  await until(() => !fs.existsSync(linkOf(home, "emp-c")));
  assert.ok(!fs.existsSync(targets[0]!) && !fs.existsSync(`${targets[0]}.lock`) && !fs.existsSync(pidFileOf(home, "emp-c")));
  assert.ok(alive(pids["emp-d"]!));

  await codex.close(); // the office stops: close waits for each process
  assert.ok(!alive(pids["emp-d"]!));
  assert.ok(!fs.existsSync(linkOf(home, "emp-d")) && !fs.existsSync(targets[1]!) && !fs.existsSync(pidFileOf(home, "emp-d")));
  codex.keep([a]);
  await wait(300);
  assert.deepEqual(codex.hostPids(), {}, "nothing starts once the office is stopping");
});

test("after a crash no socket or process is left or trusted; the next start is a fresh one", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-e");
  codex.keep([s]);
  await until(() => Boolean(codex.hostPids()["emp-e"]));
  const pid = codex.hostPids()["emp-e"]!;
  const target = fs.readlinkSync(linkOf(home, "emp-e"));
  process.kill(pid, "SIGKILL");
  await until(() => !codex.hostPids()["emp-e"]);
  await until(() => !fs.existsSync(linkOf(home, "emp-e")));
  assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.lock`), "the socket and lock the crash left are removed");
  assert.ok(loose.some((l) => l.id === "emp-e" && l.e.type === "problem" && /stopped by itself/.test((l.e as { text: string }).text)));

  codex.keep([s]);
  await until(() => Boolean(codex.hostPids()["emp-e"]));
  assert.notEqual(codex.hostPids()["emp-e"], pid);
  const t = await turn(s, "After the crash.");
  assert.ok(t.ok, t.error ?? "");
  await codex.close();
});

test("an app-server an earlier run of the office left running is ended, not trusted", async () => {
  const { home, codex, spec } = office();
  const s = spec("emp-f");
  makeRunDir(home);
  const link = linkOf(home, "emp-f");
  const old = spawn(FAKE, ["app-server", "--listen", `unix://${link}`], { env: { ...process.env, CODEX_HOME: home }, stdio: "ignore", detached: true });
  await until(() => fs.existsSync(link));
  fs.writeFileSync(pidFileOf(home, "emp-f"), JSON.stringify({ pid: old.pid, started: pidStarted(old.pid!) }));

  codex.keep([s]);
  await until(() => Boolean(codex.hostPids()["emp-f"]));
  await until(() => !alive(old.pid!));
  assert.notEqual(codex.hostPids()["emp-f"], old.pid);
  assert.ok("target" in checkSocket(link));
  await codex.close();
});

test("an app-server whose socket folder is open to others is refused and stopped", async () => {
  const { codex, spec, turn } = office();
  fs.mkdirSync(DAEMON, { recursive: true });
  fs.chmodSync(DAEMON, 0o755);
  try {
    const t = await turn(spec("emp-g"), "Hello.");
    assert.ok(!t.ok);
    assert.match(t.error ?? "", /cannot be trusted: .*open to others \(mode 755\)/);
    assert.deepEqual(codex.hostPids(), {});
  } finally {
    fs.chmodSync(DAEMON, 0o700);
    await codex.close();
  }
});

test("the router gives Codex employees' terminals to the Codex runtime, and Claude ones to the terminal runtime", () => {
  const got: Record<string, string[]> = {};
  const rec = (name: string) => Object.assign(new FakeRuntime(), { keep: (specs: SessionSpec[]) => { got[name] = specs.map((x) => x.employeeId); } });
  const router = new RouterRuntime(rec("sdk"), rec("terminal"), rec("codex"));
  const base = { cwd: "/w", configDir: "/c", resume: null, model: "", allowedTools: [], standing: "", tools: [], servers: {}, skillsOff: [], extraDirs: [], permissions: "all" as const, askPermission: async () => ({ allow: true as const }) };
  router.keep([
    { ...base, employeeId: "claude-1", runtime: "terminal" },
    { ...base, employeeId: "codex-1", runtime: "terminal", engine: "codex" },
  ]);
  assert.deepEqual(got, { terminal: ["claude-1"], codex: ["codex-1"] });
});

/** A client of the host, as Codex's terminal app is: it opens the thread and types a turn. */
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

test("a turn typed in the terminal app is recorded as the owner's, not inside an office turn; the office turn waits for it to end", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-h");
  const t1 = await turn(s, "First.");
  assert.ok(t1.ok, t1.error ?? "");
  const app = await terminalApp(linkOf(home, "emp-h"), t1.sessionId!);
  const order: string[] = [];
  codex.onLoose = (id, e) => { loose.push({ id, e }); order.push(`loose ${e.type}`); };
  await app.rpc.request("turn/start", { threadId: t1.sessionId, input: [{ type: "text", text: "Typed by the owner.\nWAIT: 600\nRUN: echo typed" }] }, 5_000);
  await until(() => loose.some((l) => l.e.type === "typed"));
  const events: RuntimeEvent[] = [];
  const t2 = await turn({ ...s, resume: t1.sessionId }, "From the office.\nRUN: pwd", t1.sessionId, undefined, (e) => { events.push(e); if (e.type === "tool_use") order.push("office tool_use"); });
  assert.equal(t2.error, null);
  assert.equal(t2.sessionId, t1.sessionId);
  assert.match(t2.result, /ran pwd/);
  assert.doesNotMatch(t2.result, /echo typed/);
  assert.ok(!events.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("echo typed")), "the typed turn's tool call is not in the office's turn");
  const mine = loose.filter((l) => l.id === "emp-h").map((l) => l.e);
  assert.ok(mine.some((e) => e.type === "typed" && /Typed by the owner/.test(e.text)));
  assert.ok(mine.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("echo typed")));
  assert.ok(!mine.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("pwd")), "the office's turn is not in the loose record");
  assert.ok(order.indexOf("loose idle") >= 0 && order.indexOf("loose idle") < order.indexOf("office tool_use"), `the office turn waited: ${order.join(", ")}`);
  app.close();
  await codex.close();
});

test("an event that names a typed turn after it ended does not hold the office's next turn (seen live 16 Dec: a 15-minute stall)", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-late");
  const t1 = await turn(s, "First.");
  assert.ok(t1.ok, t1.error ?? "");
  const app = await terminalApp(linkOf(home, "emp-late"), t1.sessionId!);
  await app.rpc.request("turn/start", { threadId: t1.sessionId, input: [{ type: "text", text: "Typed by the owner.\nLATE" }] }, 5_000);
  await until(() => loose.some((l) => l.id === "emp-late" && l.e.type === "idle"));
  await new Promise((r) => setTimeout(r, 200)); // the late event comes after the turn ended
  const started = Date.now();
  const t2 = await turn({ ...s, resume: t1.sessionId }, "From the office.", t1.sessionId);
  assert.equal(t2.error, null);
  assert.ok(Date.now() - started < 3000, `the office turn waited ${Date.now() - started} ms`);
  assert.equal(loose.filter((l) => l.id === "emp-late" && l.e.type === "typed").length, 1, "the late event is no second typed turn");
  app.close();
  await codex.close();
});

test("a cut office turn on the app-server is asked to stop; when it stops, the app-server stays and the next turn runs", async () => {
  const { codex, spec, turn } = office();
  const s = spec("emp-i");
  const t1 = await turn(s, "First.");
  const pid = codex.hostPids()["emp-i"]!;
  const cut = new AbortController();
  setTimeout(() => cut.abort(), 300);
  const t2 = await turn(s, "Long.\nWAIT: 20000\nRUN: late", t1.sessionId, cut.signal);
  assert.ok(!t2.ok);
  assert.match(t2.error ?? "", /cut/);
  const t3 = await turn(s, "After.\nRUN: ls", t1.sessionId);
  assert.equal(t3.error, null);
  assert.equal(codex.hostPids()["emp-i"], pid, "the same app-server");
  await codex.close();
});

test("a cut office turn that does not stop when asked: the app-server is stopped, which ends it", async () => {
  const { codex, spec, turn, loose } = office();
  const s = spec("emp-j");
  const t1 = await turn(s, "First.");
  const pid = codex.hostPids()["emp-j"]!;
  const cut = new AbortController();
  setTimeout(() => cut.abort(), 300);
  const t2 = await turn(s, "Stubborn.\nSTUBBORN\nWAIT: 30000", t1.sessionId, cut.signal);
  assert.match(t2.error ?? "", /cut/);
  await until(() => !alive(pid), 12_000);
  assert.ok(loose.some((l) => l.id === "emp-j" && l.e.type === "problem" && /did not stop/.test((l.e as { text: string }).text)));
  const t3 = await turn(s, "Again.", t1.sessionId);
  assert.ok(t3.ok, t3.error ?? "");
  assert.notEqual(codex.hostPids()["emp-j"], pid);
  await codex.close();
});

test("an app-server started with other settings (standing text) is started again once it is idle", async () => {
  const { codex, spec } = office();
  const s = spec("emp-k");
  codex.keep([s]);
  await until(() => Boolean(codex.hostPids()["emp-k"]));
  const pid = codex.hostPids()["emp-k"]!;
  codex.keep([{ ...s, standing: "You are emp-k, with new rules." }]);
  await until(() => Boolean(codex.hostPids()["emp-k"]) && codex.hostPids()["emp-k"] !== pid);
  assert.ok(!alive(pid));
  await codex.close();
});

/** What a browser view of an employee's Codex terminal is shown. */
function watchView(codex: CodexRuntime, id: string): { text: () => string; detach: () => void } | null {
  let text = "";
  const v = codex.attach(id, { open: (snap) => { text += snap; }, data: (d) => { text += d; }, size: () => {} });
  return v ? { text: () => text, detach: v.detach } : null;
}

test("the Terminal tab shows Codex's terminal app viewing the employee's app-server on its thread; a line typed there is a turn recorded as the owner's", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-l");
  const t1 = await turn(s, "First.");
  assert.ok(t1.ok, t1.error ?? "");
  codex.keep([{ ...s, resume: t1.sessionId }]);
  await until(() => codex.has("emp-l"));
  assert.equal(codex.holds("emp-l"), t1.sessionId);
  const view = watchView(codex, "emp-l")!;
  await until(() => view.text().includes(`viewing ${t1.sessionId}`));

  const [line] = fs.readFileSync(path.join(home, "fake-views.log"), "utf8").trim().split("\n");
  const args = JSON.parse(line!.slice(line!.indexOf(" ") + 1)) as string[];
  const r = checkSocket(linkOf(home, "emp-l"));
  assert.ok("target" in r);
  assert.deepEqual(args.slice(0, 2), ["--remote", `unix://${r.target}`], "it views the checked socket");
  assert.equal(args[args.indexOf("-C") + 1], s.cwd);
  assert.ok(!args.includes("-s") && !args.includes("-a"), "the terminal app refuses permission overrides when resuming a remote thread");
  assert.deepEqual(args.slice(-2), ["resume", t1.sessionId]);
  assert.ok(args.indexOf("--no-alt-screen") > 0 && args.indexOf("--no-alt-screen") < args.indexOf("resume"), "inline, so the Terminal tab can scroll");
  assert.ok(!args.some((a) => a.includes("writable_roots")), "the terminal app refuses writable roots with --remote");
  const served = fs.readFileSync(path.join(home, "fake-spawns.log"), "utf8").trim().split("\n").filter((l) => l.includes(" listen "));
  assert.equal(served.length, 1);
  const hostArgv = JSON.parse(fs.readFileSync(path.join(home, "fake-argv-" + served[0]!.split(" ")[0] + ".json"), "utf8")) as string[];
  assert.ok(hostArgv.some((a) => a.startsWith("sandbox_workspace_write.writable_roots=")), `the app-server holds them: ${JSON.stringify(hostArgv)}`);
  // The working folder is untrusted for Codex: the terminal app does not ask about it, and its own .codex settings never load.
  assert.equal(hostArgv[hostArgv.indexOf(`projects={${JSON.stringify(s.cwd)}={trust_level="untrusted"}}`) - 1], "-c", `the folder is untrusted: ${JSON.stringify(hostArgv)}`);

  codex.input("emp-l", "Hello from the app\\nRUN: echo app\r");
  await until(() => view.text().includes("ran echo app"));
  const mine = loose.filter((l) => l.id === "emp-l").map((l) => l.e);
  assert.ok(mine.some((e) => e.type === "typed" && e.text === "Hello from the app\nRUN: echo app"), JSON.stringify(mine));
  assert.ok(mine.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("echo app")));
  await until(() => loose.some((l) => l.id === "emp-l" && l.e.type === "idle"));
  view.detach();
  await codex.close();
});

test("a terminal app that ends at once has its own Error line reported, whole, after a screen of output", async () => {
  const { home, codex, spec, turn, loose } = office();
  const s = spec("emp-q");
  const t1 = await turn(s, "First.");
  assert.ok(t1.ok, t1.error ?? "");
  fs.writeFileSync(path.join(home, "fake-view-fail"), "");
  codex.keep([{ ...s, resume: t1.sessionId }]);
  await until(() => codex.has("emp-q"));
  const v = watchView(codex, "emp-q");
  await until(() => loose.some((l) => l.id === "emp-q" && l.e.type === "problem"));
  const text = (loose.find((l) => l.id === "emp-q" && l.e.type === "problem")!.e as { text: string }).text;
  assert.match(text, /Error: Permission overrides are not supported when resuming a remote task\.$/);
  assert.ok(text.length <= 300, `it fits the log line: ${text.length}`);
  v?.detach();
  await codex.close();
});

test("the view ends with its app-server (back to the background, archived, office stop), and is started again when it ends by itself", async () => {
  const { codex, spec, turn } = office();
  const s = spec("emp-m");
  const t1 = await turn(s, "First.");
  await until(() => codex.has("emp-m"));
  const firstPid = (codex as unknown as { views: Map<string, { pty: { pid: number } }> }).views.get("emp-m")!.pty.pid;
  process.kill(firstPid, "SIGKILL");
  await until(() => !codex.has("emp-m"));
  // Ended at once: held back a few seconds, then started again by keep.
  const spec2 = { ...s, resume: t1.sessionId };
  const end = Date.now() + 15_000;
  while (!codex.has("emp-m") && Date.now() < end) { codex.keep([spec2]); await wait(250); }
  assert.ok(codex.has("emp-m"), "started again");
  const pid = (codex as unknown as { views: Map<string, { pty: { pid: number } }> }).views.get("emp-m")!.pty.pid;
  assert.notEqual(pid, firstPid);

  codex.keep([]);
  await until(() => !codex.has("emp-m") && !alive(pid));
  assert.deepEqual(codex.hostPids(), {});
  assert.equal(codex.attach("emp-m", { open: () => {}, data: () => {}, size: () => {} }) === null, false, "the ended view still shows its last screen");
  await codex.close();
});

test("one terminal view for the browser over both runtimes: an employee's terminal is in the one that has it", () => {
  const mk = (ids: string[]) => ({ attach: (id: string) => (ids.includes(id) ? { resize: () => {}, detach: () => {} } : null), input: () => {}, has: (id: string) => ids.includes(id) });
  const both = joinViews(mk(["claude-1"]), mk(["codex-1"]));
  assert.ok(both.has("claude-1") && both.has("codex-1") && !both.has("x"));
  assert.ok(both.attach("codex-1", { open: () => {}, data: () => {}, size: () => {} }));
  assert.equal(both.attach("x", { open: () => {}, data: () => {}, size: () => {} }), null);
});

test("keep (again, before the first start is done) and a turn asking for the app-server at the same moment get the same one, never two", { timeout: 30_000 }, async () => {
  const { codex, spec, turn, spawns } = office();
  const s = spec("emp-n");
  codex.keep([s]);
  codex.keep([s]);
  const t = await turn(s, "At once.");
  assert.ok(t.ok, t.error ?? "");
  await wait(300);
  assert.deepEqual(spawns().filter((x) => x.cwd === s.cwd).map((x) => x.mode), ["listen"]);
  await codex.close();
});
