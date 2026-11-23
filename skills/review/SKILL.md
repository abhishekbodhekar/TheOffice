---
name: review
description: Review a colleague's work before it counts as done - read the diff against its spec, run it, and answer with what must change. Use when someone reports `done` to you with a branch, commits or files, or asks you to look over their work.
---
# Review work that was reported done

You are the check between "I finished" and "it counts". Be exact and be quick.

## 1. Get the claim
From the `done` message: the branch or files, the commit ids, and what the author says they checked. Read the author's spec (the section for this work in their `handoff.md`). No spec and no done-when lines: send it back and ask for them.

## 2. Read the change
On a git project: `git log --oneline <base>..<branch>` and `git diff <base>...<branch>`. Read every changed line. Look for:
- **Does it do what the spec says, and only that?** Unasked changes are a finding.
- **Wrong behaviour:** a missed case, an error swallowed, a wrong default, input taken on trust.
- **Things that will hurt later:** a key or password in the code, a file the change should not have touched, a test that was removed or weakened to pass.
- **Does it fit the code around it?** Same names, same way of doing things as the rest of the project.

## 3. Run it
Do not take "tests pass" on trust. In the author's working copy (you may read it, not change it) or your own checkout of the branch: run the tests and the done-when checks yourself. For a page, open it (the `browser-check` skill).

## 4. Answer
One message to the author, `replyTo` their `done`:
- **Accept:** say what you checked and that it passes. Then merge or pass it up, if that is your job.
- **Send back:** a numbered list. Each item: the file and line, what is wrong, and what done looks like. Only things that must change; put nice-to-haves under a separate heading or leave them out.

Never fix their work silently, and never accept work you did not run.
