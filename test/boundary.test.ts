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
