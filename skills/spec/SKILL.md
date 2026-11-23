---
name: spec
description: Write the short spec the house rules ask for before a job - goal, done-when checks, out of scope, plan. Use before any job that takes more than a few minutes, when you are handed work with no clear finish line, or when a job has drifted from what was agreed.
---
# Write a spec before you build

Put it in the section for this work in your `handoff.md`. Half a page is enough. A trivial job needs none.

```
## <work id> | <title>
_touched: <ISO time>_
Goal: one or two sentences. What is true when this is finished, and for whom.
Done when:
- a check someone else could run or read, with its expected result
- ...
Out of scope: what you will not touch, even though it is nearby.
Plan:
1. the steps, in order, each small enough to commit
Open: questions you could not settle, and who can.
```

## Rules for a good one
- **Done-when lines are checks, not wishes.** "`npm test` passes" and "the login page shows an error for a wrong password" are checks. "Works well" is not.
- **Name the files or parts you expect to change.** A reviewer reads the diff against this.
- **Write down what you assume.** An assumption that turns out wrong is cheaper to find here than in the code.
- **If the goal or a done-when line is unclear, ask whoever gave you the job, once, before you start.** Do not guess the finish line.
- **If the job turns out to be different, change the spec first** and tell whoever asked. Then build.

## At the end
Go through each done-when line and check it for real. Report each one with how you checked it. A line you could not check is reported as not checked, never as done.
