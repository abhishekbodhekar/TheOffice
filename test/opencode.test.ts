// OpenCode employees, step 1 of docs/opencode-plan.md: the engine is known, hired, stored and routed, and its turn
// fails plainly until the OpenCode runtime exists. No OpenCode calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine, ENGINE_FOLK, PLAN_NAME } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { WebServer } from "../src/web/server.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { SessionSpec, TurnRequest } from "../src/runtime/types.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };

function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-opencode-")));
  store.init();
  const sdk = new FakeRuntime();
  const keptByTerminal: SessionSpec[][] = [];
  const terminal = Object.assign(new FakeRuntime(), { keep: (specs: SessionSpec[]) => { keptByTerminal.push(specs); } });
  const engine = new Engine(store, new RouterRuntime(sdk, terminal), { procs: noProcs });
  return { store, engine, sdk, terminal, keptByTerminal };
}

test("an OpenCode employee is stored with its engine, runs in the background unless a terminal is asked for, and keeps its engine", () => {
  const { store } = office();
  const oc = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode" });
  assert.deepEqual([oc.engine, oc.runtime], ["opencode", "sdk"]);
  assert.equal(store.addEmployee({ name: "Kevin", role: "Accountant", engine: "opencode", runtime: "terminal" }).runtime, "terminal");
  assert.equal(store.employee(oc.id)!.engine, "opencode", "read back from disk");
  assert.throws(() => store.updateEmployee(oc.id, { engine: "claude" }), /set at hire/);
  assert.throws(() => store.updateEmployee(oc.id, { engine: "codex" }), /set at hire/);
  assert.equal(store.updateEmployee(oc.id, { engine: "opencode", role: "Chief accountant" }).role, "Chief accountant");
  const pam = store.addEmployee({ name: "Pam", role: "Office" });
  assert.throws(() => store.updateEmployee(pam.id, { engine: "opencode" }), /set at hire/);
  assert.equal(PLAN_NAME.opencode, "the OpenCode login");
  assert.equal(ENGINE_FOLK.opencode, "OpenCode employees");
});

test("the router answers an OpenCode turn with 'this office runs no OpenCode' and never hands it to Claude", async () => {
  const { store, sdk, terminal, keptByTerminal } = office();
  const router = new RouterRuntime(sdk, terminal);
  const emp = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode" });
  const req: TurnRequest = {
    employeeId: emp.id, runtime: "sdk", engine: "opencode", cwd: store.employeeDir(emp.id), configDir: store.claudeHome(), prompt: "hi", resume: "ses_old",
    model: "", allowedTools: [], standing: "", signal: new AbortController().signal, tools: [], servers: {}, skillsOff: [], extraDirs: [],
    permissions: "ask", askPermission: async () => ({ allow: true }),
  };
  for (const runtime of ["sdk", "terminal"] as const) {
    const out = await router.runTurn({ ...req, runtime }, () => {});
    assert.equal(out.ok, false);
    assert.equal(out.error, "this office runs no OpenCode");
    assert.equal(out.sessionId, "ses_old", "the session id is kept for when OpenCode runs");
  }
  assert.equal(sdk.calls.length + terminal.calls.length, 0, "neither Claude runtime was called");

  // A kept terminal goes to Claude's terminal runtime only for a Claude employee.
  const { prompt: _p, signal: _s, ...spec } = req;
  router.keep([{ ...spec, runtime: "terminal" }, { ...spec, runtime: "terminal", engine: "claude", employeeId: "pam" }, { ...spec, runtime: "terminal", engine: undefined, employeeId: "jim" }]);
  assert.deepEqual(keptByTerminal.at(-1)!.map((s) => s.employeeId), ["pam", "jim"]);
});

test("a woken OpenCode employee's turn fails with that message: recorded as failed, mail kept, no Claude turn", async () => {
  const { store, engine, sdk, terminal } = office();
  const emp = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode" });
  store.enqueue(emp.id, { source: "owner", from: "owner", text: "Do the books." });
  await engine.settle(10_000);
  const st = store.state(emp.id);
  assert.equal(st.lastError, "this office runs no OpenCode");
  assert.equal(st.failures, 1);
  assert.equal(store.queue(emp.id).length, 1, "the mail waits for a later turn");
  assert.equal(sdk.calls.length + terminal.calls.length, 0);
  assert.equal(store.employee(emp.id)!.status, "active", "one failure does not stop it");
});

test("the browser's routes take the OpenCode engine: hire, change, lift; a wrong engine names all three", async () => {
  const { store, engine } = office();
  const web = new WebServer(store, engine, { port: 0 });
  web.auth.setOwner("abhi", "correct horse");
  const at = await web.listen();
  let cookie = "";
  const api = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${at.port}${p}`, {
      method, headers: { ...(method === "GET" ? {} : { "x-office": "1" }), ...(cookie ? { cookie } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return { status: res.status, body: await res.json() as any };
  };
  try {
    await api("POST", "/api/login", { username: "abhi", password: "correct horse" });
    const r = await api("POST", "/api/employees", { name: "Oscar", role: "Accountant", engine: "opencode" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.engine, r.body.runtime, r.body.model], ["opencode", "sdk", ""], "background, no Claude model, no Claude token needed");
    assert.equal((await api("POST", "/api/employees", { name: "Kevin", role: "r", engine: "opencode", runtime: "terminal" })).body.runtime, "terminal");
    const wrong = await api("POST", "/api/employees", { name: "X", role: "r", engine: "gpt" });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, "engine is claude, codex or opencode");

    const id = r.body.id;
    assert.match((await api("PATCH", `/api/employees/${id}`, { engine: "claude" })).body.error, /set at hire/);
    assert.equal((await api("PATCH", `/api/employees/${id}`, { engine: "opencode", role: "Chief" })).body.role, "Chief");
    assert.equal((await api("PATCH", `/api/employees/${id}`, { runtime: "terminal" })).body.runtime, "terminal");
    assert.equal((await api("PATCH", `/api/employees/${id}`, { runtime: "sdk" })).body.runtime, "sdk", "no Claude token needed");
    assert.equal((await api("PATCH", `/api/employees/${id}`, { engine: "gpt" })).status, 400);

    store.setPlanHold("opencode", { until: new Date(Date.now() + 60_000).toISOString(), reason: "the OpenCode login's usage limit was reached", employee: id });
    const floor = (await api("GET", "/api/floor")).body;
    assert.deepEqual(floor.limits.map((l: any) => [l.engine, l.plan, l.who]), [["opencode", "the OpenCode login", "OpenCode employees"]]);
    assert.deepEqual((await api("POST", "/api/floor/lift", { engine: "opencode" })).body.limits, []);
    assert.equal((await api("POST", "/api/floor/lift", { engine: "gpt" })).status, 400);
  } finally {
    await engine.stop();
    await web.close();
  }
});

test("office hire --engine opencode hires one; --engine names all three", () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "office-opencode-cli-"));
  const env = { ...process.env, OFFICE_DATA: data, OFFICE_ENV_FILE: "/nonexistent" };
  const cli = path.join(ROOT, "src", "cli.ts");
  execFileSync(process.execPath, [cli, "init"], { env, stdio: "pipe" });
  execFileSync(process.execPath, [cli, "hire", "--name", "Oscar", "--role", "Accountant", "--engine", "opencode"], { env, stdio: "pipe" });
  const oscar = new Store(data).employees().find((e) => e.name === "Oscar")!;
  assert.deepEqual([oscar.engine, oscar.runtime], ["opencode", "sdk"]);
  const bad = spawnSync(process.execPath, [cli, "hire", "--name", "X", "--role", "r", "--engine", "gpt"], { env, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--engine is claude, codex or opencode/);
  assert.match(execFileSync(process.execPath, [cli, "help"], { env, encoding: "utf8" }), /--engine claude\|codex\|opencode/);
});
