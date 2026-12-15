// Reviews: a `done` naming commits opens one; only the reviewer closes it; unreviewed commits cannot reach main quietly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { officeTools, sendMessage } from "../src/engine/mail.ts";
import { addProject, ensureWorkspace } from "../src/engine/projects.ts";
import { boundary } from "../src/engine/boundary.ts";
import { checkoutCommand, reviewCheckout, reviews } from "../src/engine/review.ts";
import type { Employee } from "../src/types.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function office() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "office-review-"));
  // A remote with one commit on main, as a real project has.
  const remote = path.join(tmp, "remote.git");
  git(tmp, "init", "-q", "--bare", "-b", "main", remote);
  const seed = path.join(tmp, "seed");
  git(tmp, "clone", "-q", remote, seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "start");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const store = new Store(path.join(tmp, "data"));
  store.init();
  addProject(store, "site", { git: remote });
  const boss = store.addEmployee({ name: "Jan", role: "lead", project: "site" });
  const dev = store.addEmployee({ name: "Pam", role: "dev", project: "site", reportsTo: boss.id });
  const tree = ensureWorkspace(store, dev).cwd;
  return { store, boss, dev, tree, seed };
}
const commit = (tree: string, name: string, text = name) => {
  fs.writeFileSync(path.join(tree, name), `${text}\n`);
  git(tree, "add", "-A");
  git(tree, "commit", "-q", "-m", name);
  return git(tree, "rev-parse", "HEAD");
};
const tool = (store: Store, e: Employee, name: string) => officeTools(store, e).find((t) => t.name === name)!;
const verdict = (store: Store, e: Employee, command: string, cwd: string) => boundary(store, e, "Bash", { command }, cwd);

test("a done naming commits opens a review for the receiver, who is told; other messages open none", async () => {
  const { store, boss, dev, tree } = office();
  const c = commit(tree, "b.txt");
  const sent = await tool(store, dev, "send_message").run({ to: boss.id, type: "done", subject: "b added", body: `Commit ${c.slice(0, 7)} on office/${dev.id}. Tests pass.`, work: "b" });
  assert.match(sent.text, /opened review r-/);
  const [r] = reviews(store);
  assert.equal(r!.status, "open");
  assert.equal(r!.author, dev.id);
  assert.equal(r!.reviewer, boss.id);
  assert.deepEqual(r!.commits, [c]);
  assert.equal(r!.patchIds.length, 1);
  const inbox = store.queue(boss.id);
  assert.ok(inbox.some((i) => i.message?.from === "office" && i.text.includes(r!.id) && i.text.includes("review_close")), "the reviewer is told the review id");

  // No commit named, a word that is no commit, or a done to the owner: no review.
  sendMessage(store, dev.id, { to: boss.id, type: "done", subject: "notes", body: "Wrote the plan; deadbeef is not a commit here.", work: "plan" });
  sendMessage(store, dev.id, { to: "owner", type: "done", subject: "to owner", body: `Commit ${c}`, work: "b2" });
  sendMessage(store, dev.id, { to: boss.id, type: "inform", subject: "fyi", body: `Commit ${c}`, work: "b3" });
  assert.equal(reviews(store).length, 1);
});

test("the reviewer is told a checkout of their own, which runs without the owner; the author's working copy does not", () => {
  const { store, boss, dev, tree } = office();
  const c = commit(tree, "b.txt");
  sendMessage(store, dev.id, { to: boss.id, type: "done", subject: "b", body: `Commit ${c}`, work: "b" });
  const r = reviews(store)[0]!;
  const cmd = checkoutCommand(store, r);
  assert.ok(store.queue(boss.id).some((i) => i.text.includes(cmd)), "the notice gives the command");
  const home = store.employeeDir(boss.id);
  assert.equal(verdict(store, boss, cmd, home).kind, "pass");
  execFileSync("bash", ["-c", cmd]);
  const dir = reviewCheckout(store, r);
  assert.equal(git(dir, "rev-parse", "HEAD"), c);
  assert.ok(fs.existsSync(path.join(dir, ".git", "objects", "info", "alternates")), "the history is borrowed, not copied");
  assert.equal(verdict(store, boss, `cd ${dir} && npm ci && npm test`, home).kind, "pass");
  assert.equal(verdict(store, boss, `cd ${tree} && npm test`, home).kind, "ask", "tests in the author's working copy still need the owner");
});

test("only the reviewer closes a review, and accepting needs what was read and run", async () => {
  const { store, boss, dev, tree } = office();
  const c = commit(tree, "b.txt");
  sendMessage(store, dev.id, { to: boss.id, type: "done", subject: "b added", body: `Commit ${c}`, work: "b" });
  const id = reviews(store)[0]!.id;
  const close = (e: Employee, args: Record<string, unknown>) => tool(store, e, "review_close").run({ id, ...args });

  const byAuthor = await close(dev, { verdict: "accept", read: "git show abc1234", ran: "npm test: 10 pass" });
  assert.ok(byAuthor.isError);
  assert.match(byAuthor.text, /Jan's to close/);
  const bare = await close(boss, { verdict: "accept" });
  assert.ok(bare.isError);
  assert.match(bare.text, /what you read/);
  assert.ok((await close(boss, { verdict: "send_back" })).isError, "a send back must name what to fix");
  assert.equal(reviews(store)[0]!.status, "open");

  const back = await close(boss, { verdict: "send_back", findings: "1. b.txt:1 says b; it must say B." });
  assert.ok(!back.isError);
  assert.equal(reviews(store)[0]!.status, "returned");
  assert.ok(store.queue(dev.id).some((i) => i.text.includes("b.txt:1 says b")), "the author is told what to fix");
  assert.ok((await close(boss, { verdict: "accept", read: "git show x", ran: "npm test pass" })).isError, "a closed review stays closed");

  const c2 = commit(tree, "b.txt", "B");
  sendMessage(store, dev.id, { to: boss.id, type: "done", subject: "b fixed", body: `Commit ${c2}`, work: "b" });
  const id2 = reviews(store)[1]!.id;
  const ok = await tool(store, boss, "review_close").run({ id: id2, verdict: "accept", read: `git show ${c2}`, ran: "npm test: 10 pass; tsc clean" });
  assert.ok(!ok.isError, ok.text);
  assert.equal(reviews(store)[1]!.status, "accepted");
  assert.ok(store.queue(dev.id).some((i) => i.text.includes("was accepted by Jan")));
  assert.match((await tool(store, dev, "review_list").run({ all: true })).text, /accepted/);
});

test("a push to main of commits no review accepted is a question for the owner; reviewed ones pass, rebased too", async () => {
  const { store, boss, dev, tree, seed } = office();
  const c = commit(tree, "b.txt");
  const push = "git push origin HEAD:main";
  const asked = verdict(store, dev, push, tree);
  assert.equal(asked.kind, "ask");
  assert.match((asked as { why: string }).why, new RegExp(c.slice(0, 8)));
  for (const cmd of ["git push -q origin HEAD:refs/heads/main", "git push origin +HEAD:master", `cd x && git -C ${tree} push origin HEAD:main`, "git push --all origin", "git push origin :main"]) {
    assert.equal(verdict(store, dev, cmd, tree).kind, "ask", cmd);
  }
  // Pushing one's own branch, reading git, or a push with nothing new is not a question.
  for (const cmd of [`git push origin HEAD:office/${dev.id}`, "git push -u origin office/x", "git log origin/main..HEAD", "git push origin origin/main:main"]) {
    assert.equal(verdict(store, dev, cmd, tree).kind, "pass", cmd);
  }

  sendMessage(store, dev.id, { to: boss.id, type: "done", subject: "b", body: `Commit ${c}`, work: "b" });
  await tool(store, boss, "review_close").run({ id: reviews(store)[0]!.id, verdict: "accept", read: `git show ${c}`, ran: "npm test: pass" });
  assert.equal(verdict(store, dev, push, tree).kind, "pass");

  // main moves on; a rebase gives the reviewed change a new id, and it still counts as reviewed.
  fs.writeFileSync(path.join(seed, "z.txt"), "z\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "other work");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(tree, "pull", "-q", "--rebase", "origin", "main");
  assert.notEqual(git(tree, "rev-parse", "HEAD"), c);
  assert.equal(verdict(store, dev, push, tree).kind, "pass");

  // A new commit on top that nobody reviewed is asked about again.
  const c3 = commit(tree, "c.txt");
  const again = verdict(store, dev, push, tree);
  assert.equal(again.kind, "ask");
  assert.match((again as { why: string }).why, new RegExp(c3.slice(0, 8)));
  assert.doesNotMatch((again as { why: string }).why, new RegExp(c.slice(0, 8)));
});

test("Michael's instructions say he reviews code, and an older office gets them", () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-review-fm-")));
  store.init();
  const fm = store.ensureFloorManager();
  assert.match(fm.instructions, /REVIEW\. Every `done` reported to you is reviewed by you/);
  assert.match(fm.instructions, /reviewing code is your job/);
  assert.match(fm.instructions, /never run them in the author's working copy/);
  // An office made with the old text.
  const reg = JSON.parse(fs.readFileSync(store.p("registry.json"), "utf8"));
  reg.employees[0].instructions = "You do not write code or build things yourself.";
  fs.writeFileSync(store.p("registry.json"), JSON.stringify(reg));
  const after = store.ensureFloorManager();
  assert.match(after.instructions, /review_close/);
  assert.match(fs.readFileSync(path.join(store.employeeDir(fm.id), "identity.md"), "utf8"), /reviewing code is your job/);
});
