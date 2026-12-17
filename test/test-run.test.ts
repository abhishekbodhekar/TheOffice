// `npm test` runs through scripts/test.mjs: the run's temp files go in one fresh folder of its own, which is removed
// when the run ends, however it ends, and nothing beside it is touched; the run's exit code is passed on.
// Run with the fixtures in test/fixtures/test-run/, which say which temp folder they were given and leave a folder in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER = path.join(HERE, "..", "scripts", "test.mjs");
const FIX = path.join(HERE, "fixtures", "test-run");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One run of the wrapper on a fixture; `cut` is called once the fixture has started. */
async function run(fixture: string, cut?: (pid: number) => void): Promise<{ code: number | null; given: string; decoy: string; out: string }> {
  const marks = fs.mkdtempSync(path.join(os.tmpdir(), "office-marks-"));
  const mark = path.join(marks, "given");
  // A folder beside the run's own, named as the test files name theirs: it must still be there afterwards.
  const decoy = fs.mkdtempSync(path.join(os.tmpdir(), "office-decoy-"));
  // As from a shell: without this test's own runner context, which would make the inner run report to this one.
  const env: Record<string, string | undefined> = { ...process.env, RUN_MARK: mark };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [WRAPPER, path.join(FIX, fixture)], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let out = "";
  child.stdout!.on("data", (d) => { out += d; });
  child.stderr!.on("data", (d) => { out += d; });
  const closed = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  if (cut) {
    for (let i = 0; i < 200 && !fs.existsSync(mark); i++) await wait(25);
    assert.ok(fs.existsSync(mark), "the fixture started");
    cut(child.pid!);
  }
  const code = await closed;
  const given = fs.existsSync(mark) ? fs.readFileSync(mark, "utf8") : "";
  fs.rmSync(marks, { recursive: true, force: true });
  return { code, given, decoy, out };
}

/** The fixture was given a fresh folder of the run's own, beside the decoy, and it is gone; the decoy is not. */
function cleaned(r: { given: string; decoy: string; out: string }): void {
  assert.ok(r.given, `the fixture ran: ${r.out.slice(-400)}`);
  assert.equal(path.dirname(r.given), path.dirname(r.decoy), "the run's folder was made in the temp folder");
  assert.match(path.basename(r.given), /^t\w{6}$/, "and its name is short (sockets)");
  assert.ok(!fs.existsSync(r.given), "the run's folder, with what the tests left in it, is gone");
  assert.ok(fs.existsSync(r.decoy), "a folder beside it is not touched");
  fs.rmSync(r.decoy, { recursive: true, force: true });
}

test("a run that passes: exit 0, and its temp folder is gone", async () => {
  const r = await run("pass.test.mjs");
  assert.equal(r.code, 0, r.out.slice(-400));
  cleaned(r);
});

test("a run that fails: its exit code is passed on, and its temp folder is gone", async () => {
  const r = await run("fail.test.mjs");
  assert.equal(r.code, 1, r.out.slice(-400));
  cleaned(r);
});

test("a run cut with Ctrl-C (SIGINT to the whole group, as a terminal sends it): not 0, and its temp folder is gone", async () => {
  const r = await run("hang.test.mjs", (pid) => process.kill(-pid, "SIGINT"));
  assert.notEqual(r.code, 0);
  cleaned(r);
});

test("a run stopped with SIGTERM sent to the wrapper alone: the run is stopped too, not 0, and its temp folder is gone", async () => {
  const t = Date.now();
  const r = await run("hang.test.mjs", (pid) => process.kill(pid, "SIGTERM"));
  assert.notEqual(r.code, 0);
  assert.ok(Date.now() - t < 20_000, "it did not wait for the test's own time limit");
  cleaned(r);
});
