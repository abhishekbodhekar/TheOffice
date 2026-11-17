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
import { WebServer } from "../src/web/server.ts";
import type { Procs } from "../src/engine/proc.ts";

const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function office(step?: ConstructorParameters<typeof FakeRuntime>[0]) {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-web-")));
  store.init();
  const rt = new FakeRuntime(step);
  let web!: WebServer;
  const engine = new Engine(store, rt, { procs: noProcs, pollMs: 10, onEvent: (id, ev) => web.onRecord(id, ev) });
  web = new WebServer(store, engine, { port: 0 });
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
  const michael = (await o.api("POST", "/api/employees", { name: "Michael", role: "Floor manager", isFloorManager: true })).body;
  assert.equal((await o.api("POST", "/api/employees", { name: "M2", role: "r", isFloorManager: true })).status, 400);
  const pam = (await o.api("POST", "/api/employees", { name: "Pam", role: "Writer", reportsTo: michael.id, model: "haiku" })).body;
  assert.equal(pam.reportsTo, michael.id);
  assert.equal((await o.api("PATCH", `/api/employees/${michael.id}`, { reportsTo: pam.id })).status, 400, "no circles");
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
  assert.equal((await o.api("POST", "/api/password", { current: "wrong", next: "another long one" })).status, 403);
  o.web.auth.unlock();
  assert.equal((await o.api("POST", "/api/password", { current: "correct horse", next: "another long one" })).status, 200);
  assert.equal((await o.api("GET", "/api/floor")).status, 401, "a new password ends every login session");
  assert.ok((await (await fetch(o.base + "/")).text()).includes("The Office"));
  await o.stop();
});
