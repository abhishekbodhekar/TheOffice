import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { saveSecret } from "../src/secrets.ts";
import { dropToolServer, listToolServers, saveToolServer, serversFor, words } from "../src/tool-servers.ts";

test("tool servers: added by name, on for everyone or set per employee, keys filled in from the secrets store", () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-servers-")));
  store.init();
  const pam = store.addEmployee({ name: "Pam", role: "Builder" });
  const jim = store.addEmployee({ name: "Jim", role: "Builder" });
  assert.deepEqual(words(`npx -y "@scope/pkg" --name 'two words' x\\ y`), ["npx", "-y", "@scope/pkg", "--name", "two words", "x\\", "y"]);
  assert.throws(() => saveToolServer(store, "office", { command: "x" }), /own tools/);
  assert.throws(() => saveToolServer(store, "Bad Name", { command: "x" }), /small letters/);
  assert.throws(() => saveToolServer(store, "docs", { command: "  " }), /empty/);
  assert.throws(() => saveToolServer(store, "api", { kind: "url", url: "ftp://x" }), /http/);
  assert.throws(() => saveToolServer(store, "docs", { command: "x", vars: { "A B": "1" } }), /not a name/);

  saveToolServer(store, "docs", { command: "npx -y docs-server", note: "library docs" });
  saveToolServer(store, "api", { kind: "url", url: "https://example.com/mcp", vars: { Authorization: "Bearer ${API_KEY}" } });
  assert.deepEqual(listToolServers(store).map((s) => [s.name, s.on, s.missing]), [["api", true, ["API_KEY"]], ["docs", true, []]]);
  // A server whose key has no value is left out, not started half set up.
  assert.deepEqual(Object.keys(serversFor(store, pam)), ["docs"]);
  assert.deepEqual(serversFor(store, pam).docs, { type: "stdio", command: "npx", args: ["-y", "docs-server"] });
  saveSecret(store, "API_KEY", "k-999");
  assert.deepEqual(serversFor(store, pam).api, { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer k-999" } });
  assert.ok(!fs.readFileSync(store.p("tool-servers.json"), "utf8").includes("k-999"), "the saved settings name the secret, never hold it");

  // Off for everyone, on for one; and the other way round.
  saveToolServer(store, "docs", { command: "npx -y docs-server", on: false });
  assert.equal(listToolServers(store).find((s) => s.name === "docs")!.note, "library docs", "a change keeps the note");
  store.updateEmployee(pam.id, { toolServers: { docs: true } });
  store.updateEmployee(jim.id, { toolServers: { api: false } });
  assert.deepEqual(Object.keys(serversFor(store, store.employee(pam.id)!)).sort(), ["api", "docs"]);
  assert.deepEqual(Object.keys(serversFor(store, store.employee(jim.id)!)), []);
  // A temp follows whoever started it.
  const temp = store.addEmployee({ name: "T", role: "one job", kind: "temp", startedBy: pam.id });
  assert.deepEqual(Object.keys(serversFor(store, temp)).sort(), ["api", "docs"]);

  assert.equal(dropToolServer(store, "docs"), true);
  assert.equal(store.employee(pam.id)!.toolServers, undefined, "a removed server leaves no setting behind");
  assert.equal(dropToolServer(store, "docs"), false);
});
