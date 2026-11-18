// File boundaries: where an employee's tools may reach, checked in code.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { boundary } from "../src/engine/boundary.ts";
import { askPermission } from "../src/engine/permissions.ts";

function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-edge-")));
  store.init();
  store.ensureFloorManager();
  const pam = store.addEmployee({ name: "Pam", role: "Builder" });
  const jim = store.addEmployee({ name: "Jim", role: "Builder" });
  return { store, pam, jim };
}

test("file tools: own folder passes, a colleague's is read-only, secrets are refused", () => {
  const { store, pam, jim } = office();
  const k = (tool: string, file: string) => boundary(store, pam, tool, { file_path: file }).kind;
  assert.equal(k("Write", path.join(store.employeeDir(pam.id), "memory.md")), "pass");
  assert.equal(k("Read", path.join(store.employeeDir(jim.id), "memory.md")), "pass");
  assert.equal(k("Edit", path.join(store.employeeDir(jim.id), "memory.md")), "deny");
  assert.equal(k("Write", store.p("tasks.json")), "deny");
  assert.equal(k("Read", store.p("tasks.json")), "pass");
  assert.equal(k("Read", path.join(store.claudeHome(), ".office-token")), "deny");
  assert.equal(k("Read", store.p("auth.json")), "deny");
  assert.equal(k("Write", "/usr/local/x.txt"), "ask");
  assert.equal(k("Read", "/usr/local/x.txt"), "pass");
  assert.equal(k("Read", path.join(os.homedir(), ".ssh", "id_ed25519")), "ask");
  // A path that climbs out of the own folder is judged by where it lands.
  assert.equal(k("Write", path.join(store.employeeDir(pam.id), "..", jim.id, "handoff.md")), "deny");
});

test("shell commands: secrets refused, a colleague's folder may be read but a change goes to the owner", () => {
  const { store, pam, jim } = office();
  const k = (command: string) => boundary(store, pam, "Bash", { command }).kind;
  const theirs = store.employeeDir(jim.id);
  assert.equal(k("git status && npm test"), "pass");
  assert.equal(k(`cat ${store.claudeHome()}/.office-token`), "deny");
  assert.equal(k("echo $CLAUDE_CODE_OAUTH_TOKEN"), "deny");
  assert.equal(k("env"), "ask");
  assert.equal(k("env FOO=1 npm test"), "pass");
  assert.equal(k(`cat ${theirs}/memory.md | head -20`), "pass");
  assert.equal(k(`rm ${theirs}/memory.md`), "ask");
  assert.equal(k(`echo hi > ${theirs}/handoff.md`), "ask");
  assert.equal(k(`ls ${theirs} 2>/dev/null`), "pass");
});

test("a refused call never reaches the owner, at any level", async () => {
  const { store, pam } = office();
  store.saveSettings({ ...store.settings(), permissions: "all" });
  const d = await askPermission(store, pam, "Read", { file_path: path.join(store.claudeHome(), ".office-token") }, new AbortController().signal, 5);
  assert.equal(d.allow, false);
  assert.equal(store.permissionRequests().length, 0);
});

test("review fixes: ordinary paths pass, a temp's own folder is its own, searches and relative paths cannot reach keys", async () => {
  const { store, pam } = office();
  const k = (tool: string, input: Record<string, unknown>, who = pam) => boundary(store, who, tool, input).kind;
  // A folder called "environments" is not the environment of a process.
  assert.equal(k("Bash", { command: "ls src/environments && cat config/environments/production.rb" }), "pass");
  assert.equal(k("Bash", { command: "cat /proc/self/environ" }), "deny");
  // Michael's temp has an id that starts with "michael": its own folder is not Michael's.
  const temp = store.addEmployee({ kind: "temp", name: "Michael-temp-1", role: "Temp", id: "michael-temp-1", startedBy: "michael", reportsTo: "michael", objective: "x" });
  assert.equal(k("Bash", { command: `mkdir -p ${store.employeeDir(temp.id)}/out` }, temp), "pass");
  assert.equal(k("Bash", { command: `rm -rf ${store.employeeDir("michael")}/handoff.md` }, temp), "ask");
  // The session's own saved tool results may be read; the rest of the Claude folder may not.
  assert.equal(k("Read", { file_path: path.join(store.claudeHome(), "projects", pam.id, "abc", "tool-results", "1.txt") }), "pass");
  assert.equal(k("Read", { file_path: path.join(store.claudeHome(), "projects", "michael", "abc.jsonl") }), "deny");
  assert.equal(k("Write", { file_path: path.join(store.claudeHome(), "projects", pam.id, "x.txt") }), "deny");
  // A search that would sweep over the keys is refused; a search of the own folder is not.
  assert.equal(k("Grep", { pattern: "sk-ant", path: store.root }), "deny");
  assert.equal(k("Grep", { pattern: "x", path: path.dirname(store.root) }), "deny");
  assert.equal(k("Glob", { pattern: `${store.root}/**/*.json` }), "deny");
  assert.equal(k("Grep", { pattern: "x", path: store.employeeDir(pam.id) }), "pass");
  assert.equal(k("Grep", { pattern: "x" }), "pass");
  // A relative path is judged by where it lands; a commit message that names the file is only words.
  fs.writeFileSync(store.p("auth.json"), "{}");
  assert.equal(k("Bash", { command: "cat ../../auth.json" }), "deny");
  assert.equal(k("Bash", { command: 'git commit -m "explain auth.json in the readme"' }), "pass");
  // With permission checks off, a write outside the data folder is still a question to the owner.
  store.saveSettings({ ...store.settings(), permissions: "all", permissionTimeoutMs: 40 });
  const d = await askPermission(store, pam, "Write", { file_path: "/usr/local/x.txt" }, new AbortController().signal, 5);
  assert.equal(d.allow, false);
  assert.equal(store.permissionRequests().length, 1, "the owner was asked");
});

test("reading a colleague's file inside a longer command is not a question; changing it is", () => {
  const { store, pam, jim } = office();
  const k = (command: string) => boundary(store, pam, "Bash", { command }).kind;
  const mine = store.employeeDir(pam.id), theirs = store.employeeDir(jim.id);
  assert.equal(k(`cd ${mine} && ls -la && cat handoff.md 2>/dev/null; echo ---; sed -n '/^## Rules/,/^## /p' memory.md 2>/dev/null | head -100; echo ---; cat ${theirs}/slogan.txt`), "pass");
  assert.equal(k(`sed -n 1,20p ${theirs}/memory.md`), "pass");
  assert.equal(k(`sed -i s/a/b/ ${theirs}/memory.md`), "ask");
  assert.equal(k(`git -C ${theirs} log --oneline`), "pass");
  assert.equal(k(`git -C ${theirs} reset --hard`), "ask");
  assert.equal(k(`cp ${theirs}/slogan.txt ${mine}/copy.txt`), "ask"); // cp can write either way: asked
  assert.equal(k(`npm test && cat ${theirs}/notes.md > ${mine}/notes.md`), "pass");
  assert.equal(k(`npm test > ${theirs}/out.log`), "ask");
  assert.equal(k(`cd ${theirs} && rm handoff.md`), "ask");
  assert.equal(k(`cd ${theirs} && ls && cat handoff.md`), "pass");
});
