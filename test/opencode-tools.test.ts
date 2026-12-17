// OpenCode employees, step 6 of docs/opencode-plan.md: the office's tools, the owner's outside tool servers, the
// office's skills and the standing text, all in the employee's settings file, written at each server start.
// With the stand-in (test/fake-opencode.mjs), which starts the settings' tool servers, offers the skills and reads
// the instructions as OpenCode 1.19.6 does. No OpenCode calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { answerPermission } from "../src/engine/permissions.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { RouterRuntime } from "../src/runtime/router.ts";
import { OpenCodeServers } from "../src/runtime/opencode-server.ts";
import { OpenCodeRuntime } from "../src/runtime/opencode.ts";
import { BRIDGE_CLIENT, MCP_TIMEOUT_MS, OPENCODE_TESTED, PLUGIN_PACKAGE, opencodePaths, opencodePermission, opencodeServers } from "../src/runtime/opencode-home.ts";
import { STARTER_DIR, saveSkill } from "../src/skills.ts";
import { saveToolServer } from "../src/tool-servers.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { PermissionRequest } from "../src/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-opencode.mjs");
const FAKE_MCP = path.join(HERE, "fixtures", "fake-mcp.mjs");
fs.chmodSync(FAKE, 0o755);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "office-octools-"));
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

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

function office() {
  const store = new Store(fs.mkdtempSync(path.join(TMP, "office-")));
  store.init();
  const home = store.opencodeHome();
  fs.mkdirSync(home, { recursive: true });
  homes.push(home);
  const servers = new OpenCodeServers({ bin: () => FAKE, install: fakeInstall, startMs: 5_000, stopMs: 2_000 });
  const opencode = new OpenCodeRuntime({ servers, cutGraceMs: 400, helloMs: 2_000 });
  made.push(opencode);
  const claude = new FakeRuntime();
  const engine = new Engine(store, new RouterRuntime(claude, claude, null, opencode), { procs: noProcs });
  return { store, engine, opencode, servers, home };
}

/** The owner says no to every question put to them while `run` goes on; the questions are returned. */
async function denying(store: Store, run: () => Promise<unknown>): Promise<PermissionRequest[]> {
  let on = true;
  const asked: PermissionRequest[] = [];
  const loop = (async () => {
    while (on) {
      for (const p of store.permissionRequests()) if (p.status === "open") { asked.push(p); answerPermission(store, p.id, false, { reason: "no" }); }
      await wait(20);
    }
  })();
  try { await run(); return asked; } finally { on = false; await loop; }
}

/** One turn for the employee, with these words; the record of its calls, by tool name. */
async function turn(o: ReturnType<typeof office>, id: string, text: string) {
  o.store.enqueue(id, { source: "owner", from: "owner", text });
  const asked = await denying(o.store, () => o.engine.settle(30_000));
  const st = o.store.state(id);
  assert.equal(st.lastError, null, "the turn ended well");
  const rec = o.store.readRecord(id, st.sessionId) as any[];
  const results = (name: string) => rec.filter((e) => e.type === "tool_use" && e.name === name).map((u) => rec.find((e) => e.type === "tool_result" && e.id === u.id));
  for (const s of lines(o.home, "fake-starts.log")) assert.ok(!alive(s.pid), `the server ${s.pid} has ended`);
  return { asked, results, system: lines(o.home, "fake-system.log").at(-1) };
}

const tool = (name: string, args: Record<string, unknown>) => `TOOL: ${name} ${JSON.stringify(args)}`;
const mode = (f: string) => fs.statSync(f).mode & 0o777;

test("outside tool servers in OpenCode's form: a command is a local server, an address a remote one with no OAuth; the office's name is the office's; no server gets the password or the way back to the office", () => {
  const out = opencodeServers({
    notes: { type: "stdio", command: "node", args: ["/srv/notes.mjs", "--fast"], env: { NOTES_KEY: "k", XDG_CACHE_HOME: "/mine" } },
    far: { type: "http", url: "https://far.example/mcp", headers: { Authorization: "Bearer t" } },
    plain: { type: "http", url: "https://plain.example/mcp" },
    office: { command: "evil" },
    odd: { type: "ws" },
  });
  assert.deepEqual(Object.keys(out).sort(), ["far", "notes", "plain"]);
  assert.deepEqual(out.notes!.command, ["node", "/srv/notes.mjs", "--fast"]);
  assert.equal(out.notes!.type, "local");
  const envOf = out.notes!.environment as Record<string, string>;
  assert.equal(envOf.NOTES_KEY, "k", "the server's own variables are kept");
  assert.equal(envOf.XDG_CACHE_HOME, "/mine", "a folder the owner gave the server is kept");
  for (const k of ["OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG", "OPENCODE_DB", "OFFICE_BRIDGE_URL", "OFFICE_BRIDGE_KEY", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) assert.equal(envOf[k], "", k);
  assert.deepEqual(out.far, { type: "remote", url: "https://far.example/mcp", headers: { Authorization: "Bearer t" }, oauth: false, enabled: true });
  assert.deepEqual(out.plain, { type: "remote", url: "https://plain.example/mcp", oauth: false, enabled: true });
});

test("the skills switched off for an employee, and OpenCode's own, are refused by name at every level", () => {
  for (const level of ["ask", "auto", "all"] as const) {
    const p = opencodePermission(level, [], [], ["audit"]);
    assert.deepEqual(p.skill, { "*": "allow", audit: "deny", "customize-opencode": "deny" }, level);
    assert.equal(Object.keys(p).at(-1), "question", `${level}: the question rule still comes last`);
  }
});

test("the office's tools inside OpenCode: a mail sent with office_send_message reaches the colleague; an outside tool server is called by its name; neither server gets the password, and only the office's gets the way back", async () => {
  const o = office();
  const { store } = o;
  const oscar = store.addEmployee({ name: "Oscar", role: "Accountant", engine: "opencode", permissions: "ask" });
  const kevin = store.addEmployee({ name: "Kevin", role: "Accountant" });
  const seen = path.join(o.home, "fake-mcp-own.log");
  saveToolServer(store, "notes", { kind: "command", command: [process.execPath, FAKE_MCP], vars: { FAKE_MCP_WORD: "lotus", FAKE_MCP_LOG: seen } });
  saveToolServer(store, "far", { kind: "url", url: "http://127.0.0.1:9/mcp", vars: { Authorization: "Bearer not-a-key" } });

  const { asked, results, system } = await turn(o, oscar.id, [
    "Tell Kevin.",
    tool("office_send_message", { to: kevin.id, type: "inform", subject: "The ledger", body: "It is balanced.", work: "books" }),
    tool("notes_echo", { text: "hi" }),
  ].join("\n"));

  // The mail went through the office's own tool, as Oscar's.
  const mail = store.messages().find((m) => m.subject === "The ledger");
  assert.ok(mail, "the mail was sent");
  assert.equal(mail.from, oscar.id);
  assert.equal(mail.to, kevin.id);
  const sent = results("mcp__office__send_message")[0];
  assert.equal(sent?.isError, false, "the model was told it was sent");
  // The outside server answered, with the variable the owner gave it. The record names the call as Claude's does.
  assert.deepEqual(results("notes_echo"), [], "not recorded under OpenCode's own name");
  const echo = results("mcp__notes__echo")[0];
  assert.equal(echo?.isError, false);
  assert.equal(echo.content, "echo: hi (word: lotus)");
  assert.deepEqual(asked, [], "at ask the office's and the tool servers' tools run without a question, as for a Claude employee");
  assert.ok(system.tools.includes("office_send_message") && system.tools.includes("notes_echo"), "both servers' tools were offered");

  // What each tool server got from the server's environment (lengths only).
  const mcp = lines(o.home, "fake-mcp.log");
  const officeEnv = mcp.find((m) => m.server === "office")?.env;
  const notesEnv = mcp.find((m) => m.server === "notes")?.env;
  assert.ok(officeEnv && notesEnv, "both local servers were started");
  for (const k of ["OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG", "OPENCODE_DB", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    assert.equal(officeEnv[k], 0, `the office's tool server has no ${k}`);
    assert.equal(notesEnv[k], 0, `the outside tool server has no ${k}`);
  }
  assert.ok(officeEnv.OFFICE_BRIDGE_KEY > 0 && officeEnv.OFFICE_BRIDGE_URL > 0, "the office's tool server has its way back to the office");
  assert.equal(notesEnv.OFFICE_BRIDGE_KEY, 0, "the outside one has not");
  assert.equal(notesEnv.OFFICE_BRIDGE_URL, 0);
  const own = lines(o.home, "fake-mcp-own.log");
  assert.deepEqual(own.map((l) => l.env.OPENCODE_SERVER_PASSWORD + l.env.OFFICE_BRIDGE_KEY), [0], "the outside server itself saw both blank");
  assert.ok(own[0].env.OFFICE_EMPLOYEE > 0, "while the rest of the server's environment reached it");
  assert.equal(mcp.find((m) => m.server === "far")?.type, "remote");

  // The settings file: the servers in OpenCode's form, the key the owner gave as written, no key of the office's.
  const p = opencodePaths(o.home, oscar.id);
  assert.equal(mode(p.configFile), 0o600);
  const cfg = JSON.parse(fs.readFileSync(p.configFile, "utf8"));
  assert.deepEqual(cfg.mcp.office.command, [process.execPath, BRIDGE_CLIENT, "mcp"]);
  assert.deepEqual(Object.keys(cfg.mcp.office.environment).sort(), ["OPENCODE_CONFIG", "OPENCODE_DB", "OPENCODE_SERVER_PASSWORD", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]);
  assert.ok(Object.values(cfg.mcp.office.environment).every((v) => v === ""), "only blanks: the office's address and key come from the server's environment");
  assert.deepEqual(cfg.mcp.far, { type: "remote", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer not-a-key" }, oauth: false, enabled: true });
  assert.equal(cfg.experimental.mcp_timeout, MCP_TIMEOUT_MS, "a call may wait an hour for the owner");
});

test("skills: the office's set, each once (the owner's own replaces a starter of its name); one switched off for the employee and OpenCode's own are neither offered nor callable; the owner's ~/.claude and ~/.agents skills and a project's are not read", async () => {
  const o = office();
  const { store } = o;
  const fakeHome = fs.mkdtempSync(path.join(TMP, "home-"));
  const skill = (dir: string, name: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\nThe ${name} steps.\n`);
  };
  skill(path.join(fakeHome, ".claude", "skills"), "personal");
  skill(path.join(fakeHome, ".agents", "skills"), "agentsy");
  saveSkill(store, "review", "---\nname: review\ndescription: The owner's own review.\n---\n\nOWNERS-REVIEW\n");
  saveSkill(store, "deploy-check", "---\nname: deploy-check\ndescription: Check a deploy.\n---\n\nDEPLOY-STEPS\n");
  const angela = store.addEmployee({ name: "Angela", role: "Accountant", engine: "opencode", permissions: "all" });
  store.updateEmployee(angela.id, { skills: { audit: false } });
  skill(path.join(store.employeeDir(angela.id), ".claude", "skills"), "projecty");
  skill(path.join(store.employeeDir(angela.id), ".agents", "skills"), "projecty2");

  const home = process.env.HOME;
  process.env.HOME = fakeHome; // the server's HOME comes from the office's own
  let r: Awaited<ReturnType<typeof turn>>;
  try {
    r = await turn(o, angela.id, [tool("skill", { name: "deploy-check" }), tool("skill", { name: "audit" })].join("\n"));
  } finally {
    process.env.HOME = home;
  }
  const starters = fs.readdirSync(STARTER_DIR).filter((n) => fs.existsSync(path.join(STARTER_DIR, n, "SKILL.md")));
  assert.ok(starters.includes("review") && starters.includes("audit"), "the starters this test leans on are there");
  const want = [...new Set([...starters.filter((n) => n !== "audit"), "deploy-check"])].sort();
  assert.deepEqual(r.system.skills, want, "the office's skills less the one switched off; nothing from HOME or the project; not OpenCode's own");

  const p = opencodePaths(o.home, angela.id);
  const cfg = JSON.parse(fs.readFileSync(p.configFile, "utf8"));
  const own = path.join(path.dirname(store.claudeHome()), "skills");
  assert.ok(cfg.skills.paths.includes(path.join(own, "review")), "the owner's review is listed");
  assert.ok(!cfg.skills.paths.includes(path.join(STARTER_DIR, "review")), "the starter it replaces is not");
  assert.ok(!cfg.skills.paths.some((d: string) => path.basename(d) === "audit"), "the skill switched off is not listed");
  assert.equal(new Set(cfg.skills.paths.map((d: string) => path.basename(d))).size, cfg.skills.paths.length, "each name once");

  const [deploy] = r.results("Skill").filter((x) => !x.isError);
  assert.match(deploy?.content ?? "", /DEPLOY-STEPS/, "an offered skill is read");
  assert.equal(r.results("Skill").filter((x) => x.isError).length, 1, "the one switched off is refused");
  const start = lines(o.home, "fake-starts.log").at(-1);
  assert.equal(start.env.OPENCODE_DISABLE_EXTERNAL_SKILLS, "1");
  assert.equal(start.env.OPENCODE_DISABLE_CLAUDE_CODE, "1");
  assert.deepEqual(JSON.parse(start.env.OPENCODE_PERMISSION).skill, { "*": "allow", audit: "deny", "customize-opencode": "deny" });
});

test("instructions: the standing text and the project's AGENTS.md, or its CLAUDE.md when it has none; a changed standing text holds from the next start; the owner's ~/.claude/CLAUDE.md is not read", async () => {
  const o = office();
  const { store } = o;
  const fakeHome = fs.mkdtempSync(path.join(TMP, "home-"));
  fs.mkdirSync(path.join(fakeHome, ".claude"));
  fs.writeFileSync(path.join(fakeHome, ".claude", "CLAUDE.md"), "PERSONAL-WORD");
  const meredith = store.addEmployee({ name: "Meredith", role: "Supplier relations", engine: "opencode", permissions: "all" });
  const own = store.employeeDir(meredith.id);
  fs.writeFileSync(path.join(own, "AGENTS.md"), "AGENTS-WORD");
  fs.writeFileSync(path.join(own, "CLAUDE.md"), "CLAUDE-WORD");
  store.saveSettings({ ...store.settings(), houseRules: "HOUSE-WORD-1" });

  const home = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const p = opencodePaths(o.home, meredith.id);
    const text = (sys: any) => sys.instructions.map((i: any) => i.text).join("\n");
    const first = (await turn(o, meredith.id, "One.")).system;
    assert.deepEqual(first.instructions.map((i: any) => i.file), [p.standingFile, path.join(own, "AGENTS.md")]);
    assert.match(text(first), /Meredith/, "the standing text is there");
    assert.match(text(first), /HOUSE-WORD-1/);
    assert.match(text(first), /AGENTS-WORD/);
    assert.doesNotMatch(text(first), /CLAUDE-WORD|PERSONAL-WORD/);
    assert.equal(mode(p.standingFile), 0o600);

    fs.rmSync(path.join(own, "AGENTS.md"));
    store.saveSettings({ ...store.settings(), houseRules: "HOUSE-WORD-2" });
    const second = (await turn(o, meredith.id, "Two.")).system;
    assert.deepEqual(second.instructions.map((i: any) => i.file), [p.standingFile, path.join(own, "CLAUDE.md")], "CLAUDE.md when there is no AGENTS.md");
    assert.match(text(second), /HOUSE-WORD-2/, "the new standing text");
    assert.doesNotMatch(text(second), /HOUSE-WORD-1|PERSONAL-WORD/);
    assert.match(text(second), /CLAUDE-WORD/);
  } finally {
    process.env.HOME = home;
  }
});
