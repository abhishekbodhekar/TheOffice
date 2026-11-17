// Which shell lines are let through without a question to the owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readsOnly } from "../src/engine/permissions.ts";

test("a chain of read-only commands needs no question; anything that writes or starts another command does", () => {
  const yes = [
    "cd /var/lib/the-office/employees/jan; cat handoff.md; sed -n '/Rules/,$p' memory.md | head -30; ls /var/lib/x/trees/jan",
    "ls -la && git status --short && git log --oneline -5",
    "git -C /data/projects/site/repo branch -a",
    "cat a.txt 2>/dev/null | wc -l",
    "find . -name '*.ts' | sort | head",
    "grep -rn \"a; b\" src | cut -c1-80",
    "git diff main..office/pam -- index.html",
  ];
  const no = [
    "rm -rf x", "cat a > b", "echo hi >> notes.txt", "ls; curl http://x", "cat $(which node)", "cat `which node`",
    "find . -delete", "find . -exec rm {} +", "sed -i s/a/b/ f", "sed s/a/b/ f", "git push", "git branch -D main", "git checkout main",
    "FOO=1 ls", "ls & rm x", "cat 'unclosed", "echo a\;rm x", "awk '{system(\"x\")}' f", "tee f", "",
  ];
  for (const c of yes) assert.equal(readsOnly(c), true, c);
  for (const c of no) assert.equal(readsOnly(c), false, c);
});
