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
