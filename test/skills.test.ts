import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { STARTER_DIR, dropSkill, listSkills, saveSkill, setSkillOn, skillHead, skillsOffFor, syncSkills } from "../src/skills.ts";
import { boundary } from "../src/engine/boundary.ts";

const skill = (name: string, body = "Do the thing.") => `---\nname: ${name}\ndescription: Does ${name}. Use when asked for ${name}.\n---\n${body}\n`;

test("the starter skills that ship with the office are all well formed", () => {
  const names = fs.readdirSync(STARTER_DIR).sort();
  assert.deepEqual(names, ["audit", "browser-check", "office", "release-check", "review", "spec"]);
  for (const n of names) {
    const head = skillHead(fs.readFileSync(path.join(STARTER_DIR, n, "SKILL.md"), "utf8"));
    assert.equal(head?.name, n);
    assert.ok(head!.description.length > 60 && head!.description.length <= 1000, `${n} says what it does and when to use it`);
    assert.match(head!.description, /Use (when|before|after)/, `${n} says when to use it`);
  }
});

test("skills: the owner's own beside the starters, switched off for everyone or one employee, and copied to Claude Code's folder", () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-skills-")));
  store.init();
  const pam = store.addEmployee({ name: "Pam", role: "Builder" });
  const jim = store.addEmployee({ name: "Jim", role: "Builder" });
  const live = path.join(store.claudeHome(), "skills");

  assert.throws(() => saveSkill(store, "Deploy", skill("Deploy")), /small letters/);
  assert.throws(() => saveSkill(store, "deploy", "no head"), /name:/);
  assert.throws(() => saveSkill(store, "deploy", skill("other")), /is not the skill's name/);
  saveSkill(store, "deploy", skill("deploy"));
  saveSkill(store, "review", skill("review", "Our own way to review."));
  const list = listSkills(store);
  assert.deepEqual(list.map((s) => s.name), ["audit", "browser-check", "deploy", "office", "release-check", "review", "spec"]);
  assert.deepEqual(list.filter((s) => s.source === "own").map((s) => [s.name, s.replacesStarter]), [["deploy", false], ["review", true]]);

  // Something already in Claude Code's folder that the office did not write is never touched.
  fs.mkdirSync(path.join(live, "synced"), { recursive: true });
  fs.writeFileSync(path.join(live, "synced", "keep.txt"), "claude code's own");
  fs.mkdirSync(path.join(live, "spec"), { recursive: true });
  fs.writeFileSync(path.join(live, "spec", "SKILL.md"), "put here by hand");
  assert.equal(syncSkills(store), 6, "every skill but the one that was there by hand");
  assert.match(fs.readFileSync(path.join(live, "review", "SKILL.md"), "utf8"), /Our own way to review/);
  assert.equal(fs.readFileSync(path.join(live, "spec", "SKILL.md"), "utf8"), "put here by hand");
  assert.ok(fs.existsSync(path.join(live, "synced", "keep.txt")));

  // Off for everyone, on for one; off for one.
  setSkillOn(store, "audit", false);
  store.updateEmployee(pam.id, { skills: { audit: true, deploy: false } });
  assert.deepEqual(skillsOffFor(store, store.employee(pam.id)!), ["deploy"]);
  assert.deepEqual(skillsOffFor(store, store.employee(jim.id)!), ["audit"]);
  const temp = store.addEmployee({ name: "T", role: "one job", kind: "temp", startedBy: pam.id });
  assert.deepEqual(skillsOffFor(store, temp), ["deploy"], "a temp follows whoever started it");

  // Removing the owner's own: a replaced starter comes back; another is gone, with its settings.
  assert.equal(dropSkill(store, "audit"), false, "a starter cannot be removed");
  assert.equal(dropSkill(store, "review"), true);
  assert.equal(dropSkill(store, "deploy"), true);
  syncSkills(store);
  assert.doesNotMatch(fs.readFileSync(path.join(live, "review", "SKILL.md"), "utf8"), /Our own way/);
  assert.equal(fs.existsSync(path.join(live, "deploy")), false);
  assert.deepEqual(store.employee(pam.id)!.skills, { audit: true });

  // An employee may read a skill's files, and nothing else in Claude Code's folder.
  assert.equal(boundary(store, pam, "Read", { file_path: path.join(live, "review", "SKILL.md") }).kind, "pass");
  assert.equal(boundary(store, pam, "Write", { file_path: path.join(live, "review", "SKILL.md") }).kind, "deny");
  assert.equal(boundary(store, pam, "Read", { file_path: path.join(store.claudeHome(), ".office-secrets.json") }).kind, "deny");
});
