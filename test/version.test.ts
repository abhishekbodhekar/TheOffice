// Versions: which tag is the newest, and what counts as a version.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { APP_VERSION, newestTag, tagOf, versionLine } from "../src/version.ts";

test("the newest version tag is found by number, not by letters", () => {
  assert.equal(newestTag(["v1.0.0", "v1.0.10", "v1.0.9", "v0.9.0"]), "v1.0.10");
  assert.equal(newestTag(["v1.2.0", "v2.0.0", "v1.10.0"]), "v2.0.0");
  assert.equal(newestTag(["nightly", "v1.0.0-rc1", "1.0.0", ""]), null, "only vN.N.N counts");
  assert.equal(newestTag([]), null);
});

test("a version can be named with or without the v", () => {
  assert.equal(tagOf("1.0.0"), "v1.0.0");
  assert.equal(tagOf("v1.2.3"), "v1.2.3");
  assert.equal(tagOf("main"), null);
  assert.equal(tagOf("v1.0"), null);
});

test("the app's version is the one in package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(APP_VERSION, pkg.version);
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/);
  assert.ok(versionLine().startsWith(`The Office ${APP_VERSION}`));
});

// `office update` on a real git clone with tags, made in a temp folder. The installer is a stand-in that counts.
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { update } from "../src/version.ts";

function clones() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-upd-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", work);
  const commit = (msg: string) => { fs.writeFileSync(path.join(work, "f.txt"), msg); git(work, "add", "f.txt"); git(work, "commit", "-q", "-m", msg); return git(work, "rev-parse", "HEAD"); };
  const v100 = commit("one"); git(work, "tag", "v1.0.0");
  const v110 = commit("two"); git(work, "tag", "-a", "v1.1.0", "-m", "v1.1.0");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main", "--tags");
  const app = path.join(root, "app");
  git(root, "clone", "-q", origin, app);
  return { root, app, git, v100, v110, head: () => git(app, "rev-parse", "HEAD") };
}

test("office update moves an older install to the newest version and runs the installer", () => {
  const c = clones();
  try {
    c.git(c.app, "checkout", "-q", "v1.0.0");
    let runs = 0;
    const said: string[] = [];
    assert.equal(update(undefined, (l) => said.push(l), { dir: c.app, install: () => { runs++; return 0; } }), 0);
    assert.equal(c.head(), c.v110);
    assert.equal(runs, 1);
  } finally { fs.rmSync(c.root, { recursive: true, force: true }); }
});

test("office update leaves code that is newer than the newest version alone, unless a version is named", () => {
  const c = clones();
  try {
    // A clone of main with a commit after the newest tag.
    fs.writeFileSync(path.join(c.app, "f.txt"), "three");
    c.git(c.app, "commit", "-q", "-am", "three");
    const ahead = c.head();
    let runs = 0;
    const said: string[] = [];
    assert.equal(update(undefined, (l) => said.push(l), { dir: c.app, install: () => { runs++; return 0; } }), 0);
    assert.equal(c.head(), ahead, "not moved back to v1.1.0");
    assert.equal(runs, 0, "the installer is not run");
    assert.ok(said.some((l) => l.includes("newer than v1.1.0")), said.join("\n"));
    assert.ok(said.some((l) => l.includes("git pull")), said.join("\n"));
    // Named, the owner's choice holds, older or not.
    assert.equal(update("v1.0.0", () => {}, { dir: c.app, install: () => { runs++; return 0; } }), 0);
    assert.equal(c.head(), c.v100);
    assert.equal(runs, 1);
  } finally { fs.rmSync(c.root, { recursive: true, force: true }); }
});

test("office update refuses a clone with files changed by hand, and gives the installer's failure back", () => {
  const c = clones();
  try {
    c.git(c.app, "checkout", "-q", "v1.0.0");
    fs.writeFileSync(path.join(c.app, "f.txt"), "changed by hand");
    assert.throws(() => update(undefined, () => {}, { dir: c.app, install: () => 0 }), /changed by hand/);
    c.git(c.app, "checkout", "-q", "--", "f.txt");
    const said: string[] = [];
    assert.equal(update(undefined, (l) => said.push(l), { dir: c.app, install: () => 3 }), 3);
    assert.ok(said.some((l) => l.includes("did not finish")), said.join("\n"));
  } finally { fs.rmSync(c.root, { recursive: true, force: true }); }
});
