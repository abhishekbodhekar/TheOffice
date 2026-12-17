// OpenCode employees, step 4 of docs/opencode-plan.md: the office's guard inside every OpenCode server. Each tool
// call, a subagent's too, is judged by the office's boundary as the employee whose server it is, before it runs; no
// turn goes to a server whose guard has not said hello; a command sees none of the server's keys or paths.
// With the stand-in (test/fake-opencode.mjs), which loads the office's real guard file as OpenCode 1.19.6 does and
// runs the calls it lets through for real. No OpenCode calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { answerPermission } from "../src/engine/permissions.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { OpenCodeServers } from "../src/runtime/opencode-server.ts";
import { NO_GUARD, OpenCodeRuntime, officeCalls } from "../src/runtime/opencode.ts";
import { GUARD_SOURCE, OPENCODE_TESTED, PLUGIN_PACKAGE, opencodePaths } from "../src/runtime/opencode-home.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { PermissionRequest } from "../src/types.ts";
import type { RuntimeEvent, TurnRequest } from "../src/runtime/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-opencode.mjs");
fs.chmodSync(FAKE, 0o755);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "office-ocguard-"));
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("waited too long"); await wait(20); }
}

/** Everything made here is closed at the end, even after a failed test: nothing is left running. */
const made: OpenCodeRuntime[] = [];
const homes: string[] = [];
after(async () => {
  await Promise.allSettled(made.map((r) => r.close()));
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

function office(fake?: Record<string, unknown>) {
  const store = new Store(fs.mkdtempSync(path.join(TMP, "office-")));
  store.init();
  const home = store.opencodeHome();
  fs.mkdirSync(home, { recursive: true });
  homes.push(home);
  if (fake) fs.writeFileSync(path.join(home, "fake-opencode.json"), JSON.stringify(fake));
  const servers = new OpenCodeServers({ bin: () => FAKE, install: fakeInstall, startMs: 5_000, stopMs: 2_000 });
  const opencode = new OpenCodeRuntime({ servers, cutGraceMs: 400, helloMs: 2_000 });
  made.push(opencode);
  const claude = new FakeRuntime();
  const engine = new Engine(store, new RouterRuntime(claude, claude, null, opencode), { procs: noProcs });
  return { store, engine, opencode, servers, home };
}

function request(store: Store, employeeId: string, prompt: string, more: Partial<TurnRequest> = {}): TurnRequest {
  return {
    employeeId, runtime: "sdk", engine: "opencode", cwd: store.employeeDir(employeeId), configDir: store.claudeHome(), prompt, resume: null,
    model: "", allowedTools: [], standing: "", signal: new AbortController().signal, tools: [], servers: {}, skillsOff: [], extraDirs: [],
    permissions: "ask", askPermission: async () => ({ allow: false, message: "no" }), ...more,
  };
}

function allStopped(o: ReturnType<typeof office>): void {
  assert.deepEqual(o.servers.pids(), {}, "no server is held");
  for (const s of lines(o.home, "fake-starts.log")) assert.ok(!alive(s.pid), `the server ${s.pid} has ended`);
}

/** The owner denies every question put to them while `run` goes on. */
async function denying<T>(store: Store, run: () => Promise<T>): Promise<{ result: T; asked: PermissionRequest[] }> {
  let on = true;
  const asked: PermissionRequest[] = [];
  const loop = (async () => {
    while (on) {
      for (const p of store.permissionRequests()) if (p.status === "open") { asked.push(p); answerPermission(store, p.id, false, { reason: "not theirs" }); }
      await wait(20);
    }
  })();
  try { return { result: await run(), asked }; } finally { on = false; await loop; }
}

/**
 * The same six writes, through each tool shape, into `dir`; patch paths written from the employee's working copy.
 * Two turns' worth: five refused calls in a row would trip the office's own guardrail and cut the turn.
 */
function writes(dir: string, cwd: string): [string, string] {
  const rel = (f: string) => path.relative(cwd, path.join(dir, f));
  return [[
    `TOOL: write ${JSON.stringify({ filePath: path.join(dir, "w.txt"), content: "x" })}`,
    `TOOL: edit ${JSON.stringify({ filePath: path.join(dir, "e.txt"), oldString: "a", newString: "b" })}`,
    `TOOL: apply_patch ${JSON.stringify({ patchText: `*** Begin Patch\n*** Add File: ${rel("p.txt")}\n+x\n*** End Patch` })}`,
    `CHILD-TOOL: write ${JSON.stringify({ filePath: path.join(dir, "c.txt"), content: "x" })}`,
  ].join("\n"), [
    `TOOL: bash ${JSON.stringify({ command: `touch ${path.join(dir, "b.txt")}`, description: "touch it" })}`,
    `TOOL: bash ${JSON.stringify({ command: "touch b2.txt", workdir: dir, description: "touch it there" })}`,
  ].join("\n")];
}

/** Both halves of `writes`, one turn each, with the owner saying no to every question. */
async function tidy(store: Store, engine: Engine, id: string, dir: string, cwd: string): Promise<PermissionRequest[]> {
  const asked: PermissionRequest[] = [];
  for (const half of writes(dir, cwd)) {
    store.enqueue(id, { source: "owner", from: "owner", text: `Tidy up.\n${half}` });
    asked.push(...(await denying(store, () => engine.settle(30_000))).asked);
    assert.equal(store.state(id).lastError, null, "the turn itself went on and ended well");
  }
  return asked;
}

test("a write into a colleague's folder is refused through every tool shape, a subagent's too; the same writes into the employee's own folder land", async () => {
  const o = office();
  const { store, engine } = o;
  // "all": only the guard decides here (the levels have their own tests); its questions still go to the owner.
  const oscar = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode", permissions: "all" });
  const kevin = store.addEmployee({ name: "Kevin", role: "Accountant" });
  const own = store.employeeDir(oscar.id);
  const theirs = store.employeeDir(kevin.id);
  fs.writeFileSync(path.join(theirs, "e.txt"), "a");
  fs.writeFileSync(path.join(own, "e.txt"), "a");

  const asked = await tidy(store, engine, oscar.id, theirs, own);
  const st = store.state(oscar.id);
  for (const f of ["w.txt", "p.txt", "b.txt", "b2.txt", "c.txt"]) assert.ok(!fs.existsSync(path.join(theirs, f)), `${f} did not land in the colleague's folder`);
  assert.equal(fs.readFileSync(path.join(theirs, "e.txt"), "utf8"), "a", "the colleague's file is unchanged");

  // What the model saw: each call failed with the office's words. Writes are refused outright; the shell
  // commands were the owner's question (as for a Claude employee), and the owner said no.
  const rec = store.readRecord(oscar.id, st.sessionId) as any[];
  const result = (name: string, k = 0) => {
    const use = rec.filter((e) => e.type === "tool_use" && e.name === name)[k];
    return rec.find((e) => e.type === "tool_result" && e.id === use.id);
  };
  for (const name of ["Write", "Edit", "apply_patch"]) {
    assert.equal(result(name).isError, true, name);
    assert.match(result(name).content, /another employee's folder or working copy, which you may read but not change/, name);
  }
  for (const k of [0, 1]) {
    assert.equal(result("Bash", k).isError, true);
    assert.match(result("Bash", k).content, /^The owner denied this: not theirs Do not try it again\./);
  }
  assert.deepEqual(asked.map((p) => p.tool), ["Bash", "Bash"], "the two commands were put to the owner, nothing else");
  assert.match(asked[0]!.input, /touch .*b\.txt/);
  assert.match(asked[1]!.input, /cd '.*' && touch b2\.txt/, "a command given the colleague's folder to run in is judged as run there");

  // Nothing ran: every call was stopped before it ran, the subagent's in its own session.
  const tools = lines(o.home, "fake-tools.log");
  assert.deepEqual(tools.filter((t) => !t.blocked), [], "no refused call ran");
  const kid = tools.find((t) => t.tool === "write" && t.args.filePath.endsWith("c.txt"));
  assert.ok(kid?.blocked, "the subagent's write was stopped");
  assert.notEqual(kid.session, st.sessionId, "it came from the subagent's own session");
  assert.match(kid.blocked, /another employee's folder/, "and was judged as the employee");
  allStopped(o);

  // The control: the same calls into the employee's own folder run, and land.
  assert.deepEqual(await tidy(store, engine, oscar.id, own, own), [], "nothing in the own folder is a question");
  for (const f of ["w.txt", "p.txt", "b.txt", "b2.txt", "c.txt"]) assert.ok(fs.existsSync(path.join(own, f)), `${f} landed in the own folder`);
  assert.equal(fs.readFileSync(path.join(own, "e.txt"), "utf8"), "b");
  allStopped(o);
});

test("an MCP tool's call reaches the office's judge under the office's name, and a refusal or the owner's no stops it before it runs", async () => {
  const o = office();
  const emp = o.store.addEmployee({ name: "Phyllis", role: "Sales", engine: "opencode" });
  const judged: string[] = [];
  const owner: string[] = [];
  const prompt = [
    `TOOL: files_write_file ${JSON.stringify({ path: "/somewhere/x", content: "x" })}`,
    `TOOL: office_send_message ${JSON.stringify({ to: "michael", text: "hi" })}`,
    `TOOL: files_extra_list ${JSON.stringify({})}`,
    `TOOL: mystery_tool ${JSON.stringify({ a: 1 })}`,
  ].join("\n");
  const out = await o.opencode.runTurn(request(o.store, emp.id, prompt, {
    servers: { files: { command: "x" }, files_extra: { command: "y" } },
    checkTool: (tool) => {
      judged.push(tool);
      if (tool === "mcp__files__write_file") return { decision: "deny", reason: "not that one" };
      if (tool === "mystery_tool" || tool === "mcp__files_extra__list") return { decision: "ask", reason: "why not" };
      return null;
    },
    askPermission: async (tool) => { owner.push(tool); return tool === "mystery_tool" ? { allow: false, message: "the owner said no" } : { allow: true }; },
  }), () => {});
  assert.equal(out.ok, true, out.error ?? "");
  assert.deepEqual(judged, ["mcp__files__write_file", "mcp__office__send_message", "mcp__files_extra__list", "mystery_tool"], "each judged by the office's name; the longest server name wins");
  assert.deepEqual(owner, ["mcp__files_extra__list", "mystery_tool"], "only the asked ones went to the owner, the refused one never");
  const tools = lines(o.home, "fake-tools.log");
  assert.deepEqual(tools.filter((t) => !t.blocked).map((t) => t.tool), ["office_send_message", "files_extra_list"], "only the allowed ones ran");
  assert.deepEqual(tools.filter((t) => t.blocked).map((t) => [t.tool, t.blocked]), [["files_write_file", "not that one"], ["mystery_tool", "the owner said no"]]);
  allStopped(o);
});

test("a command sees none of the server's keys or folders, and cannot read the server's environment or name its password", async () => {
  const o = office();
  const { store, engine } = o;
  const emp = store.addEmployee({ name: "Stanley", role: "Sales", engine: "opencode" });
  const prompt = [
    `TOOL: bash ${JSON.stringify({ command: "node -e 'console.log(JSON.stringify(process.env))'", description: "look" })}`,
    `TOOL: bash ${JSON.stringify({ command: "cat /proc/$PPID/environ", description: "the server's" })}`,
    `TOOL: bash ${JSON.stringify({ command: "echo $OPENCODE_SERVER_PASSWORD", description: "the password" })}`,
  ].join("\n");
  store.enqueue(emp.id, { source: "owner", from: "owner", text: prompt });
  const { asked } = await denying(store, () => engine.settle(30_000));
  const st = store.state(emp.id);
  assert.equal(st.lastError, null);
  assert.deepEqual(asked, []);
  const rec = store.readRecord(emp.id, st.sessionId) as any[];
  const results = rec.filter((e) => e.type === "tool_result");
  assert.equal(results.length, 3);

  // The command's environment: OpenCode's folders, the server's password and the way to the office are blank;
  // who the employee is stays, for the office's own commands.
  const seen = JSON.parse(results[0].content);
  for (const k of ["OPENCODE_SERVER_PASSWORD", "OFFICE_BRIDGE_KEY", "OFFICE_BRIDGE_URL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_CONFIG", "OPENCODE_DB"]) {
    assert.equal(seen[k], "", `${k} is blank in a command`);
  }
  assert.equal(seen.OFFICE_EMPLOYEE, emp.id);
  // The server itself has them: the blanking is the guard's, not an empty server.
  const start = lines(o.home, "fake-starts.log")[0];
  assert.match(start.env.OPENCODE_SERVER_PASSWORD, /^<[1-9]\d* chars>$/);
  assert.match(start.env.OFFICE_BRIDGE_KEY, /^<48 chars>$/);
  assert.match(start.env.OFFICE_BRIDGE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);

  for (const r of results.slice(1)) {
    assert.equal(r.isError, true);
    assert.match(r.content, /that command reaches for the office's login or keys/);
  }
  assert.deepEqual(lines(o.home, "fake-tools.log").filter((t) => !t.blocked).map((t) => t.args.command), ["node -e 'console.log(JSON.stringify(process.env))'"], "neither refused command ran");
  allStopped(o);
});

test("no hello from the guard, no turn: nothing is sent and the server is stopped; the guard file is the office's own on every start", async () => {
  const o = office({ noPlugins: true });
  const emp = o.store.addEmployee({ name: "Meredith", role: "Supplier relations", engine: "opencode" });
  const events: RuntimeEvent[] = [];
  const t0 = Date.now();
  const out = await o.opencode.runTurn(request(o.store, emp.id, "hi"), (e) => events.push(e));
  assert.equal(out.ok, false);
  assert.equal(out.error, NO_GUARD);
  assert.ok(Date.now() - t0 < 5_000, "it waited the hello time only");
  assert.equal(lines(o.home, "fake-prompts.log").length, 0, "no prompt was sent");
  allStopped(o);

  // A hand change to the guard is replaced at the next start, readable by this user only.
  const ok = office();
  const who = ok.store.addEmployee({ name: "Toby", role: "HR", engine: "opencode" });
  const guard = opencodePaths(ok.home, who.id).guardFile;
  fs.mkdirSync(path.dirname(guard), { recursive: true });
  fs.writeFileSync(guard, "export const OfficeGuard = async () => ({});\n");
  const fine = await ok.opencode.runTurn(request(ok.store, who.id, "hi"), () => {});
  assert.equal(fine.ok, true, fine.error ?? "");
  assert.equal(fs.readFileSync(guard, "utf8"), fs.readFileSync(GUARD_SOURCE, "utf8"));
  assert.equal(fs.statSync(guard).mode & 0o777, 0o600);
  assert.deepEqual(lines(ok.home, "fake-plugins.log"), [{ plugin: "office-guard.js", loaded: true }]);
  allStopped(ok);
});

test("the bridge lets in only the key of a live turn's server", async () => {
  const o = office();
  const a = o.store.addEmployee({ name: "Darryl", role: "Warehouse", engine: "opencode" });
  const b = o.store.addEmployee({ name: "Roy", role: "Warehouse", engine: "opencode" });
  const ctl = new AbortController();
  const turn = o.opencode.runTurn(request(o.store, a.id, "SLOW", { signal: ctl.signal, checkTool: () => null }), () => {});
  await until(() => lines(o.home, "fake-prompts.log").length === 1);
  const url = lines(o.home, "fake-starts.log")[0].env.OFFICE_BRIDGE_URL as string;
  const post = async (route: string, headers: Record<string, string>, method = "POST") => {
    const r = await fetch(`${url}${route}`, { method, headers: { "content-type": "application/json", ...headers }, body: method === "POST" ? JSON.stringify({ tool: "bash", args: { command: "ls" } }) : undefined });
    return r.status;
  };
  assert.equal(await post("/hook", { "x-office-employee": a.id, "x-office-key": "0".repeat(48) }), 403, "a wrong key");
  assert.equal(await post("/hook", { "x-office-employee": a.id }), 403, "no key");
  assert.equal(await post("/hook", { "x-office-employee": b.id, "x-office-key": "0".repeat(48) }), 403, "an employee with no live turn");
  assert.equal(await post("/hello", {}), 403, "nobody");
  ctl.abort();
  const out = await turn;
  assert.equal(out.error, "the turn was cut");
  assert.equal(await post("/hook", { "x-office-employee": a.id, "x-office-key": "0".repeat(48) }), 403, "after the turn");
  allStopped(o);
});

test("the guard alone: it says hello, sends each call without its session, lets a call run only on the office's plain yes, and blanks a command's keys", async () => {
  const mod = await import(pathToFileURL(GUARD_SOURCE).href);
  assert.ok(Object.values(mod).every((v) => typeof v === "function"), "every export is a plugin function, or OpenCode drops the file");
  const { OfficeGuard } = mod as { OfficeGuard: () => Promise<Record<string, (i: unknown, o: any) => Promise<void>>> };

  let mode = "allow";
  const heard: { url: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
  const bridge = http.createServer((q, s) => {
    let b = "";
    q.on("data", (c) => { b += c; });
    q.on("end", () => {
      heard.push({ url: q.url ?? "", headers: q.headers, body: JSON.parse(b || "{}") });
      const send = (status: number, text: string) => { s.writeHead(status, { "content-type": "application/json" }); s.end(text); };
      if (q.url === "/hello") return send(200, "{\"ok\":true}");
      ({
        allow: () => send(200, JSON.stringify({ allow: true })),
        deny: () => send(200, JSON.stringify({ allow: false, message: "not here" })),
        forbidden: () => send(403, "{}"),
        broken: () => send(500, "{}"),
        garbage: () => send(200, "not json"),
        empty: () => send(200, "{}"),
        yes: () => send(200, JSON.stringify({ allow: "yes" })),
        hang: () => s.destroy(),
      } as Record<string, () => void>)[mode]!();
    });
  });
  await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  const was = { ...process.env };
  try {
    Object.assign(process.env, { OFFICE_BRIDGE_URL: url, OFFICE_EMPLOYEE: "emp-1", OFFICE_BRIDGE_KEY: "k".repeat(48) });
    const hooks = await OfficeGuard();
    assert.deepEqual(heard.map((h) => [h.url, h.headers["x-office-employee"], h.headers["x-office-key"]]), [["/hello", "emp-1", "k".repeat(48)]]);

    const call = () => hooks["tool.execute.before"]!({ tool: "bash", sessionID: "ses_child", callID: "call_1" }, { args: { command: "ls" } });
    await call();
    assert.deepEqual(heard.at(-1)!.body, { tool: "bash", args: { command: "ls" }, callID: "call_1" }, "no session id: the office judges by the server's employee");
    mode = "deny";
    await assert.rejects(call, { message: "not here" });
    for (const m of ["forbidden", "broken", "garbage", "hang"]) {
      mode = m;
      await assert.rejects(call, /could not be reached to check this call, so it did not run/, m);
    }
    for (const m of ["empty", "yes"]) {
      mode = m;
      await assert.rejects(call, { message: "The office did not allow this call." }, m);
    }

    const out: { env?: Record<string, string> } = {};
    await hooks["shell.env"]!({ cwd: "/x" }, out);
    assert.deepEqual(Object.keys(out.env ?? {}).sort(), [
      "OFFICE_BRIDGE_KEY", "OFFICE_BRIDGE_URL", "OPENCODE_CONFIG", "OPENCODE_DB", "OPENCODE_SERVER_PASSWORD", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
    ]);
    assert.ok(Object.values(out.env!).every((v) => v === ""));

    // The office gone, or never named: loading still works (OpenCode would drop a guard that throws), and every call is refused.
    bridge.closeAllConnections();
    bridge.close();
    for (const where of [url, ""]) {
      process.env.OFFICE_BRIDGE_URL = where;
      const lone = await OfficeGuard();
      await assert.rejects(() => lone["tool.execute.before"]!({ tool: "read" }, { args: { filePath: "x" } }), /could not be reached/);
    }
  } finally {
    for (const k of ["OFFICE_BRIDGE_URL", "OFFICE_EMPLOYEE", "OFFICE_BRIDGE_KEY"]) { if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; }
    bridge.close();
  }
});

test("OpenCode's calls in the shapes the office's boundary judges", () => {
  const cwd = "/data/trees/me";
  assert.deepEqual(officeCalls("bash", { command: "ls", description: "list" }, cwd), [{ tool: "Bash", input: { command: "ls", description: "list" } }]);
  assert.deepEqual(officeCalls("bash", { command: "ls", workdir: "/data/trees/me" }, cwd), [{ tool: "Bash", input: { command: "ls" } }], "its own folder: as it is");
  assert.deepEqual(officeCalls("bash", { command: "rm x", workdir: "../them" }, cwd), [{ tool: "Bash", input: { command: "cd '/data/trees/them' && rm x" } }]);
  assert.deepEqual(officeCalls("bash", { command: "rm x", workdir: "/a/it's" }, cwd), [{ tool: "Bash", input: { command: "cd '/a/it'\\''s' && rm x" } }]);
  assert.deepEqual(officeCalls("read", { filePath: "a.txt", offset: 3 }, cwd), [{ tool: "Read", input: { file_path: "a.txt" } }]);
  assert.deepEqual(officeCalls("edit", { filePath: "/x", oldString: "a", newString: "b" }, cwd), [{ tool: "Edit", input: { file_path: "/x", old_string: "a", new_string: "b" } }]);
  assert.deepEqual(officeCalls("write", { filePath: "/x", content: "c" }, cwd), [{ tool: "Write", input: { file_path: "/x", content: "c" } }]);
  const patchText = "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: /abs/b.txt\n*** Move to: ../c.txt\n*** Delete File: d.txt\n*** End Patch";
  assert.deepEqual(officeCalls("apply_patch", { patchText }, cwd).map((c) => [c.tool, c.input.file_path]), [
    ["apply_patch", undefined], ["Write", "/data/trees/me/a.txt"], ["Write", "/abs/b.txt"], ["Write", "/data/trees/c.txt"], ["Write", "/data/trees/me/d.txt"],
  ]);
  assert.deepEqual(officeCalls("glob", { pattern: "**/*.ts", path: "/data" }, cwd), [{ tool: "Glob", input: { pattern: "**/*.ts", path: "/data" } }]);
  assert.deepEqual(officeCalls("grep", { pattern: "key", include: "*.json" }, cwd), [{ tool: "Grep", input: { pattern: "key", glob: "*.json" } }]);
  assert.deepEqual(officeCalls("office_send_message", { to: "x" }, cwd), [{ tool: "mcp__office__send_message", input: { to: "x" } }]);
  assert.equal(officeCalls("my-files_write", {}, cwd, ["my-files"])[0]!.tool, "mcp__my-files__write");
  assert.equal(officeCalls("a_b_get", {}, cwd, ["a.b"])[0]!.tool, "mcp__a.b__get", "OpenCode writes the server's name with _ for other characters");
  assert.equal(officeCalls("webfetch", { url: "u" }, cwd)[0]!.tool, "WebFetch");
  assert.equal(officeCalls("task", {}, cwd)[0]!.tool, "Task");
  assert.equal(officeCalls("invalid", {}, cwd)[0]!.tool, "invalid");
});
