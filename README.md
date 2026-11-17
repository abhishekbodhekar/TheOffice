# The Office

A self-hosted, lasting team of AI agents: runs headless on a Linux server, is
managed from a browser, and can be backed up and restored on another machine.

- `constitution.md`: the rules for the whole project.
- `specs/001-first-release/spec.md`: what the first release does.
- `specs/001-first-release/plan.md`: how it is built, in 7 steps.
- `poc/`: the proof runs done before the spec.

## Status

Build steps 1 to 5 of 7 are done.

- Step 1, the engine: employees, turns, the conversation record, attached files,
  resume, the lock, and crash recovery.
- Step 2, mail: employees message each other with a tool, are woken by mail, and
  threads end without acknowledgement loops.
- Step 3, the team: a floor manager, reporting lines, a live roster for each lead,
  hire requests that only the owner can act on, questions to the owner, and a
  shared task list.
- Step 4, work: projects, a git working copy and branch per employee, temps, and
  permission questions to the owner for anything outside the everyday commands.
- Step 5, the guard: run slots, loop, error and spend rules, stalls, a pause at the
  plan's usage limit, schedules, auto-compact, and the owner's interrupt, compact
  and clear.
- Step 7, move: `office backup`, `office restore` with a report, and the Linux
  service files. See `docs/install.md`.
- Step 6, the browser: the web server is done; the pages are being built.

There is no browser yet; that is step 6.

## Try it

Needs Node.js 22.18 or later and a Claude plan token from `claude setup-token`.

```sh
npm install
export OFFICE_DATA=~/office-data
export CLAUDE_CODE_OAUTH_TOKEN=...        # never stored in the data folder
bin/office init
bin/office hire --name Pam --role "Office assistant" --model haiku
bin/office serve &                        # the office itself
bin/office say pam "Write a haiku into haiku.txt" --attach notes.pdf
bin/office show pam --follow              # the whole conversation, live
bin/office feed                           # every message between employees
bin/office tree                           # the team by reporting line
bin/office asks                           # hire requests and questions waiting on you
```

Kill the `serve` process mid-job and start it again: the employee carries on in
the same session.

## Checks

```sh
npm test                                  # engine tests, no Claude calls
npm run typecheck
node scripts/live-step1.ts /tmp/empty-dir # real turns on the smallest model
node scripts/live-step2.ts /tmp/empty-dir # two employees finish a job by mail
node scripts/live-step3.ts /tmp/empty-dir # a three-level team, a hire request, a question
node scripts/live-step4.ts /tmp/empty-dir # two employees and a temp on one repository; permissions
node scripts/live-step5.ts /tmp/empty-dir # compact, interrupt, clear and a schedule
node scripts/live-step7.ts /tmp/empty-dir # backup mid-job, restore at another path, carry on
scripts/linux-check.sh                    # the same, inside a Linux container
```
