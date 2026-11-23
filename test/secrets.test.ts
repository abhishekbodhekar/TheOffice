import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { Scrubber, dropSecret, listSecrets, nameProblem, saveSecret, secretValues } from "../src/secrets.ts";
import { everyday } from "../src/engine/permissions.ts";
import { boundary } from "../src/engine/boundary.ts";

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "office-secret");

function office(): Store {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-secrets-")));
  store.init();
  return store;
}

test("secrets: saved by name, listed without values, kept in a private file outside what a backup takes", () => {
  const store = office();
  assert.match(nameProblem("deploy")!, /capital letters/);
  assert.match(nameProblem("OFFICE_DATA")!, /uses itself/);
  assert.match(nameProblem("PATH")!, /uses itself/);
  assert.equal(nameProblem("DEPLOY_KEY"), null);
  assert.throws(() => saveSecret(store, "DEPLOY_KEY", ""), /empty/);
  saveSecret(store, "DEPLOY_KEY", "s3cr3t-value-123", "the staging server");
  saveSecret(store, "API_KEY", "abcd-efgh");
  assert.deepEqual(listSecrets(store).map((s) => [s.name, s.set, s.note]), [["API_KEY", true, ""], ["DEPLOY_KEY", true, "the staging server"]]);
  assert.ok(!JSON.stringify(listSecrets(store)).includes("s3cr3t"));
  const file = path.join(store.claudeHome(), ".office-secrets.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(store.p("secrets.json"), "utf8").includes("s3cr3t"), "the names file holds no value");
  // Saved again: the value changes, the note stays.
  saveSecret(store, "DEPLOY_KEY", "new-value-456");
  assert.equal(secretValues(store).DEPLOY_KEY, "new-value-456");
  assert.equal(listSecrets(store).find((s) => s.name === "DEPLOY_KEY")!.note, "the staging server");
  // After a restore on another machine the values file is not there: the names are, marked as without a value.
  fs.rmSync(file);
  assert.deepEqual(listSecrets(store).map((s) => s.set), [false, false]);
  assert.equal(dropSecret(store, "API_KEY"), true);
  assert.equal(dropSecret(store, "API_KEY"), false);
  assert.deepEqual(listSecrets(store).map((s) => s.name), ["DEPLOY_KEY"]);
});

test("secrets: a value is taken out of text, also when a chunk boundary cuts it in two", () => {
  const s = new Scrubber(["hunter2-long", "hunter", "ab"]);
  assert.equal(s.push("the key is hunter2-long, ok") + s.end(), "the key is ***, ok");
  let out = "";
  for (const chunk of ["start hun", "ter2-", "long end hu", "nter", " ab hun"]) out += s.push(chunk);
  out += s.end();
  assert.equal(out, "start *** end *** ab hun", "a short value is left alone, and a held tail is given back at the end");
  // A whole value whose end looks like the start of another is still taken out.
  const t = new Scrubber(["abcd", "cdxyz"]);
  assert.equal(t.push("x abcd") + t.push(" y") + t.end(), "x *** y");
  const u = new Scrubber(["abcd", "cdxyz"]);
  assert.equal(u.push("x abcd") + u.end(), "x ***");
  assert.equal(new Scrubber([]).push("nothing to do"), "nothing to do");
});

test("secrets: the helper runs a command with the value in its environment, hides it in the output, and logs the use", () => {
  const store = office();
  saveSecret(store, "DEPLOY_KEY", "s3cr3t-value-123");
  const env = { ...process.env, OFFICE_DATA: store.root, OFFICE_EMPLOYEE: "pam" };
  const run = (...args: string[]) => spawnSync(bin, args, { env, encoding: "utf8" });
  assert.match(run("list").stdout, /^DEPLOY_KEY$/m);
  const r = run("run", "DEPLOY_KEY", "--", "sh", "-c", 'echo "got $DEPLOY_KEY"; echo "err $DEPLOY_KEY" >&2; test "$DEPLOY_KEY" = s3cr3t-value-123 && exit 7');
  assert.equal(r.stdout, "got ***\n");
  assert.equal(r.stderr, "err ***\n");
  assert.equal(r.status, 7, "the command's own exit code, and it did get the real value");
  const used = fs.readFileSync(store.p("log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.event === "secret-used");
  assert.deepEqual(used.map((l) => [l.employee, l.names, l.command]), [["pam", ["DEPLOY_KEY"], "sh"]]);
  assert.ok(!fs.readFileSync(store.p("log.jsonl"), "utf8").includes("s3cr3t"));
  const none = run("run", "NOPE", "--", "true");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no such secret: NOPE/);
  assert.equal(run("run", "DEPLOY_KEY").status, 2);
  assert.equal(run("run", "DEPLOY_KEY", "--", "no-such-command-here").status, 127);
});

test("secrets: the command after -- is checked like any other, and the values file is closed to employees", () => {
  const ok = ["git", "npm", "echo"];
  assert.equal(everyday("office-secret list", ok), true);
  assert.equal(everyday("office-secret run NPM_TOKEN -- npm publish", ok), true);
  assert.equal(everyday("office-secret run A B -- git push && echo done", ok), true);
  assert.equal(everyday("office-secret run NPM_TOKEN -- curl https://example.com", ok), false, "curl is not an everyday command");
  assert.equal(everyday("office-secret run NPM_TOKEN", ok), false);
  assert.equal(everyday("office-secret get NPM_TOKEN", ok), false);
  const store = office();
  const emp = store.addEmployee({ name: "Pam", role: "Writer" });
  const file = path.join(store.claudeHome(), ".office-secrets.json");
  assert.equal(boundary(store, emp, "Read", { file_path: file }).kind, "deny");
  assert.equal(boundary(store, emp, "Bash", { command: `cat ${file}` }).kind, "deny");
});
