// The backup tools: an employee asks, the server makes the backup when the floor is quiet and tells the asker.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { WebServer } from "../src/web/server.ts";
import { backupTools, backupRequest, backupRequestFile, BACKUP_WAIT_MS } from "../src/engine/backup-tools.ts";
import { writeJson } from "../src/store/files.ts";
import type { Employee } from "../src/types.ts";

const noProcs = { pidStarted: () => null, killGroup: () => false };
function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-bktool-")));
  store.init();
  store.ensureFloorManager();
  store.saveSchedules([]);
  const pam = store.addEmployee({ name: "Pam", role: "Writer", runtime: "sdk" });
  const seen: string[] = [];
  const engine = new Engine(store, new FakeRuntime(async (req) => { seen.push(req.prompt); return {}; }), { procs: noProcs });
  const web = new WebServer(store, engine, { port: 0 });
  const call = (who: Employee, tool: string, args: Record<string, unknown> = {}) => backupTools(store, who).find((t) => t.name === tool)!.run(args);
  const files = () => { try { return fs.readdirSync(store.p("backups")).filter((n) => n.endsWith(".tar.gz")).sort(); } catch { return []; } };
  return { store, pam, engine, web, call, seen, files };
}

test("a backup asked for with the tool is made, the asker is told, and a second one must wait", async () => {
  const { store, pam, engine, web, call, seen, files } = office();
  assert.match((await call(pam, "backup_list")).text, /No backups yet/);
  assert.match((await call(pam, "backup_request", { reason: "before the big change" })).text, /^Asked\./);
  assert.match((await call(pam, "backup_request")).text, /already asked for/);
  assert.match((await call(pam, "backup_list")).text, /asked for and not made yet/);
  assert.equal(files().length, 0, "nothing is made inside the turn");
  fs.mkdirSync(path.join(store.employeeDir(pam.id), "work", "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(store.employeeDir(pam.id), "work", "node_modules", "x", "i.js"), "x".repeat(2000));

  await web.backupAsked();
  assert.equal(files().length, 1);
  assert.match(files()[0]!, /^office-auto-.*\.tar\.gz$/);
  assert.ok(!backupRequest(store).at && backupRequest(store).lastAt, "the request is closed");
  assert.ok(!fs.existsSync(store.p("hold.json")), "the floor is let go");
  await engine.settle();
  assert.match(seen.join("\n"), /The backup you asked for is made: .*office-auto-/);
  assert.match(seen.join("\n"), /Left out as remade by a tool or too large: 1 item\(s\), 2 kB: employees\/[^/]+\/work\/node_modules\/ \(2 kB, remade by npm ci\)/, "the asker is told what was left out");
  assert.match((await call(pam, "backup_list")).text, /office-auto-.*KB/);

  const again = await call(pam, "backup_request");
  assert.ok(again.isError); assert.match(again.text, /can be asked for in \d+ minutes/);
  await web.backupAsked();
  assert.equal(files().length, 1, "no request, no backup");
});

test("a busy floor is waited for, then the backup is made anyway; the request file is not in the backup; a temp has no backup tools", async () => {
  const { store, pam, engine, web, call, files } = office();
  assert.deepEqual(backupTools(store, { ...pam, kind: "temp" }), []);
  await call(pam, "backup_request");
  const busy = engine.runningIds; engine.runningIds = () => [pam.id];
  await web.backupAsked();
  assert.equal(files().length, 0, "the asker's turn is still running");
  engine.runningIds = busy;
  writeJson(backupRequestFile(store), { ...backupRequest(store), at: new Date(Date.now() - BACKUP_WAIT_MS - 1000).toISOString() });
  await web.backupAsked();
  assert.equal(files().length, 1);
  const { execFileSync } = await import("node:child_process");
  const inside = execFileSync("tar", ["-tzf", store.p("backups", files()[0]!)], { encoding: "utf8" });
  assert.doesNotMatch(inside, /backup-request\.json/);
  assert.match(inside, /registry\.json/);
});
