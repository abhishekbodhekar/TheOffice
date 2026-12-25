// The web server's routes, against a real server on a free port with the fake runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { WebServer, type WebOptions } from "../src/web/server.ts";
import { fileURLToPath } from "node:url";
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function office(step?: ConstructorParameters<typeof FakeRuntime>[0], opts: WebOptions = {}) {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-web-")));
  store.init();
  const rt = new FakeRuntime(step);
  let web!: WebServer;
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10, onEvent: (id, ev) => web.onRecord(id, ev) });
  web = new WebServer(store, engine, { port: 0, outsideCheckMs: 40, ...opts });
  web.auth.setOwner("abhi", "correct horse");
  const at = await web.listen();
  const base = `http://127.0.0.1:${at.port}`;
  let cookie = "";
  const api = async (method: string, p: string, body?: unknown, raw?: Buffer) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(method === "GET" ? {} : { "x-office": "1" }), ...(cookie ? { cookie } : {}), ...(raw ? {} : { "content-type": "application/json" }) },
      body: raw ? new Uint8Array(raw) : body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, body: type.includes("json") ? await res.json() as any : await res.text(), headers: res.headers };
  };
  const login = () => api("POST", "/api/login", { username: "abhi", password: "correct horse" });
  engine.start();
  return { store, rt, engine, web, api, login, base, cookieOf: () => cookie, stop: async () => { await engine.stop(); await web.close(); } };
}

test("login: nothing without it, a wrong password is refused, five lock it, logout ends it", async () => {
  const o = await office();
  assert.equal((await o.api("GET", "/api/floor")).status, 401);
  assert.equal((await o.api("GET", "/api/me")).body.loggedIn, false);
  for (let i = 0; i < 4; i++) assert.equal((await o.api("POST", "/api/login", { username: "abhi", password: "nope" })).status, 401);
  assert.equal((await o.api("POST", "/api/login", { username: "abhi", password: "nope" })).status, 429);
  assert.equal((await o.login()).status, 429, "locked even for the right password");
  o.web.auth.unlock();
  assert.equal((await o.login()).status, 200);
  assert.equal((await o.api("GET", "/api/floor")).status, 200);
  const res = await fetch(`${o.base}/api/employees`, { method: "POST", headers: { cookie: o.cookieOf(), "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 403, "a request without the X-Office header is refused");
  await o.api("POST", "/api/logout");
  assert.equal((await o.api("GET", "/api/floor")).status, 401);
  const auth = fs.readFileSync(o.store.p("auth.json"), "utf8");
  assert.ok(!auth.includes("correct horse"), "the password is not stored");
  await o.stop();
});

test("the owner creates and shapes the team, talks to an employee with a file, and sees the whole conversation live", async () => {
  const o = await office(async (req, emit) => {
    emit({ type: "tool_use", id: "u1", name: "Read", input: { file_path: "uploads/x" } });
    emit({ type: "tool_result", id: "u1", content: "ok", isError: false });
    emit({ type: "text", text: `Hello from ${req.employeeId}` });
  });
  await o.login();
  // Michael, the floor manager, comes with the office: one of him, fixed but for his model.
  const michael = o.store.ensureFloorManager();
  assert.equal(michael.id, "michael");
  assert.equal(o.store.ensureFloorManager().id, "michael", "asked twice, still one");
  assert.ok(michael.instructions.length > 200 && michael.role.startsWith("Floor manager"));
  assert.equal((await o.api("POST", "/api/employees", { name: "M2", role: "r", isFloorManager: true })).status, 400);
  assert.equal((await o.api("PATCH", "/api/employees/michael", { model: "opus" })).body.model, "opus");
  for (const change of [{ name: "Mike" }, { role: "x" }, { instructions: "x" }, { reportsTo: "owner" }, { project: null }, { status: "archived" }]) {
    assert.equal((await o.api("PATCH", "/api/employees/michael", change)).status, 400, JSON.stringify(change));
  }
  assert.equal((await o.api("DELETE", "/api/employees/michael")).status, 400);
  assert.equal(o.store.employee("michael")!.name, "Michael");
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "Writer", reportsTo: michael.id, model: "haiku" })).body;
  assert.equal(pam.reportsTo, michael.id);
  const kev = (await o.api("POST", "/api/employees", { name: "Kevin", role: "r", reportsTo: pam.id })).body;
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { reportsTo: kev.id })).status, 400, "no circles");
  assert.equal((await o.api("DELETE", `/api/employees/${kev.id}`)).status, 200);
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { role: "Senior writer" })).body.role, "Senior writer");

  const live: any[] = [];
  const ws = new WebSocket(`${o.base.replace("http", "ws")}/ws`, { headers: { cookie: o.cookieOf() } });
  ws.on("message", (d) => live.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  const refused = new WebSocket(`${o.base.replace("http", "ws")}/ws`);
  assert.equal(await new Promise((r) => { refused.once("error", () => r("refused")); refused.once("open", () => r("open")); }), "refused");

  const up = await o.api("POST", `/api/employees/${pam.id}/upload?message=m-abc123&name=${encodeURIComponent("../brief.pdf")}`, undefined, Buffer.from("%PDF-1.4"));
  assert.equal(up.body.path, "uploads/m-abc123/brief.pdf");
  assert.equal((await o.api("POST", `/api/employees/${pam.id}/say`, { id: "m-abc123", text: "x", attachments: [{ ...up.body, path: "uploads/m-other/x" }] })).status, 400);
  assert.equal((await o.api("POST", `/api/employees/${pam.id}/say`, { id: "m-abc123", text: "Read the brief.", attachments: [up.body] })).status, 200);
  while (o.store.state(pam.id).turns < 1) await sleep(10);
  await sleep(30);

  const rec = (await o.api("GET", `/api/employees/${pam.id}/record`)).body;
  assert.deepEqual(rec.events.map((e: any) => e.type), ["wake", "turn_started", "tool_use", "tool_result", "text", "turn_ended"]);
  assert.equal(rec.events[0].attachments[0].name, "brief.pdf");
  assert.equal(rec.current, true);
  const paged = (await o.api("GET", `/api/employees/${pam.id}/record?limit=2&before=4`)).body;
  assert.deepEqual(paged.events.map((e: any) => e.type), ["tool_use", "tool_result"]);
  assert.equal(paged.start, 2);
  const mine = live.filter((m) => m.type === "record" && m.employee === pam.id).map((m) => m.event.type);
  assert.deepEqual(mine, ["wake", "turn_started", "tool_use", "tool_result", "text", "turn_ended"], "the same events arrived live, in order");
  assert.ok(live.some((m) => m.type === "changed"));

  // A change made by another program on the same data folder (the `office` command) reaches the page too.
  assert.equal(live.some((m) => m.type === "changed" && m.event === "outside"), false, "the server's own lines are not taken for outside ones");
  new Store(o.store.root).log("settings-changed", { by: "owner", permissions: "auto" });
  for (let i = 0; i < 100 && !live.some((m) => m.type === "changed" && m.event === "outside"); i++) await sleep(20);
  assert.ok(live.some((m) => m.type === "changed" && m.event === "outside"), "the outside change was announced");

  const floor = (await o.api("GET", "/api/floor")).body;
  const p = floor.employees.find((e: any) => e.id === pam.id);
  assert.equal(p.live, "idle");
  assert.equal(p.turns, 1);
  assert.equal(p.contextWindow, 200000);
  const feed = (await o.api("GET", "/api/feed")).body.messages;
  assert.equal(feed[0].toName, "Michael", "the manager was told of the owner's direct word");

  const file = await o.api("GET", `/api/file?path=${encodeURIComponent(`employees/${pam.id}/uploads/m-abc123/brief.pdf`)}`);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "application/pdf");
  const named = (await o.api("GET", `/api/file-exists?employee=${pam.id}&path=${encodeURIComponent("uploads/m-abc123/brief.pdf")}`)).body;
  assert.deepEqual(named, { exists: true, path: `employees/${pam.id}/uploads/m-abc123/brief.pdf` });
  assert.equal((await o.api("GET", `/api/file-exists?employee=${pam.id}&path=nothing.txt`)).body.exists, false);
  for (const bad of ["auth.json", "../../etc/passwd", "/etc/passwd", "office.json", `employees/${pam.id}/../../auth.json`]) {
    assert.notEqual((await o.api("GET", `/api/file?path=${encodeURIComponent(bad)}`)).status, 200, bad);
  }
  ws.close();
  await o.stop();
});

test("what waits on the owner: a hire request, a question and a permission question, each answered from the browser", async () => {
  let asked: unknown;
  const o = await office(async (req) => {
    const tool = (n: string) => req.tools.find((t) => t.name === n)!;
    if (/hire/.test(req.prompt)) await tool("request_hire").run({ role: "Tester", reason: "Nobody tests.", name: "Dwight" });
    else if (/which colour/.test(req.prompt)) await tool("ask_owner").run({ question: "Which colour?", choices: "red | blue" });
    else if (/docker/.test(req.prompt)) asked = await req.askPermission("Bash", { command: "docker ps" }, req.signal);
  });
  await o.login();
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "Lead" })).body;
  const say = (text: string) => o.api("POST", `/api/employees/${pam.id}/say`, { text });
  const asks = async (k: string) => { for (;;) { const a = (await o.api("GET", "/api/asks")).body; if (a[k].length) return a[k][0]; await sleep(15); } };

  await say("file a hire request");
  const hire = await asks("hires");
  assert.equal(hire.fromName, "Pam");
  assert.equal((await o.api("GET", "/api/floor")).body.waitingOnOwner, 1);
  const made = (await o.api("POST", `/api/asks/hire/${hire.id}/approve`, { name: "Dwight", model: "haiku" })).body;
  assert.equal(made.reportsTo, pam.id);
  assert.equal((await o.api("POST", `/api/asks/hire/${hire.id}/approve`, {})).status, 400);

  while (o.store.state(pam.id).lock || o.store.queue(pam.id).length) await sleep(10);
  await say("ask me which colour");
  const q = await asks("asks");
  assert.deepEqual(q.choices, ["red", "blue"]);
  while (o.store.state(pam.id).lock) await sleep(10);
  assert.equal((await o.api("GET", "/api/floor")).body.employees.find((e: any) => e.id === pam.id).live, "waiting on the owner");
  assert.equal((await o.api("POST", `/api/asks/ask/${q.id}/answer`, { answer: "" })).status, 400);
  await o.api("POST", `/api/asks/ask/${q.id}/answer`, { answer: "blue" });
  while (o.store.state(pam.id).waitingOn || o.store.state(pam.id).lock || o.store.queue(pam.id).length) await sleep(10);

  await say("run docker");
  const perm = await asks("permissions");
  assert.equal(perm.rule, "Bash(docker:*)");
  await o.api("POST", `/api/asks/permission/${perm.id}/allow`, { always: true });
  while (o.store.state(pam.id).lock) await sleep(10);
  assert.deepEqual(asked, { allow: true });
  assert.deepEqual(o.store.employee(pam.id)!.allowedTools, ["Bash(docker:*)"]);
  await o.stop();
});

test("stepping in and settings: interrupt, stop, schedules, projects, settings and usage", async () => {
  const o = await office(async (req) => { if (/long/.test(req.prompt)) await new Promise<void>((r) => req.signal.addEventListener("abort", () => r())); });
  await o.login();
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "r" })).body;
  await o.api("POST", `/api/employees/${pam.id}/say`, { text: "a long job" });
  while (!o.store.state(pam.id).lock) await sleep(10);
  assert.equal((await o.api("GET", "/api/floor")).body.employees[0].live, "running");
  assert.equal((await o.api("POST", `/api/employees/${pam.id}/interrupt`)).body.interrupted, true);
  while (o.store.state(pam.id).lock) await sleep(10);
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { status: "stopped" })).body.live, "stopped");
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { status: "sleeping" })).status, 400);

  assert.equal((await o.api("POST", "/api/projects", { name: "notes", plain: true })).status, 200);
  assert.equal((await o.api("POST", "/api/projects", { name: "Bad Name" })).status, 400);
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { project: "notes" })).body.project, "notes");
  assert.equal((await o.api("PATCH", `/api/employees/${pam.id}`, { project: "nope" })).status, 400);

  const s = (await o.api("POST", "/api/schedules", { employee: pam.id, everyMinutes: 60, text: "Check your team." })).body;
  assert.equal((await o.api("POST", "/api/schedules", { employee: pam.id, everyMinutes: 0, text: "x" })).status, 400);
  assert.equal((await o.api("GET", "/api/settings")).body.schedules.length, 1);
  await o.api("DELETE", `/api/schedules/${s.id}`);
  assert.equal((await o.api("GET", "/api/settings")).body.schedules.length, 0);

  assert.equal((await o.api("PUT", "/api/settings", { runSlots: 3, allowedCommands: ["git", "npm"] })).body.settings.runSlots, 3);
  assert.equal(o.store.settings().allowedCommands.length, 2);
  assert.equal((await o.api("PUT", "/api/settings", { runSlots: 0 })).status, 400);
  assert.equal((await o.api("PUT", "/api/settings", { allowedCommands: ["rm -rf /"] })).status, 400);
  assert.deepEqual((await o.api("PUT", "/api/settings", { backupMaxFileMb: 0, backupSkip: [" employees/*/tools/pg "] })).body.settings.backupSkip, ["employees/*/tools/pg"]);
  for (const bad of [["claude-home/projects/**"], ["employees/../office.json"], "employees/x", ["employees/a b"]])
    assert.equal((await o.api("PUT", "/api/settings", { backupSkip: bad })).status, 400, `refused: ${JSON.stringify(bad)}`);
  assert.equal((await o.api("POST", "/api/password", { current: "wrong", next: "another long one" })).status, 403);
  o.web.auth.unlock();
  assert.equal((await o.api("POST", "/api/password", { current: "correct horse", next: "another long one" })).status, 200);
  assert.equal((await o.api("GET", "/api/floor")).status, 401, "a new password ends every login session");
  assert.ok((await (await fetch(o.base + "/")).text()).includes("The Office"));
  await o.stop();
});

test("delete an employee, pause and resume the floor, and make, list and download a backup from the browser", async () => {
  const o = await office(async (req) => { if (/long/.test(req.prompt)) await new Promise<void>((r) => req.signal.addEventListener("abort", () => r())); });
  await o.login();
  const boss = (await o.api("POST", "/api/employees", { name: "Michael", role: "Manager" })).body;
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "Builder", reportsTo: boss.id })).body;
  const jim = (await o.api("POST", "/api/employees", { name: "Jim", role: "Builder", reportsTo: pam.id })).body;
  await o.api("POST", "/api/schedules", { employee: pam.id, everyMinutes: 60, text: "Report." });

  // Pause: a message waits; resume: it runs.
  assert.equal((await o.api("POST", "/api/floor/pause", {})).body.pause.by, "owner");
  await o.api("POST", `/api/employees/${jim.id}/say`, { text: "A short job." });
  await sleep(80);
  assert.equal(o.store.state(jim.id).turns, 0, "nothing starts while the floor is paused");
  assert.equal((await o.api("GET", "/api/floor")).body.pause.reason, "paused by the owner");
  await o.api("POST", "/api/floor/resume");
  while (o.store.state(jim.id).turns < 1) await sleep(10);

  // A plan at its usage limit: shown with whose turns wait, ended by "Try now" for that plan, and by Resume for all.
  const until = new Date(Date.now() + 60_000).toISOString();
  o.store.setPlanHold("codex", { until, reason: "the ChatGPT plan's usage limit was reached", employee: jim.id });
  const limits = (await o.api("GET", "/api/floor")).body.limits;
  assert.equal(limits.length, 1);
  assert.equal(limits[0].engine, "codex");
  assert.equal(limits[0].who, "Codex employees");
  assert.equal(limits[0].until, until);
  assert.equal((await o.api("POST", "/api/floor/lift", { engine: "gpt" })).status, 400);
  assert.deepEqual((await o.api("POST", "/api/floor/lift", { engine: "codex" })).body.limits, []);
  o.store.setPlanHold("claude", { until, reason: "the Claude plan's usage limit was reached", employee: jim.id });
  o.store.setPlanHold("codex", { until, reason: "the ChatGPT plan's usage limit was reached", employee: jim.id });
  assert.deepEqual((await o.api("POST", "/api/floor/resume")).body.limits, []);
  assert.deepEqual(o.store.planHolds(), {});

  // Delete Pam in the middle of a turn: the turn ends, her folder goes, Jim now reports to Michael.
  await o.api("POST", `/api/employees/${pam.id}/say`, { text: "A long job." });
  while (!o.store.state(pam.id).lock) await sleep(10);
  const del = await o.api("DELETE", `/api/employees/${pam.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, pam.id);
  assert.ok(!fs.existsSync(o.store.employeeDir(pam.id)));
  assert.equal(o.store.employee(pam.id), undefined);
  assert.equal(o.store.employee(jim.id)!.reportsTo, boss.id);
  assert.equal(o.store.schedules().length, 0);
  assert.equal((await o.api("DELETE", `/api/employees/${pam.id}`)).status, 404);
  await sleep(50);
  assert.ok(!fs.existsSync(o.store.employeeDir(pam.id)), "an ended turn does not bring the folder back");

  // Backup now, list, download.
  const made = (await o.api("POST", "/api/backups", {})).body;
  assert.match(made.name, /^office-.*\.tar\.gz$/);
  assert.equal(made.counts.employees, 2);
  const list = (await o.api("GET", "/api/backups")).body.backups;
  assert.equal(list.length, 1);
  assert.deepEqual(made.skipped, []);
  assert.deepEqual(list[0].skipped, { count: 0, bytes: 0, largest: [] }, "the list says what each backup left out");
  const got = await fetch(`${o.base}/api/backups/${made.name}`, { headers: { cookie: o.cookieOf() } });
  assert.equal(got.status, 200);
  assert.equal((await got.arrayBuffer()).byteLength, made.bytes);
  assert.equal((await o.api("GET", "/api/backups/..%2Fauth.json")).status, 404);
  assert.equal((await o.api("DELETE", `/api/backups/${made.name}`)).status, 200);
  assert.deepEqual(fs.readdirSync(o.store.p("backups")), [], "its summary goes with it");

  // Mail to the owner counts as waiting until it is seen.
  const { sendMessage } = await import("../src/engine/mail.ts");
  const sent = sendMessage(o.store, jim.id, { to: "owner", type: "inform", subject: "Done", body: "It is done.", work: "job" });
  assert.ok(sent.ok, JSON.stringify(sent));
  assert.equal((await o.api("GET", "/api/floor")).body.waitingOnOwner, 1);
  await o.api("POST", "/api/mail/seen");
  assert.equal((await o.api("GET", "/api/floor")).body.waitingOnOwner, 0);
  await o.stop();
});

test("permissions per employee: its own level, changed mid-way, and back to the office setting", async () => {
  const o = await office();
  await o.login();
  const made = (await o.api("POST", "/api/employees", { name: "Asha", role: "Builder" })).body;
  const level = async () => {
    const before = o.rt.calls.length;
    await o.api("POST", `/api/employees/${made.id}/say`, { text: "go" });
    for (let i = 0; i < 200 && o.rt.calls.length === before; i++) await sleep(10);
    return o.rt.calls.at(-1)!.permissions;
  };
  assert.equal(await level(), "ask", "the office setting");
  assert.equal((await o.api("PATCH", `/api/employees/${made.id}`, { permissions: "auto" })).status, 200);
  assert.equal(await level(), "auto", "its own level from the next turn");
  assert.equal((await o.api("PATCH", `/api/employees/${made.id}`, { permissions: "nonsense" })).status, 400);
  await o.api("PATCH", `/api/employees/${made.id}`, { permissions: "office" });
  assert.equal(o.store.employee(made.id)!.permissions, undefined);
  assert.equal(await level(), "ask");
  o.store.ensureFloorManager();
  assert.equal((await o.api("PATCH", "/api/employees/michael", { permissions: "all" })).status, 200, "the floor manager's level can be changed");
  await o.stop();
});

test("hardening: a bad address, an unreadable file, an SVG, a climbing session id and a stranger's wrong passwords", async () => {
  const o = await office();
  // A request line that is not an address must not end the server.
  const net = await import("node:net");
  const raw = (text: string) => new Promise<string>((resolve) => {
    const s = net.connect(Number(new URL(o.base).port), "127.0.0.1", () => s.write(text));
    let out = "";
    s.on("data", (d) => (out += d)).on("close", () => resolve(out)).on("error", () => resolve(out));
    setTimeout(() => s.destroy(), 500);
  });
  assert.match(await raw("GET // HTTP/1.1\r\nHost: x\r\n\r\n"), /^HTTP\/1\.1 400/);
  assert.match(await raw("GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"), /^HTTP\/1\.1 400/);
  // The owner's name is not told to someone who is not logged in.
  assert.equal((await o.api("GET", "/api/me")).body.username, "");
  // Wrong passwords from one address lock that address, not the owner's.
  for (let i = 0; i < 5; i++) await fetch(`${o.base}/api/login`, { method: "POST", headers: { "x-office": "1", "content-type": "application/json", "x-forwarded-for": "203.0.113.9" }, body: JSON.stringify({ username: "abhi", password: "nope" }) });
  const stranger = await fetch(`${o.base}/api/login`, { method: "POST", headers: { "x-office": "1", "content-type": "application/json", "x-forwarded-for": "203.0.113.9" }, body: JSON.stringify({ username: "abhi", password: "correct horse" }) });
  assert.equal(stranger.status, 429);
  assert.equal((await o.login()).status, 200, "the owner, from another address, still gets in");
  assert.equal((await o.api("GET", "/api/me")).body.username, "abhi");

  const pam = o.store.addEmployee({ name: "Pam", role: "Builder", runtime: "sdk" });
  const dir = o.store.employeeDir(pam.id);
  // An SVG can carry script: it is downloaded, never shown, and every file answer is sandboxed.
  fs.writeFileSync(path.join(dir, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  const svg = await o.api("GET", `/api/file?path=${encodeURIComponent(`employees/${pam.id}/logo.svg`)}`);
  assert.match(svg.headers.get("content-disposition") ?? "", /^attachment/);
  assert.match(svg.headers.get("content-security-policy") ?? "", /sandbox/);
  // A file that cannot be opened is an error answer, and the server carries on.
  fs.writeFileSync(path.join(dir, "locked.txt"), "x");
  fs.chmodSync(path.join(dir, "locked.txt"), 0o000);
  if (process.getuid?.() !== 0) assert.equal((await o.api("GET", `/api/file?path=${encodeURIComponent(`employees/${pam.id}/locked.txt`)}`)).status, 403);
  // A session id cannot climb out of the employee's record folder.
  assert.equal((await o.api("GET", `/api/employees/${pam.id}/record?session=${encodeURIComponent("../../../log")}`)).status, 400);
  // A damaged message file does not break the pages that list messages.
  fs.mkdirSync(o.store.p("messages"), { recursive: true });
  fs.writeFileSync(o.store.p("messages", "m-broken.json"), "{ not json");
  assert.equal((await o.api("GET", "/api/feed")).status, 200);
  assert.equal((await o.api("GET", "/api/floor")).status, 200);
  await o.stop();
});

test("Codex from the browser: hire on Codex, its engine fixed after, the models it offers, and whether the office's Codex is ready", async () => {
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
  fs.chmodSync(fake, 0o755);
  let problem: string | null = null;
  const o = await office(undefined, { codex: { bin: () => fake, sandbox: () => problem } });
  await o.login();

  // Not logged in yet: the status says so and gives the command to run.
  let st = (await o.api("GET", "/api/codex")).body;
  assert.deepEqual([st.installed, st.version, st.loggedIn, st.plan, st.sandbox, st.problem], [true, "0.0.1-fake", false, null, null, null]);
  assert.equal(st.loginCommand, `CODEX_HOME=${o.store.codexHome()} ${fake} login --device-auth`);
  fs.writeFileSync(path.join(o.store.codexHome(), "auth.json"), "{}");
  problem = "no bubblewrap";
  st = (await o.api("GET", "/api/codex")).body;
  assert.deepEqual([st.loggedIn, st.plan, st.sandbox], [true, "plus", "no bubblewrap"]);
  assert.ok(!JSON.stringify(st).includes("@"), "the login's email is never shown");

  // The models: hidden ones left out, Codex's default first.
  const models = (await o.api("GET", "/api/codex/models")).body;
  assert.deepEqual(models.models.map((m: any) => [m.model, m.isDefault]), [["gpt-fake-big", true], ["gpt-fake-small", false]]);

  // Hire on Codex: as a terminal when asked, else in the background; no Claude token needed either way.
  const r = await o.api("POST", "/api/employees", { name: "Oscar", role: "Accountant", engine: "codex", model: "gpt-fake-small", runtime: "terminal" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.engine, r.body.runtime, r.body.model], ["codex", "terminal", "gpt-fake-small"]);
  assert.equal((await o.api("POST", "/api/employees", { name: "Bob", role: "r", engine: "codex" })).body.runtime, "sdk");
  assert.equal((await o.api("POST", "/api/employees", { name: "X", role: "r", engine: "gpt" })).status, 400);
  assert.equal((await o.api("POST", "/api/employees", { name: "Nora", role: "r", engine: "codex" })).body.model, "", "no model: Codex's own default");

  // The engine is fixed after hire, both ways; naming the same one is fine; a Codex employee switches between terminal and background.
  const id = r.body.id;
  const toClaude = await o.api("PATCH", `/api/employees/${id}`, { engine: "claude" });
  assert.equal(toClaude.status, 400);
  assert.match(toClaude.body.error, /set at hire/);
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { engine: "codex", model: "gpt-fake-big" })).status, 200);
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { runtime: "sdk" })).body.runtime, "sdk", "no Claude token needed");
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { runtime: "terminal" })).body.runtime, "terminal");
  assert.equal((await o.api("PATCH", `/api/employees/${id}`, { runtime: "pty" })).status, 400);
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "r" })).body;
  assert.equal(pam.engine, undefined);
  assert.match((await o.api("PATCH", `/api/employees/${pam.id}`, { engine: "codex" })).body.error, /set at hire/);

  // Hired outside the page with no runtime named: in the background.
  assert.equal(o.store.addEmployee({ name: "Cli", role: "r", engine: "codex" }).runtime, "sdk");
  assert.equal(o.store.addEmployee({ name: "Cli2", role: "r", engine: "codex", runtime: "terminal" }).runtime, "terminal");
  await o.stop();
});

test("the owner logs the office in to Codex from the browser with a one-time code, and can log it out", async () => {
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
  fs.chmodSync(fake, 0o755);
  const o = await office(undefined, { codex: { bin: () => fake, sandbox: () => null } });
  await o.login();
  const home = o.store.codexHome();
  const until = async (ok: (v: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const v = (await o.api("GET", "/api/codex/login")).body;
      if (ok(v)) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the sign-in did not settle");
  };
  assert.equal((await o.api("GET", "/api/codex/login")).body.state, "idle");

  // Waiting: the page gets the link and the code; asking again gives the same sign-in, not a second one.
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "fake-login-wait"), "");
  const w = (await o.api("POST", "/api/codex/login")).body;
  assert.deepEqual([w.state, w.url, w.code, w.error], ["waiting", "https://auth.example.com/codex/device", "ABCD-12345", null]);
  assert.ok(Date.parse(w.until) > Date.now());
  assert.equal((await o.api("POST", "/api/codex/login")).body.until, w.until);

  // Cancelled: no code left, and not logged in.
  const c = (await o.api("DELETE", "/api/codex/login")).body;
  assert.deepEqual([c.state, c.code], ["failed", null]);
  assert.equal((await o.api("GET", "/api/codex")).body.loggedIn, false);

  // Refused at OpenAI: the page says it failed.
  fs.writeFileSync(path.join(home, "fake-login-wait"), "fail");
  await o.api("POST", "/api/codex/login");
  assert.equal((await until((v) => v.state !== "waiting")).error, "denied");

  // The owner enters the code: the office is logged in.
  fs.writeFileSync(path.join(home, "fake-login-wait"), "");
  await o.api("POST", "/api/codex/login");
  fs.rmSync(path.join(home, "fake-login-wait"));
  assert.equal((await until((v) => v.state !== "waiting")).state, "done");
  assert.equal((await o.api("GET", "/api/codex")).body.loggedIn, true);

  // Log out.
  const out = await o.api("POST", "/api/codex/logout");
  assert.equal(out.status, 200);
  assert.equal(out.body.loggedIn, false);
  assert.ok(!fs.existsSync(path.join(home, "auth.json")));

  // Not installed: a clear error, no crash.
  const none = await office(undefined, { codex: { bin: () => null, sandbox: () => null } });
  await none.login();
  const r = await none.api("POST", "/api/codex/login");
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not installed/);
  await none.stop();
  await o.stop();
});

test("engines: Settings sees tested, in use and newer; an install runs in the background, and a failed one is shown", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "office-web-eng-"));
  // A stand-in npm: Codex installs (its program says the version asked for); OpenCode fails.
  const npm = path.join(d, "fake-npm");
  fs.writeFileSync(npm, `#!/bin/sh
spec=""; for a in "$@"; do spec="$a"; done
pkg="\${spec%@*}"; version="\${spec##*@}"
case "$pkg" in opencode-ai) echo "E404 not today" >&2; exit 1 ;; esac
mkdir -p node_modules/.bin
printf '#!/bin/sh\\necho "codex-cli %s"\\n' "$version" > node_modules/.bin/codex
chmod 755 node_modules/.bin/codex
`, { mode: 0o755 });
  const fetchStub = async (url: string) => ({ ok: true, json: async () => ({ version: url.includes("codex") ? "0.999.0" : "0.0.1" }) });
  const saved = process.env.OFFICE_OPENCODE;
  process.env.OFFICE_OPENCODE = path.join(d, "no-opencode");
  const o = await office(undefined, { engines: { root: path.join(d, "engines"), npm, fetch: fetchStub } });
  try {
    assert.equal((await o.api("GET", "/api/engines")).status, 401);
    await o.login();
    const first = await o.api("GET", "/api/engines");
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.engines.map((r: any) => r.engine), ["claude", "codex", "opencode"]);
    assert.equal(first.body.engines[0].from, "bundled");
    assert.equal(first.body.engines[2].program, null);
    assert.equal((await o.api("POST", "/api/engines/nope/install")).status, 400);

    assert.deepEqual((await o.api("POST", "/api/engines/codex/install")).body, { started: true });
    let codex: any;
    for (let i = 0; i < 100 && !codex?.installed; i++) { await sleep(50); codex = (await o.api("GET", "/api/engines")).body.engines[1]; }
    assert.equal(codex.installed, true);
    assert.equal(codex.from, "office");
    assert.equal(codex.newer, "0.999.0");

    await o.api("POST", "/api/engines/opencode/install");
    let errors: any = {};
    for (let i = 0; i < 100 && !errors.opencode; i++) { await sleep(50); errors = (await o.api("GET", "/api/engines")).body.errors; }
    assert.match(errors.opencode, /npm ended with 1: E404 not today/);
    const log = fs.readFileSync(o.store.p("log.jsonl"), "utf8");
    assert.match(log, /"event":"engine-installed","engine":"codex"/);
    assert.match(log, /"event":"engine-install-failed","engine":"opencode"/);
  } finally {
    await o.stop();
    if (saved === undefined) delete process.env.OFFICE_OPENCODE; else process.env.OFFICE_OPENCODE = saved;
    fs.rmSync(d, { recursive: true, force: true });
  }
});
