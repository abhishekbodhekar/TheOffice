---
name: audit
description: A read-only scan of a codebase for real problems - bugs, security holes, missing error handling, dead code - reported in order of importance, with nothing changed. Use when asked to audit, scan, or find issues in code, or when you take over a project you did not write.
---
# Audit a codebase without changing it

Read only. You change no file and run nothing that writes. The result is a list someone can act on.

## 1. Get the shape
Read the README, the package or build file, and the folder layout. Note what the project is, how it starts, where input comes in (routes, commands, files, queues) and where data goes out (database, files, other services). Ten minutes; the findings depend on it.

## 2. Follow the input
For each way in, read the path a request takes to where it lands. Most real problems are on this path:
- **Trust:** input used without a check; a query built from text; a path built from input; output put in a page unescaped.
- **Access:** a route that does not check who is asking; a check done only in the page.
- **Keys:** a key, token or password in the code, a config file or a log line.
- **Errors:** a failure caught and dropped; a promise not awaited; a resource not closed on the error path.
- **State:** two requests changing the same thing at once; a value read, then used after it could have changed.

## 3. Look at the rest
- Code nothing calls, switches that are never on, dependencies nothing imports.
- The same logic copied in several places with small differences.
- Tests: what the important paths are and whether anything tests them.
- `npm audit` or the project's equal, if it only reads.

## 4. Report
A numbered list, most serious first. Each finding:
- **Where:** `file:line`.
- **What:** the problem in one sentence.
- **How it goes wrong:** the input or event that triggers it and what happens then.
- **Fix:** the change, in a sentence.

Grade each: **High** (data loss, a hole, wrong results for users), **Medium** (fails in a case that will happen), **Low** (cleanliness). Report only what you read in the code and can point at. A suspicion you could not confirm goes under its own heading, marked as such. End with what you did not look at.
