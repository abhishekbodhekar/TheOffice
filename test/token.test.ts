// The Claude token saved from the browser, and the default way a new employee runs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { clearToken, hasToken, saveToken, tokenSource } from "../src/token.ts";

test("a saved token is put in force, kept private, and removed again", () => {
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-token-")));
  store.init();
  assert.throws(() => saveToken(store, "too short"));
  saveToken(store, "sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(tokenSource(store), "saved");
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaaaa");
  const file = path.join(store.claudeHome(), ".office-token");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  clearToken(store);
  assert.equal(fs.existsSync(file), false);
  assert.notEqual(tokenSource(store), "saved");
  assert.equal(hasToken(), Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN));
  if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = before;
});

test("a new office: Michael and new employees run as terminals on the office's own login", () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-default-")));
  store.init();
  store.ensureFloorManager();
  assert.equal(store.employees().find((e) => e.isFloorManager)?.runtime, "terminal");
  assert.equal(store.settings().terminalOwnLogin, true);
  assert.equal(store.addEmployee({ name: "Pam", role: "Builder" }).runtime, "terminal");
  assert.equal(store.addEmployee({ name: "Jim", role: "Builder", runtime: "sdk" }).runtime, "sdk");
});
