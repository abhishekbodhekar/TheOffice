// OpenCode employees, step 2 of docs/opencode-plan.md: the office's opencode-home, the employee's settings file,
// and the employee's own `opencode serve` started, checked and stopped, with the stand-in (test/fake-opencode.mjs).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCodeServers, type ServersOptions } from "../src/runtime/opencode-server.ts";
import { OPENCODE_TESTED, PLUGIN_PACKAGE, SERVE_ARGS, opencodeHomeOf, opencodeModel, opencodePaths, pluginInstalled } from "../src/runtime/opencode-home.ts";
import { pidStarted } from "../src/engine/proc.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-opencode.mjs");
fs.chmodSync(FAKE, 0o755);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "office-oc-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("waited too long"); await wait(20); }
}

/** Every set of servers made here is closed at the end, even after a failed test: nothing is left running. */
const made: OpenCodeServers[] = [];
const strays: number[] = [];
after(async () => {
  await Promise.allSettled(made.map((s) => s.close()));
  for (const pid of strays) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
});

/** A plugin install that does what npm would, and counts. */
function fakeInstall(calls: string[], fail = false) {
  return async (dir: string) => {
    calls.push(dir);
    await wait(50);
    if (fail) throw new Error("npm ended with 1: network unreachable");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { [PLUGIN_PACKAGE]: OPENCODE_TESTED } }));
    const mod = path.join(dir, "node_modules", "@opencode-ai", "plugin");
    fs.mkdirSync(mod, { recursive: true });
    fs.writeFileSync(path.join(mod, "package.json"), JSON.stringify({ name: PLUGIN_PACKAGE, version: OPENCODE_TESTED }));
  };
}

function office(o: ServersOptions & { fake?: Record<string, unknown> } = {}) {
  const root = fs.mkdtempSync(path.join(TMP, "office-"));
  const configDir = path.join(root, "claude-home");
  fs.mkdirSync(configDir, { recursive: true });
  const home = opencodeHomeOf(configDir);
  fs.mkdirSync(home, { recursive: true });
  if (o.fake) fs.writeFileSync(path.join(home, "fake-opencode.json"), JSON.stringify(o.fake));
  const installs: string[] = [];
  const problems: { id: string; text: string }[] = [];
  const make = (more: ServersOptions = {}) => {
    const s = new OpenCodeServers({ bin: () => FAKE, install: fakeInstall(installs), startMs: 5_000, stopMs: 2_000, ...o, ...more });
    s.onProblem = (id, text) => problems.push({ id, text });
    made.push(s);
    return s;
  };
  const servers = make();
  const spec = (id: string, model = "") => {
    const cwd = path.join(root, "work", id);
    fs.mkdirSync(cwd, { recursive: true });
    return { employeeId: id, cwd, configDir, model };
  };
  const starts = () => {
    try { return fs.readFileSync(path.join(home, "fake-starts.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  const setFake = (how: Record<string, unknown>) => fs.writeFileSync(path.join(home, "fake-opencode.json"), JSON.stringify(how));
  return { root, configDir, home, servers, make, spec, starts, installs, problems, setFake, paths: (id: string) => opencodePaths(home, id) };
}

test("a start makes the home and the settings file, runs the server in the working copy with OpenCode's folders and switches, and only the password gets in", async () => {
  process.env.SOME_OFFICE_SECRET = "not-for-opencode";
  const o = office();
  const s = await o.servers.start(o.spec("oscar", "opencode/big-pickle"));
  const p = o.paths("oscar");
  for (const d of [p.config, p.data, p.cache, p.state, p.db, p.run, p.logs, p.employeeDir]) assert.ok(fs.statSync(d).isDirectory(), d);
  assert.equal(fs.statSync(o.home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(p.configFile).mode & 0o777, 0o600);
  // The network and install switches; the tools, skills and instructions (step 6) have their own tests.
  const { $schema, model, autoupdate, share, lsp, formatter, ...rest } = JSON.parse(fs.readFileSync(p.configFile, "utf8"));
  assert.deepEqual({ $schema, model, autoupdate, share, lsp, formatter }, {
    $schema: "https://opencode.ai/config.json", model: "opencode/big-pickle", autoupdate: false, share: "disabled", lsp: false, formatter: false,
  });
  assert.deepEqual(Object.keys(rest).sort(), ["experimental", "instructions", "mcp", "skills"]);

  const [st] = o.starts();
  assert.equal(st.pid, s.pid);
  assert.deepEqual(st.args, SERVE_ARGS);
  assert.deepEqual(SERVE_ARGS, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "WARN"]);
  assert.equal(fs.realpathSync(st.cwd), fs.realpathSync(path.join(o.root, "work", "oscar")));
  assert.deepEqual(
    [st.env.XDG_CONFIG_HOME, st.env.XDG_DATA_HOME, st.env.XDG_CACHE_HOME, st.env.XDG_STATE_HOME, st.env.OPENCODE_DB, st.env.OPENCODE_CONFIG],
    [p.config, p.data, p.cache, p.state, path.join(o.home, "db", "oscar.db"), p.configFile],
  );
  assert.deepEqual([st.env.OPENCODE_DISABLE_PROJECT_CONFIG, st.env.OPENCODE_DISABLE_MODELS_FETCH, st.env.OPENCODE_DISABLE_AUTOUPDATE], ["1", "1", "1"]);
  assert.match(st.env.OPENCODE_SERVER_PASSWORD, /^<3\d chars>$/);
  assert.equal(st.env.SOME_OFFICE_SECRET, undefined, "only the machine's settings are passed on");
  assert.equal(st.env.OFFICE_EMPLOYEE, "oscar");
  assert.ok(!fs.readFileSync(p.pidFile, "utf8").includes(s.password), "the password is never written down");

  // The port is the one the server said; it answers with the password only.
  assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(await o.servers.health(s), { healthy: true, version: OPENCODE_TESTED });
  assert.equal((await fetch(`${s.url}/global/health`)).status, 401);
  assert.equal(s.version, OPENCODE_TESTED);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.pidFile, "utf8")), { pid: s.pid, started: pidStarted(s.pid) });
  assert.deepEqual(o.servers.pids(), { oscar: s.pid });

  // Stopped: the process and its id file are gone. Started again: a new password, and the settings written anew.
  await o.servers.stop("oscar");
  assert.ok(!alive(s.pid));
  assert.ok(!fs.existsSync(p.pidFile));
  assert.equal(o.servers.get("oscar"), undefined);
  fs.writeFileSync(p.configFile, JSON.stringify({ permission: { bash: "allow" } }));
  const s2 = await o.servers.start(o.spec("oscar", ""));
  assert.notEqual(s2.password, s.password);
  assert.notEqual(s2.pid, s.pid);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(p.configFile, "utf8"))), ["$schema", "autoupdate", "share", "lsp", "formatter", "instructions", "skills", "mcp", "experimental"], "a hand change is replaced; no model when none is set");
  delete process.env.SOME_OFFICE_SECRET;
});

test("only a provider/model name is written as the model", () => {
  assert.equal(opencodeModel("opencode/big-pickle"), "opencode/big-pickle");
  assert.equal(opencodeModel("openrouter/anthropic/claude-x"), "openrouter/anthropic/claude-x");
  for (const m of ["", "haiku", "claude-sonnet-5-5", "/x", "a/"]) assert.equal(opencodeModel(m), null, m);
});

test("an OpenCode other than the tested version is refused, and nothing is left running", async () => {
  const o = office({ fake: { version: "1.20.0" } });
  await assert.rejects(o.servers.start(o.spec("oscar")), /OpenCode 1\.20\.0 is installed; the office was built and tried with 1\.19\.6/);
  const [st] = o.starts();
  assert.ok(!alive(st.pid));
  assert.ok(!fs.existsSync(o.paths("oscar").pidFile));
  assert.equal(o.servers.get("oscar"), undefined);
});

test("a server that never says where it listens, or ends at once, fails the start with its own words and leaves nothing", async () => {
  const silent = office({ fake: { silent: true }, startMs: 1_000 });
  await assert.rejects(silent.servers.start(silent.spec("oscar")), /did not say where it listens within 1 s: .*fake opencode started/);
  assert.ok(!alive(silent.starts()[0].pid));
  assert.ok(!fs.existsSync(silent.paths("oscar").pidFile));

  const dies = office({ fake: { dieAtOnce: true } });
  await assert.rejects(dies.servers.start(dies.spec("oscar")), /OpenCode's server ended at once: .*boom/s);
  assert.ok(!fs.existsSync(dies.paths("oscar").pidFile));

  const none = office({ bin: () => null });
  await assert.rejects(none.servers.start(none.spec("oscar")), /OpenCode is not installed for the office's server/);
});

test("stop sends SIGTERM, then SIGKILL to a server that ignores it; close stops every server and no new one starts", async () => {
  const o = office({ fake: { ignoreTerm: true }, stopMs: 300 });
  const a = await o.servers.start(o.spec("oscar"));
  const t0 = Date.now();
  await o.servers.stop("oscar");
  assert.ok(!alive(a.pid));
  assert.ok(Date.now() - t0 >= 300, "it was given its time first");

  o.setFake({});
  const [b, c] = await Promise.all([o.servers.start(o.spec("kevin")), o.servers.start(o.spec("angela"))]);
  await o.servers.close();
  assert.ok(!alive(b.pid) && !alive(c.pid));
  assert.deepEqual(fs.readdirSync(path.join(o.home, "run")), []);
  await assert.rejects(o.servers.start(o.spec("oscar")), /the office is stopping/);
});

test("a server an earlier run of the office left behind is ended at that employee's next start and by endLeftovers; a pid file that names another process is not", async () => {
  const o = office();
  const before = o.make(); // the office that crashed: its servers stay up, detached
  const oldA = await before.start(o.spec("oscar"));
  const oldB = await before.start(o.spec("kevin"));
  strays.push(oldA.pid, oldB.pid);

  const now = o.servers; // the office started again
  const newA = await now.start(o.spec("oscar"));
  await until(() => !alive(oldA.pid));
  assert.ok(alive(newA.pid));
  assert.equal(JSON.parse(fs.readFileSync(o.paths("oscar").pidFile, "utf8")).pid, newA.pid, "the old server's end does not take the new one's file");

  assert.deepEqual(await now.endLeftovers(o.home), ["kevin"], "this run's own server is not a leftover");
  await until(() => !alive(oldB.pid));
  assert.ok(alive(newA.pid));
  assert.ok(!fs.existsSync(o.paths("kevin").pidFile));

  // A pid file whose process is not the one it names (the id was given to another process since) is removed, not acted on.
  const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  strays.push(other.pid!);
  fs.writeFileSync(o.paths("angela").pidFile, JSON.stringify({ pid: other.pid, started: "another time" }));
  assert.deepEqual(await now.endLeftovers(o.home), []);
  await wait(100);
  assert.ok(alive(other.pid!));
  assert.ok(!fs.existsSync(o.paths("angela").pidFile));
  process.kill(-other.pid!, "SIGKILL");
});

test("a server that dies by itself: its pid file goes, the office is told, and the next start makes a new one", async () => {
  const o = office();
  const s = await o.servers.start(o.spec("oscar"));
  process.kill(s.pid, "SIGKILL");
  await until(() => o.problems.length > 0);
  assert.equal(o.problems[0]!.id, "oscar");
  assert.match(o.problems[0]!.text, /OpenCode's server stopped by itself: .*fake opencode started/);
  assert.ok(!fs.existsSync(o.paths("oscar").pidFile));
  assert.equal(o.servers.get("oscar"), undefined);
  const again = await o.servers.start(o.spec("oscar"));
  assert.notEqual(again.pid, s.pid);
  assert.ok(alive(again.pid));

  // A pid file that names another process by then (a newer server's) is left alone.
  const k = await o.servers.start(o.spec("kevin"));
  const newer = JSON.stringify({ pid: again.pid, started: pidStarted(again.pid) });
  fs.writeFileSync(o.paths("kevin").pidFile, newer);
  process.kill(k.pid, "SIGKILL");
  await until(() => o.problems.some((x) => x.id === "kevin"));
  assert.equal(fs.readFileSync(o.paths("kevin").pidFile, "utf8"), newer);
});

test("each server's own output goes to its own log, moved aside past the cap", async () => {
  const o = office({ logCap: 300 });
  await Promise.all([o.servers.start(o.spec("oscar")), o.servers.start(o.spec("kevin"))]);
  const log = (id: string) => fs.readFileSync(o.paths(id).logFile, "utf8");
  await until(() => log("oscar").includes("listening on") && log("kevin").includes("listening on"));
  assert.match(log("oscar"), /level=WARN .*db=.*\/db\/oscar\.db/);
  assert.doesNotMatch(log("oscar"), /kevin/);
  assert.match(log("kevin"), /db=.*\/db\/kevin\.db/);
  assert.equal(fs.statSync(o.paths("oscar").logFile).mode & 0o777, 0o600);
  for (let i = 0; i < 2; i++) { await o.servers.stop("oscar"); await o.servers.start(o.spec("oscar")); }
  assert.ok(fs.existsSync(`${o.paths("oscar").logFile}.1`), "moved aside");
  assert.ok(fs.statSync(o.paths("oscar").logFile).size < 1_000);
});

test("the plugin package is installed once, before the first server starts, and not when it is there; a failed install is told and the start goes on", async () => {
  const o = office();
  const p = o.paths("oscar");
  assert.ok(!pluginInstalled(p.pluginDir));
  await Promise.all([o.servers.start(o.spec("oscar")), o.servers.start(o.spec("kevin"))]);
  assert.deepEqual(o.installs, [p.pluginDir], "once, into OpenCode's config folder");
  assert.ok(o.starts().every((st: any) => st.plugin), "both servers found it there when they started");
  assert.ok(pluginInstalled(p.pluginDir));

  const later = o.make(); // the next run of the office: it is there
  await later.start(o.spec("angela"));
  assert.equal(o.installs.length, 1);

  // An older one is installed again.
  fs.writeFileSync(path.join(p.pluginDir, "node_modules", "@opencode-ai", "plugin", "package.json"), JSON.stringify({ version: "1.19.5" }));
  assert.ok(!pluginInstalled(p.pluginDir));
  await o.make().start(o.spec("toby"));
  assert.equal(o.installs.length, 2);

  // No network: told once, and the server starts anyway (OpenCode tries itself).
  const off = office();
  const tries: string[] = [];
  const s = off.make({ install: fakeInstall(tries, true) });
  await s.start(off.spec("oscar"));
  await s.start(off.spec("kevin"));
  assert.equal(tries.length, 1);
  assert.equal(off.problems.length, 1);
  assert.match(off.problems[0]!.text, /plugin package could not be installed .*network unreachable/);
  assert.ok(s.get("oscar") && s.get("kevin"));
});

test("two starts at once for one employee give one server", async () => {
  const o = office();
  const [a, b] = await Promise.all([o.servers.start(o.spec("oscar")), o.servers.start(o.spec("oscar"))]);
  assert.equal(a, b);
  assert.equal(o.starts().length, 1);
  assert.equal(await o.servers.start(o.spec("oscar")), a, "a running one is given again");
});
