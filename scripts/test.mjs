#!/usr/bin/env node
// `npm test`: the office's tests, with every temp file of the run in one fresh folder of the run's own, removed
// when the run ends: passed, failed, or cut (Ctrl-C, SIGTERM, SIGHUP). The test files make their folders in the temp
// folder and leave them there; run straight in /tmp they filled it (17 Dec: 18,190 folders, every file /tmp could
// hold, and every shell on the machine failed). Only that fresh folder is ever removed, nothing beside it.
// Its name is short on purpose: the Codex tests' sockets live under it, and a socket's path may not pass 107
// characters (<fresh>/<test's folder>/codex-daemon-<uid>/<64 hex>).
//   node scripts/test.mjs                    every test/*.test.ts
//   node scripts/test.mjs test/a.test.ts     only those
// The exit code is the test run's: 0 when all pass, else what node --test gave, or 128 + the signal that ended it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const given = process.argv.slice(2).map((f) => path.resolve(f));
const files = given.length ? given : fs.readdirSync(path.join(root, "test")).filter((n) => n.endsWith(".test.ts")).sort().map((n) => path.join("test", n));

const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "t"));
const child = spawn(process.execPath, ["--test", "--test-force-exit", "--test-timeout=30000", ...files], {
  cwd: root, env: { ...process.env, TMPDIR: fresh }, stdio: "inherit",
});

// A cut reaches the run too: from a terminal the whole group gets it; sent to this process alone, it is passed on.
// This process stays until the run has ended, so its folder can be removed after the last file is written.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { try { child.kill(sig); } catch { /* ended */ } });

/** The run is over: its folder goes, and its exit code is this one's. */
let over = false;
function end(status) {
  if (over) return;
  over = true;
  try {
    fs.rmSync(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.error(`the test run's temp folder ${fresh} could not be removed: ${e.message}`);
  }
  process.exit(status);
}
child.on("error", (e) => { console.error(`the tests could not be started: ${e.message}`); end(1); });
child.on("close", (code, signal) => end(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1)));
