// Where a Codex employee's app-server listens, and the checks before the office trusts it. With the stand-in
// for `codex app-server` (test/fake-codex.mjs), which makes its socket the way Codex does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { checkSocket, cleanSocket, linkOf, makeRunDir } from "../src/runtime/codex-sock.ts";
import { CodexRpc, socketLine } from "../src/runtime/codex-rpc.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
fs.chmodSync(FAKE, 0o755);
const uid = process.getuid!();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mode = (p: string) => fs.lstatSync(p).mode & 0o777;

function place() {
  // Short: the stand-in's sockets live under it, and a socket's path may not pass 107 characters (scripts/test.mjs).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "s"));
  const home = path.join(root, "codex-home");
  fs.mkdirSync(home, { mode: 0o700 });
  makeRunDir(home);
  return { root, home, daemon: path.join(root, `codex-daemon-${uid}`), link: linkOf(home, "emp-1") };
}

async function listen(home: string, root: string, link: string, extra: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(FAKE, ["app-server", "--listen", `unix://${link}`], {
    env: { ...process.env, CODEX_HOME: home, FAKE_DAEMON_ROOT: root, ...extra }, stdio: "ignore", detached: true,
  });
  for (let i = 0; i < 100 && !fs.existsSync(link); i++) await wait(50);
  assert.ok(fs.existsSync(link), "the fake made its socket");
  return child;
}
const gone = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", () => r())));

test("the socket is a link into codex-daemon-<uid>: folder 0700, socket 0600, both ours; the office connects to the real place", async () => {
  const { root, home, daemon, link } = place();
  assert.equal(mode(path.dirname(link)), 0o700, "the office's run folder is 0700");
  const child = await listen(home, root, link);
  try {
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    const r = checkSocket(link);
    assert.ok("target" in r, JSON.stringify(r));
    assert.equal(path.dirname(r.target), daemon);
    assert.equal(mode(daemon), 0o700);
    assert.equal(mode(r.target), 0o600);
    const ws = new WebSocket(`ws+unix://${r.target}:/`);
    await new Promise((ok, no) => { ws.once("open", ok); ws.once("error", no); });
    const rpc = new CodexRpc(socketLine(ws));
    const init = await rpc.request("initialize", { clientInfo: { name: "t", version: "1" } }, 5_000);
    assert.equal(init.codexHome, home);
    ws.close();
  } finally {
    child.kill("SIGTERM");
    await gone(child);
  }
  // Codex removes its socket and lock on a clean stop; the office removes its link.
  assert.deepEqual(fs.readdirSync(daemon), []);
  cleanSocket(link);
  assert.ok(!fs.existsSync(link) && !fs.lstatSync(path.dirname(link)).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(path.dirname(link)), []);
});

test("a socket folder or socket open to others, or something that is not a socket, is refused", async () => {
  {
    const { root, home, daemon, link } = place();
    const child = await listen(home, root, link);
    try {
      fs.chmodSync(daemon, 0o755);
      const r = checkSocket(link);
      assert.ok("problem" in r && /open to others \(mode 755\)/.test(r.problem), JSON.stringify(r));
      fs.chmodSync(daemon, 0o700);
      assert.ok("target" in checkSocket(link));
    } finally { child.kill("SIGTERM"); await gone(child); }
  }
  {
    const { root, home, link } = place();
    const child = await listen(home, root, link, { FAKE_SOCKET_MODE: "644" });
    try {
      for (let i = 0; i < 50 && "target" in checkSocket(link); i++) await wait(20);
      const r = checkSocket(link);
      assert.ok("problem" in r && /open to others \(mode 644\)/.test(r.problem), JSON.stringify(r));
    } finally { child.kill("SIGTERM"); await gone(child); }
  }
  {
    const { root, link } = place();
    const d = path.join(root, `codex-daemon-${uid}`);
    fs.mkdirSync(d, { mode: 0o700 });
    fs.writeFileSync(path.join(d, "f"), "", { mode: 0o600 });
    fs.symlinkSync(path.join(d, "f"), link);
    const r = checkSocket(link);
    assert.ok("problem" in r && /is not a socket/.test(r.problem), JSON.stringify(r));
    assert.ok("problem" in checkSocket(path.join(root, "nothing.sock")));
  }
});

test("after a crash the link and Codex's socket and lock are removed, and only those, only in a folder that passes", async () => {
  // A crashed app-server: SIGKILL leaves the socket, the lock and the link behind.
  const { root, home, daemon, link } = place();
  const child = await listen(home, root, link);
  child.kill("SIGKILL");
  await gone(child);
  const target = fs.readlinkSync(link);
  assert.ok(fs.existsSync(target) && fs.existsSync(`${target}.lock`), "the crash left the socket and lock");
  fs.writeFileSync(path.join(daemon, "someone-else.txt"), "keep me");
  cleanSocket(link);
  assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.lock`) && !fs.existsSync(link));
  assert.deepEqual(fs.readdirSync(daemon), ["someone-else.txt"], "nothing else in the folder is touched");

  // A link to a file in a folder open to others: the link goes, the file stays.
  const open = path.join(root, `codex-daemon-${uid}`, "..", "open");
  fs.mkdirSync(open, { mode: 0o755 });
  fs.chmodSync(open, 0o755);
  const name = "a".repeat(64);
  fs.writeFileSync(path.join(open, name), "x");
  fs.symlinkSync(path.join(open, name), link);
  cleanSocket(link);
  assert.ok(!fs.existsSync(link) && fs.existsSync(path.join(open, name)));

  // A link into a 0700 folder not named codex-daemon-<uid>: the file stays.
  const other = path.join(root, "other");
  fs.mkdirSync(other, { mode: 0o700 });
  fs.writeFileSync(path.join(other, name), "x");
  fs.symlinkSync(path.join(other, name), link);
  cleanSocket(link);
  assert.ok(!fs.existsSync(link) && fs.existsSync(path.join(other, name)));

  // A file in that folder that is not a socket, under a sha256 name: it stays.
  fs.writeFileSync(path.join(daemon, name), "x");
  fs.symlinkSync(path.join(daemon, name), link);
  cleanSocket(link);
  assert.ok(!fs.existsSync(link) && fs.existsSync(path.join(daemon, name)));
});
