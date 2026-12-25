// OpenCode employees, step 8 of docs/opencode-plan.md: what the Settings page and the hire form are told about the
// office's OpenCode (GET /api/opencode), and the model an OpenCode employee may be given. Against the real web server
// with the stand-in (test/fake-opencode.mjs) as `opencode`. No OpenCode calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { WebServer } from "../src/web/server.ts";
import { OpenCodeServers } from "../src/runtime/opencode-server.ts";
import { INFO_ID, OpenCodeInfo, providersOf } from "../src/runtime/opencode-info.ts";
import { OPENCODE_TESTED, PLUGIN_PACKAGE, opencodePaths } from "../src/runtime/opencode-home.ts";
import type { Procs } from "../src/engine/proc.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-opencode.mjs");
fs.chmodSync(FAKE, 0o755);
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const homes: string[] = [];
after(() => {
  for (const h of homes) for (const s of lines(h, "fake-starts.log")) { try { process.kill(-s.pid, "SIGKILL"); } catch { /* gone */ } }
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

async function office(o: { bin?: string | null; how?: Record<string, unknown>; onLoginChanged?: () => void } = {}) {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-ocset-")));
  store.init();
  const home = store.opencodeHome();
  fs.mkdirSync(home, { recursive: true });
  homes.push(home);
  if (o.how) fs.writeFileSync(path.join(home, "fake-opencode.json"), JSON.stringify(o.how));
  const servers = new OpenCodeServers({ bin: () => (o.bin === undefined ? FAKE : o.bin), install: fakeInstall, startMs: 5_000, stopMs: 2_000 });
  const engine = new Engine(store, new FakeRuntime(), { procs: noProcs, pollMs: 10 });
  const web = new WebServer(store, engine, { port: 0, outsideCheckMs: 1_000, opencode: new OpenCodeInfo({ servers, configDir: () => store.claudeHome(), onLoginChanged: o.onLoginChanged }) });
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
  await api("POST", "/api/login", { username: "abhi", password: "correct horse" });
  engine.start();
  return { store, home, servers, api, starts: () => lines(home, "fake-starts.log"), stop: async () => { await engine.stop(); await web.close(); } };
}

test("ready: the version, the login's providers with their models and OpenCode's default model; never a provider's key; the short-lived server is gone after", async () => {
  const o = await office();
  const r = await o.api("GET", "/api/opencode");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const st = r.body;
  assert.deepEqual([st.installed, st.version, st.tested, st.loggedIn, st.defaultModel, st.problem], [true, OPENCODE_TESTED, OPENCODE_TESTED, true, "opencode/big-pickle", null]);
  assert.deepEqual(st.providers.map((p: any) => [p.id, p.name]), [["opencode", "OpenCode"]]);
  assert.ok(st.providers[0].models.some((m: any) => m.model === "opencode/big-pickle" && m.name === "Big Pickle"), JSON.stringify(st.providers[0].models));
  assert.equal(st.loginCommand, `XDG_DATA_HOME=${path.join(o.home, "data")} ${FAKE} auth login`);
  assert.equal(st.logoutCommand, `XDG_DATA_HOME=${path.join(o.home, "data")} ${FAKE} auth logout`);
  // OpenCode's answer holds each provider's key (the recording's is a placeholder): none of it is passed on.
  assert.ok(!JSON.stringify(st).includes("removed-from-the-recording"), "no provider key in the answer");
  assert.deepEqual(Object.keys(st.providers[0]).sort(), ["free", "id", "models", "name"]);
  assert.equal(st.providers[0].free, false, "the recording's provider had a key: the login");
  // One short-lived server, with a settings file that has nothing of an employee's, stopped once it answered.
  const starts = o.starts();
  assert.equal(starts.length, 1);
  assert.deepEqual(o.servers.pids(), {});
  assert.ok(!alive(starts[0].pid), "the Settings page's server has ended");
  const cfg = JSON.parse(fs.readFileSync(opencodePaths(o.home, INFO_ID).configFile, "utf8"));
  assert.deepEqual(Object.keys(cfg).sort(), ["$schema", "autoupdate", "formatter", "lsp", "share"]);
  // Kept for a minute: asked again only when the page says so.
  await o.api("GET", "/api/opencode");
  assert.equal(o.starts().length, 1, "the answer is kept");
  const again = await o.api("GET", "/api/opencode?fresh=1");
  assert.equal(again.body.defaultModel, "opencode/big-pickle");
  assert.equal(o.starts().length, 2, "asked again");
  await o.stop();
});

test("not ready: no login, another version, OpenCode not installed, its server not starting: each said plainly", async () => {
  const none = await office({ how: { noLogin: true } });
  let st = (await none.api("GET", "/api/opencode")).body;
  assert.deepEqual([st.installed, st.version, st.loggedIn, st.defaultModel, st.providers, st.problem], [true, OPENCODE_TESTED, false, null, [], null]);
  await none.stop();

  // No login at all, as the real 1.19.6 answers then: OpenCode's own free models only. Usable, but not a login.
  const free = await office({ how: { freeOnly: true } });
  st = (await free.api("GET", "/api/opencode")).body;
  assert.deepEqual([st.loggedIn, st.defaultModel, st.providers.map((p: any) => [p.id, p.free]), st.problem], [false, "opencode/big-pickle", [["opencode", true]], null]);
  await free.stop();

  const other = await office({ how: { version: "1.20.0" } });
  st = (await other.api("GET", "/api/opencode")).body;
  assert.deepEqual([st.installed, st.version, st.loggedIn], [true, "1.20.0", false]);
  assert.match(st.problem, /1\.20\.0 is installed.*1\.19\.6 only.*Settings, Engines, or office engines install opencode/);
  assert.equal(other.starts().length, 0, "no server is started on a version the office has not tried");
  await other.stop();

  const missing = await office({ bin: null });
  st = (await missing.api("GET", "/api/opencode")).body;
  assert.deepEqual([st.installed, st.version, st.loggedIn, st.problem], [false, null, false, null]);
  assert.match(st.loginCommand, /auth login$/);
  await missing.stop();

  const broken = await office({ how: { dieAtOnce: true } });
  st = (await broken.api("GET", "/api/opencode")).body;
  assert.deepEqual([st.installed, st.version, st.loggedIn], [true, OPENCODE_TESTED, false]);
  assert.match(st.problem, /could not be asked for its providers: .*ended at once/);
  assert.deepEqual(broken.servers.pids(), {});
  await broken.stop();
});

test("hire and edit an OpenCode employee from the pages: a model is provider/model or OpenCode's default", async () => {
  const o = await office();
  const bad = await o.api("POST", "/api/employees", { name: "Oscar", role: "r", engine: "opencode", model: "sonnet" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /provider\/model/);
  const r = await o.api("POST", "/api/employees", { name: "Oscar", role: "Accountant", engine: "opencode", model: "opencode/big-pickle", runtime: "terminal" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.engine, r.body.runtime, r.body.model], ["opencode", "terminal", "opencode/big-pickle"]);
  const plain = (await o.api("POST", "/api/employees", { name: "Nora", role: "r", engine: "opencode" })).body;
  assert.deepEqual([plain.engine, plain.runtime, plain.model], ["opencode", "sdk", ""], "no model: OpenCode's default; in the background unless a terminal is asked for");
  const id = r.body.id;
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { model: "gpt" })).status, 400);
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { model: "" })).body.model, "", "back to OpenCode's default");
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { model: "opencode/gpt-5.4-nano" })).body.model, "opencode/gpt-5.4-nano");
  // A Claude employee's model is not OpenCode's business.
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "r", model: "sonnet" })).body;
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { model: "haiku" })).body.model, "haiku");
  await o.stop();
});

test("providersOf takes ids, names and models only, tells OpenCode's free offer from a login, and prefers a login's default", () => {
  const got = providersOf({
    providers: [{ id: "zen", name: "Zen", key: "SECRET", options: { apiKey: "SECRET" }, models: { b: { name: "Bee" }, a: { id: "a" } } }, { name: "no id" }],
    default: { zen: "b", other: "x" },
  });
  assert.deepEqual(got, { providers: [{ id: "zen", name: "Zen", models: [{ model: "zen/a", name: "a" }, { model: "zen/b", name: "Bee" }], free: false }], defaultModel: "zen/b", loggedIn: true });
  assert.ok(!JSON.stringify(got).includes("SECRET"));
  // OpenCode's own free models come first, a login (OpenCode Go, say) after: the default is the login's.
  const both = providersOf({
    providers: [{ id: "opencode", name: "OpenCode", source: "custom", models: { "big-pickle": { name: "Big Pickle" } } }, { id: "opencode-go", name: "OpenCode Go", source: "api", key: "SECRET", models: { "kimi-k3": { name: "Kimi K3" } } }],
    default: { opencode: "big-pickle", "opencode-go": "kimi-k3" },
  });
  assert.deepEqual([both.defaultModel, both.loggedIn, both.providers.map((p) => p.free)], ["opencode-go/kimi-k3", true, [true, false]]);
  // The free offer alone: its default, and no login.
  const alone = providersOf({ providers: [{ id: "opencode", name: "OpenCode", models: { "big-pickle": {} } }], default: { opencode: "big-pickle" } });
  assert.deepEqual([alone.defaultModel, alone.loggedIn], ["opencode/big-pickle", false]);
  assert.deepEqual(providersOf(null), { providers: [], defaultModel: null, loggedIn: false });
  assert.deepEqual(providersOf({ providers: "x", default: { zen: "" } }), { providers: [], defaultModel: null, loggedIn: false });
});

/** Every file under a folder whose bytes hold `word`, as paths relative to it. */
function filesHolding(root: string, word: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(r);
      else if (d.isFile() && fs.readFileSync(path.join(root, r)).includes(word)) out.push(r);
    }
  };
  walk("");
  return out;
}

test("the owner logs the office in to OpenCode Go from Settings with an API key, and out again; the key goes to OpenCode only", async () => {
  let told = 0;
  const o = await office({ how: { freeOnly: true }, onLoginChanged: () => { told++; } });
  const choices = (await o.api("GET", "/api/opencode/providers")).body;
  assert.equal(choices.problem, null);
  assert.deepEqual(choices.providers.slice(0, 2).map((p: any) => [p.id, p.name, p.apiKey]), [["opencode-go", "OpenCode Go", true], ["opencode", "OpenCode", true]]);
  const openai = choices.providers.find((p: any) => p.id === "openai");
  assert.deepEqual([openai.apiKey, openai.other], [true, ["ChatGPT Pro/Plus (browser)", "ChatGPT Pro/Plus (headless)"]]);
  assert.equal(choices.providers.find((p: any) => p.id === "github-copilot").apiKey, false);

  const KEY = "go-key-PLANTED-0123456789";
  const r = await o.api("POST", "/api/opencode/login", { provider: "opencode-go", key: KEY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.loggedIn, r.body.defaultModel, r.body.providers.map((p: any) => [p.id, p.free])], [true, "opencode-go/gpt-5.6-luna", [["opencode-go", false], ["opencode", true]]]);
  assert.equal(told, 1, "running servers are told the login changed");
  // The key is in OpenCode's own login file and nowhere else in the office: not in an answer, the log or any file.
  assert.ok(!JSON.stringify(r.body).includes(KEY));
  assert.deepEqual(filesHolding(o.store.root, KEY), ["opencode-home/data/opencode/auth.json"]);
  assert.ok(lines(o.home, "fake-auth.log").some((l) => l.id === "opencode-go" && l.method === "PUT" && l.type === "api" && l.keyLength === KEY.length));
  assert.ok(fs.readFileSync(o.store.p("log.jsonl"), "utf8").includes('"opencode-login"'), "the login is in the office's log, by provider");
  assert.equal((await o.api("GET", "/api/opencode")).body.loggedIn, true, "kept as the status");

  // What the page cannot take: said plainly, and never with the key in it.
  for (const [body, why] of [
    [{ provider: "opencode-go", key: "" }, /key is empty/],
    [{ provider: "opencode-go", key: "two words" }, /spaces/],
    [{ provider: "no-such-one", key: "x1" }, /no provider named "no-such-one"/],
    [{ provider: "github-copilot", key: "x2" }, /signs in another way.*command line/],
  ] as const) {
    const bad = await o.api("POST", "/api/opencode/login", body);
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.match(bad.body.error, why);
    assert.ok(!bad.body.error.includes(String(body.key) || "\u0000"), "the key is not repeated");
  }
  assert.equal(told, 1, "a refused login changes nothing");

  const out = await o.api("POST", "/api/opencode/logout", { provider: "opencode-go" });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual([out.body.loggedIn, out.body.defaultModel], [false, "opencode/big-pickle"]);
  assert.equal(told, 2);
  assert.deepEqual(filesHolding(o.store.root, KEY), [], "logged out, the key is gone");
  assert.equal((await o.api("POST", "/api/opencode/logout", { provider: "../x" })).status, 400);
  assert.deepEqual(o.servers.pids(), {}, "no server left");
  await o.stop();

  // No OpenCode on the machine: the login is refused plainly.
  const none = await office({ bin: null });
  const r2 = await none.api("POST", "/api/opencode/login", { provider: "opencode-go", key: KEY });
  assert.equal(r2.status, 400);
  assert.match(r2.body.error, /not installed/);
  await none.stop();
});
