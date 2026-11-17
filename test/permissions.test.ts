// Which shell lines are let through without a question to the owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { everyday } from "../src/engine/permissions.ts";

const LIST = ["git", "node", "ls", "cat", "head", "sed", "echo", "cd", "grep", "wc", "find", "sort", "cut", "xargs", "env", "mkdir", "cp", "npm", "test"];

test("a line made only of everyday commands needs no question, however it is chained; one other command and it does", () => {
  const yes = [
    "cd /var/lib/the-office/employees/jan; cat handoff.md; sed -n '/Rules/,$p' memory.md | head -30; ls /var/lib/x/trees/jan",
    "(node --check script.js && echo SYNTAX_OK) 2>&1; git add script.js && git commit -qm \"Add script\n\nCo-Authored-By: X <x@y>\" && git log --oneline | head -3",
    "cd /data/employees/jan; cat > handoff.md <<'E'\n# Handoff\n## Jan\nrm -rf everything; $(curl x) is only text here\nE\ngit status",
    "ls -la && git status --short && git log --oneline -5",
    "cat a.txt 2>/dev/null | wc -l",
    "find . -name '*.ts' | sort | head",
    "find . -name '*.ts' -exec grep -l foo {} +",
    "grep -rn \"a; b\" src | cut -c1-80",
    "echo hi >> notes.txt && cp a b",
    "CI=1 npm test",
    "if test -f a; then cat a; else echo none; fi",
    "for f in a b; do cat $f; done",
    "git log --format=%H | xargs -n1 git show --stat",
    "echo $(git rev-parse HEAD)",
    "cat a \\\n  | head",
  ];
  const no = [
    "rm -rf x", "ls; curl http://x", "cat $(which node)", "cat `which node`", "echo \"$(rm x)\"",
    "find . -delete", "find . -exec rm {} +", "ls & rm x", "cat 'unclosed", "echo a\;rm x", "awk '{system(\"x\")}' f",
    "git log | xargs rm", "env rm x", "cat <<E\n$(rm x)\nE", "cat <<'E'\nnever ends", "sudo ls", "", "  ",
    "docker ps", "openssl rand -hex 4", "X=1 rm a",
  ];
  for (const c of yes) assert.equal(everyday(c, LIST), true, c);
  for (const c of no) assert.equal(everyday(c, LIST), false, c);
});
