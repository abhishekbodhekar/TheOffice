// OpenCode employees, step 7 of docs/opencode-plan.md: the terminal. An employee that runs as a terminal has one
// kept `opencode serve`, which OpenCode's terminal app (`opencode attach`) views in the Terminal tab. The office's
// turns go to it in the employee's session; a turn typed there is the owner's; a question shows on both sides and
// whichever answers first closes the other. With the stand-in (test/fake-opencode.mjs), its `attach` mode run in a
// real pseudo-terminal. No OpenCode calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { OpenCodeServers } from "../src/runtime/opencode-server.ts";
import { OpenCodeRuntime } from "../src/runtime/opencode.ts";
import { OPENCODE_TESTED, PLUGIN_PACKAGE, opencodePaths } from "../src/runtime/opencode-home.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { ANSWERED_IN_TERMINAL, type LooseEvent, type RuntimeEvent, type SessionSpec, type TurnRequest } from "../src/runtime/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-opencode.mjs");
fs.chmodSync(FAKE, 0o755);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "office-octerm-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 10_000, why = "waited too long"): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error(why); await wait(25); }
}

const made: OpenCodeRuntime[] = [];
const homes: string[] = [];
after(async () => {
  await Promise.allSettled(made.map((r) => r.close()));
  for (const h of homes) {
    for (const s of lines(h, "fake-starts.log")) { try { process.kill(-s.pid, "SIGKILL"); } catch { /* gone */ } }
    for (const v of lines(h, "fake-views.log")) { try { if (v.args) process.kill(v.pid, "SIGKILL"); } catch { /* gone */ } }
  }
});

function lines(home: string, file: string): any[] {
  try { return fs.readFileSync(path.join(home, file), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

async function fakeInstall(dir: string): Promise<void> {
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { [PLUGIN_PACKAGE]: OPENCODE_TESTED } }));
  const mod = path.join(dir, "node_modules", "@opencode-ai", "plugin");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, "package.json"), JSON.stringify({ name: PLUGIN_PACKAGE, version: OPENCODE_TESTED }));
}

function office(o: { typedQuietMs?: number } = {}) {
  const store = new Store(fs.mkdtempSync(path.join(TMP, "office-")));
  store.init();
  const home = store.opencodeHome();
  fs.mkdirSync(home, { recursive: true });
  homes.push(home);
  const servers = new OpenCodeServers({ bin: () => FAKE, install: fakeInstall, startMs: 5_000, stopMs: 2_000 });
  const rt = new OpenCodeRuntime({ servers, cutGraceMs: 400, helloMs: 2_000, ...o });
  made.push(rt);
  const loose: { id: string; e: LooseEvent }[] = [];
  rt.onLoose = (id, e) => loose.push({ id, e });
  const spec = (id: string, more: Partial<SessionSpec> = {}): SessionSpec => {
    const cwd = path.join(store.root, "work", id);
    fs.mkdirSync(cwd, { recursive: true });
    return {
      employeeId: id, runtime: "terminal", engine: "opencode", cwd, configDir: store.claudeHome(), resume: null, model: "", allowedTools: [],
      standing: `You are ${id}.`, tools: [], servers: {}, skillsOff: [], extraDirs: [], permissions: "all",
      askPermission: async () => ({ allow: true }), ...more,
    };
  };
  const turn = (s: SessionSpec, prompt: string, resume: string | null, o2: { signal?: AbortSignal; emit?: (e: RuntimeEvent) => void } = {}) =>
    rt.runTurn({ ...s, resume, prompt, signal: o2.signal ?? new AbortController().signal } as TurnRequest, o2.emit ?? (() => {}));
  const of = (id: string) => loose.filter((l) => l.id === id).map((l) => l.e);
  const session = (id: string) => (of(id).find((e) => e.type === "session") as { sessionId: string } | undefined)?.sessionId ?? null;
  return { store, home, servers, rt, spec, turn, loose, of, session, starts: () => lines(home, "fake-starts.log"), views: () => lines(home, "fake-views.log") };
}
type Office = ReturnType<typeof office>;

/** Keep the employee as a terminal (again and again, as the engine does every few seconds) until its terminal app is up. */
async function kept(o: Office, s: SessionSpec): Promise<string> {
  const end = Date.now() + 15_000;
  while (!o.rt.has(s.employeeId) && Date.now() < end) { o.rt.keep([s]); await wait(250); }
  assert.ok(o.rt.has(s.employeeId), "the terminal app did not start");
  await until(() => o.session(s.employeeId) !== null && o.views().some((v) => v.args), 5_000, "no session or view");
  return o.session(s.employeeId)!;
}

function nothingLeft(o: Office): void {
  assert.deepEqual(o.servers.pids(), {}, "no server is held");
  for (const s of o.starts()) assert.ok(!alive(s.pid), `the server ${s.pid} has ended`);
  for (const v of o.views().filter((x) => x.args)) assert.ok(!alive(v.pid), `the terminal app ${v.pid} has ended`);
}

test("as a terminal: keep starts one server and OpenCode's terminal app on the employee's session; the office's turns all go to that server and session; keep without it stops both", async () => {
  const o = office();
  const s = o.spec("oscar");
  const sid = await kept(o, s);
  const [view] = o.views();
  const server = o.servers.get("oscar")!;
  assert.deepEqual(view.args, ["attach", server.url, "--session", sid, "--dir", s.cwd], "the app views the server on the employee's session");
  assert.ok(view.password > 0, "the app has the server's password in its environment");
  assert.ok(!view.args.some((a: string) => a.includes(server.password)), "never on its command line");

  const t1 = await o.turn(s, "First.", null);
  assert.equal(t1.error, null);
  assert.equal(t1.sessionId, sid, "the session the kept server made is the first turn's");
  const t2 = await o.turn(s, "Second.", t1.sessionId);
  assert.equal(t2.error, null);
  assert.equal(t2.sessionId, sid);
  assert.equal(o.starts().length, 1, "one server for both turns");
  assert.ok(alive(o.starts()[0].pid), "and it is kept after them");
  assert.equal(o.rt.holds("oscar"), sid);
  assert.equal(o.views().filter((v) => v.args).length, 1, "one terminal app");

  o.rt.keep([]);
  await until(() => !o.rt.has("oscar") && Object.keys(o.servers.pids()).length === 0);
  await wait(100);
  nothingLeft(o);
  assert.equal(o.rt.holds("oscar"), null);
});

test("a turn typed in the terminal app is recorded as the owner's, not inside an office turn; the office's next turn waits for it to end", async () => {
  const o = office();
  const s = o.spec("pam");
  await kept(o, s);
  const order: string[] = [];
  o.rt.onLoose = (id, e) => { o.loose.push({ id, e }); order.push(`loose ${e.type}`); };
  o.rt.input("pam", "Typed by the owner.\\nWAIT: 700\\nRUN: echo typed\r");
  await until(() => o.of("pam").some((e) => e.type === "typed"));
  const events: RuntimeEvent[] = [];
  const t = await o.turn(s, "From the office.\nRUN: pwd", o.session("pam"), { emit: (e) => { events.push(e); if (e.type === "tool_use") order.push("office tool_use"); } });
  assert.equal(t.error, null);
  assert.match(t.result, /From the office/);
  assert.ok(!events.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("echo typed")), "the typed turn's call is not the office's");
  const mine = o.of("pam");
  assert.ok(mine.some((e) => e.type === "typed" && /Typed by the owner/.test(e.text)));
  assert.ok(mine.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("echo typed")), "the typed turn's call is in the loose record");
  assert.ok(!mine.some((e) => e.type === "tool_use" && JSON.stringify(e.input).includes("pwd")), "the office's turn is not");
  assert.ok(order.indexOf("loose idle") >= 0 && order.indexOf("loose idle") < order.indexOf("office tool_use"), `the office turn waited: ${order.join(", ")}`);
  await o.rt.close();
  nothingLeft(o);
});

test("OpenCode sends a turn's message once more after the turn ends: no typed turn, and the next office turn starts at once", async () => {
  const o = office({ typedQuietMs: 5_000 });
  const s = o.spec("phyllis");
  await kept(o, s);
  const t1 = await o.turn(s, "From the office.\nRUN: pwd", o.session("phyllis"));
  assert.equal(t1.error, null);
  await wait(300); // the message again, with its summary, is on the stream by now
  let start = Date.now();
  const t2 = await o.turn(s, "Again from the office.\nRUN: date", t1.sessionId);
  assert.equal(t2.error, null);
  assert.ok(Date.now() - start < 2_000, `the second office turn did not wait for a typed turn: ${Date.now() - start} ms`);
  const loose = () => o.of("phyllis").filter((e) => e.type !== "session");
  assert.deepEqual(loose(), [], "nothing of the office's turns in the loose record");

  o.rt.input("phyllis", "Typed by the owner.\\nRUN: echo typed\r");
  await until(() => loose().some((e) => e.type === "idle"));
  await wait(300);
  start = Date.now();
  const t3 = await o.turn(s, "And once more.\nRUN: whoami", t1.sessionId);
  assert.equal(t3.error, null);
  assert.ok(Date.now() - start < 2_000, `the office turn after a typed one did not wait: ${Date.now() - start} ms`);
  assert.deepEqual(loose().filter((e) => e.type !== "idle").map((e) => e.type), ["typed", "tool_use", "tool_result", "text"], "the typed turn once, and nothing of the office's");
  assert.ok(loose().at(-1)?.type === "idle", "it ended");
  await o.rt.close();
  nothingLeft(o);
});

test("a typed turn's calls go through the office's guard as the employee's: a write into a colleague's folder is refused and does not land", async () => {
  const o = office();
  const theirs = fs.mkdtempSync(path.join(TMP, "theirs-"));
  const s = o.spec("dwight", {
    checkTool: (tool, input) => (String(input.file_path ?? "").startsWith(theirs) ? { decision: "deny", reason: "That is a colleague's folder." } : null),
  });
  await kept(o, s);
  o.rt.input("dwight", `TOOL: write ${JSON.stringify({ filePath: path.join(theirs, "x.txt"), content: "x" })}\r`);
  await until(() => o.of("dwight").some((e) => e.type === "tool_result"));
  const r = o.of("dwight").find((e) => e.type === "tool_result") as { isError: boolean; content: string };
  assert.equal(r.isError, true);
  assert.match(r.content, /colleague's folder/);
  assert.ok(!fs.existsSync(path.join(theirs, "x.txt")));
  await o.rt.close();
});

test("a question in an office turn shows in the terminal app too; answered there first, the office's copy is closed and the turn goes on", async () => {
  const o = office();
  let reason: unknown = null;
  const s = o.spec("angela", {
    permissions: "ask",
    // The owner never answers on the Asks page: the question waits until it is closed.
    askPermission: (tool, _input, signal) => new Promise((resolve) => {
      if (tool !== "Bash") return resolve({ allow: true });
      signal.addEventListener("abort", () => { reason = signal.reason; resolve({ allow: false, message: "closed" }); }, { once: true });
    }),
  });
  await kept(o, s);
  const running = o.turn(s, "Clean up.\nASK", o.session("angela"));
  await until(() => o.rt.has("angela") && lines(o.home, "fake-asks.log").length > 0);
  await wait(150);
  o.rt.input("angela", "ALLOW\r");
  const t = await running;
  assert.equal(t.error, null, "the turn went on");
  assert.equal(reason, ANSWERED_IN_TERMINAL, "the office's own question was closed as answered in the terminal");
  // The app notes the answer when its own event stream brings it, which may be a moment after the turn's end.
  await until(() => o.views().some((v) => v.reply === "once"), 5_000, "the terminal app's answer was not the one taken");
  assert.ok(!lines(o.home, "fake-replies.log").some((r) => r.permission && r.reply === "reject"), "the office sent no answer of its own after it");
  await o.rt.close();
});

test("a question answered by the office (the everyday rules or the owner) reaches the terminal app, in an office turn and in a typed one", async () => {
  const o = office();
  const asked: string[] = [];
  const s = o.spec("kevin", { permissions: "ask", askPermission: async (tool) => { asked.push(tool); return { allow: true }; } });
  await kept(o, s);
  const t = await o.turn(s, "Clean up.\nASK", o.session("kevin"));
  assert.equal(t.error, null);
  await until(() => o.views().filter((v) => v.reply === "once").length >= 1);
  o.rt.input("kevin", "Typed.\\nASK\r");
  await until(() => o.views().filter((v) => v.reply === "once").length >= 2, 10_000, "the typed turn's question was not answered by the office");
  await until(() => o.of("kevin").filter((e) => e.type === "idle").length >= 1);
  assert.ok(asked.filter((x) => x === "Bash").length >= 2, `both questions were the office's to answer: ${asked.join(", ")}`);
  await o.rt.close();
});

test("a question in a typed turn answered in the terminal app first: the office's copy is closed and it sends no answer of its own", async () => {
  const o = office();
  let reason: unknown = null;
  let asked = 0;
  const s = o.spec("oscar", {
    permissions: "ask",
    // The owner never answers on the Asks page: the question waits until it is closed.
    askPermission: (tool, _input, signal) => new Promise((resolve) => {
      if (tool !== "Bash") return resolve({ allow: true });
      asked++;
      signal.addEventListener("abort", () => { reason = signal.reason; resolve({ allow: false, message: "closed" }); }, { once: true });
    }),
  });
  await kept(o, s);
  o.rt.input("oscar", "Typed.\\nASK\r");
  await until(() => asked === 1, 10_000, "the typed turn's question did not reach the office");
  o.rt.input("oscar", "ALLOW\r");
  await until(() => reason !== null, 5_000, "the office's copy of the question was not closed");
  assert.equal(reason, ANSWERED_IN_TERMINAL, "closed as answered in the terminal");
  await until(() => o.of("oscar").some((e) => e.type === "idle"), 10_000, "the typed turn did not end");
  await until(() => o.views().some((v) => v.reply === "once"), 5_000, "the terminal app's answer was not the one taken");
  await wait(200);
  assert.ok(!lines(o.home, "fake-replies.log").some((r) => r.permission && r.reply === "reject"), "the office sent no answer of its own after it");
  await o.rt.close();
  nothingLeft(o);
});

test("settings: a new level starts the kept server again once it is idle; a new standing text does not, and reaches the next turn", async () => {
  const o = office();
  const s = o.spec("meredith");
  const sid = await kept(o, s);
  const first = o.starts()[0].pid;
  const p = opencodePaths(o.home, "meredith");
  o.rt.keep([{ ...s, standing: "NEW-RULES-7" }]);
  await until(() => fs.readFileSync(p.standingFile, "utf8").includes("NEW-RULES-7"));
  const t = await o.turn({ ...s, standing: "NEW-RULES-7" }, "Go.", sid);
  assert.equal(t.error, null);
  assert.equal(o.starts().length, 1, "no new server for a new standing text");
  assert.match(JSON.stringify(lines(o.home, "fake-system.log").at(-1).instructions), /NEW-RULES-7/, "the new text reached the turn");
  o.rt.keep([{ ...s, permissions: "ask" }]);
  await until(() => o.starts().length === 2 && o.rt.has("meredith"), 10_000, "not started again with the new level");
  assert.ok(!alive(first), "the old server is gone");
  assert.equal(JSON.parse(o.starts()[1].env.OPENCODE_PERMISSION)["*"], "ask", "the new one has the new level");
  await o.rt.close();
  nothingLeft(o);
});

test("a login changed in Settings starts the kept server again once it is idle, so it has the new login; the conversation goes on", async () => {
  const o = office();
  const s = o.spec("phyllis");
  const sid = await kept(o, s);
  const first = o.starts()[0].pid;
  o.rt.keep([s]);
  await wait(300);
  assert.equal(o.starts().length, 1, "nothing changed, nothing started");
  o.rt.loginChanged();
  o.rt.keep([s]);
  await until(() => o.starts().length === 2 && o.rt.has("phyllis"), 10_000, "not started again after the login changed");
  assert.ok(!alive(first), "the old server is gone");
  const t = await o.turn(s, "Go on.", sid);
  assert.equal(t.error, null);
  assert.equal(t.sessionId, sid, "the same conversation");
  await o.rt.close();
  nothingLeft(o);
});

test("a kept server that dies is reported and started again; a cut office turn that does not stop has its server stopped", async () => {
  const o = office();
  const s = o.spec("creed");
  await kept(o, s);
  process.kill(o.starts()[0].pid, "SIGKILL");
  await until(() => o.of("creed").some((e) => e.type === "problem" && /stopped by itself/.test(e.text)));
  await until(() => !o.rt.has("creed") || o.servers.get("creed") === undefined);
  await wait(200);
  await kept(o, s);
  assert.equal(o.starts().length, 2, "started again");

  const cut = new AbortController();
  const running = o.turn(s, "HANG", o.session("creed"), { signal: cut.signal });
  await wait(400);
  cut.abort();
  const t = await running;
  assert.equal(t.error, "the turn was cut");
  await until(() => o.of("creed").some((e) => e.type === "problem" && /did not stop/.test(e.text)));
  await until(() => Object.keys(o.servers.pids()).length === 0, 10_000, "the server was not stopped");
  await o.rt.close();
  nothingLeft(o);
});

test("a typed turn OpenCode says nothing more about is let go after the quiet limit: the office's turn goes on", async () => {
  const o = office({ typedQuietMs: 600 });
  const s = o.spec("toby");
  const sid = await kept(o, s);
  o.rt.input("toby", "Typed.\\nHANG\r");
  await until(() => o.of("toby").some((e) => e.type === "typed"));
  const t = await o.turn(s, "From the office.", sid);
  assert.equal(t.error, null);
  assert.ok(o.of("toby").some((e) => e.type === "problem" && /stopped waiting for a turn typed/.test(e.text)));
  await o.rt.close();
});

test("back to the background: a background turn stops the kept server and its terminal app first", async () => {
  const o = office();
  const s = o.spec("holly");
  const sid = await kept(o, s);
  const t = await o.turn({ ...s, runtime: "sdk" }, "In the background.", sid);
  assert.equal(t.error, null);
  assert.equal(t.sessionId, sid, "the same session, carried on");
  assert.equal(o.starts().length, 2, "a server of its own for the background turn");
  assert.ok(!o.rt.has("holly"), "no terminal app");
  nothingLeft(o);
});

test("the router gives OpenCode employees' terminals to the OpenCode runtime, and asks it which session one holds", () => {
  const kept: string[][] = [];
  const fake = (name: string) => Object.assign(new FakeRuntime(), { keep: (specs: SessionSpec[]) => kept.push([name, ...specs.map((x) => x.employeeId)]), holds: (id: string) => (name === "opencode" && id === "o1" ? "ses_1" : null) });
  const router = new RouterRuntime(fake("sdk"), fake("terminal"), fake("codex"), fake("opencode"));
  const spec = (id: string, engine: "claude" | "codex" | "opencode", runtime: "terminal" | "sdk" = "terminal") => ({ employeeId: id, engine, runtime }) as SessionSpec;
  router.keep([spec("c1", "claude"), spec("x1", "codex"), spec("o1", "opencode"), spec("o2", "opencode", "sdk")]);
  assert.deepEqual(kept, [["terminal", "c1"], ["codex", "x1"], ["opencode", "o1"]]);
  assert.equal(router.holds("o1"), "ses_1");
  const cli = fs.readFileSync(path.join(HERE, "..", "src", "cli.ts"), "utf8");
  assert.match(cli, /joinViews\(terminals, codex, opencode\)/, "the Terminal tab finds OpenCode's terminal apps");
});
