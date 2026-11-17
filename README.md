# The Office

A self-hosted, lasting team of AI agents: runs headless on a Linux server, is
managed from a browser, and can be backed up and restored on another machine.

- `constitution.md`: the rules for the whole project.
- `specs/001-first-release/spec.md`: what the first release does.
- `specs/001-first-release/plan.md`: how it is built, in 7 steps.
- `poc/`: the proof runs done before the spec.

## Status

All seven build steps are done, and the demonstration that closes the first release
(spec section 8) passed on 17 November 2026: The Office ran as a systemd service in a
Linux container, a team of five built a small site (with a temp and a hire the owner
approved), the server was killed mid-turn and carried on, and a backup restored on a
second Linux machine at a different path, where the manager answered from its old session.

- Step 1, the engine: employees, turns, the conversation record, attached files,
  resume, the lock, and crash recovery.
- Step 2, mail: employees message each other with a tool, are woken by mail, and
  threads end without acknowledgement loops.
- Step 3, the team: a floor manager, reporting lines, a live roster for each lead,
  hire requests that only the owner can act on, questions to the owner, and a
  shared task list.
- The floor manager is kept in the picture: a floor heartbeat wakes Michael with a
  summary (mail between others by subject, who worked, open tasks, who is held up)
  when the floor goes quiet after work, and an hourly stand-up schedule asks him for
  a review. Neither fires on a floor where nothing moved. Both are in Settings.
- Step 4, work: projects, a git working copy and branch per employee, temps, and
  permission questions to the owner for anything outside the everyday commands
  (the list is in Settings; a line made only of listed commands runs without asking).
  The level (ask, auto, all) is an office setting, and each employee's form can set
  its own. A change holds at once, during a running turn too: set to auto, the next
  question is the last one; set to all, open questions close by themselves.
- Step 5, the guard: run slots, loop, error and spend rules, stalls, a pause at the
  plan's usage limit, schedules, auto-compact, and the owner's interrupt, compact
  and clear.
- Step 6, the browser: login, the team tree, the whole conversation of any employee
  with file attach, the feed, what waits on the owner, employees (create, edit,
  pause, archive, delete), and settings (limits, schedules, projects, floor pause,
  backups).
- Two ways to run an employee, chosen per employee ("Runs as" on its form): through
  the Agent SDK in the background, or as a live Claude Code terminal that stays open,
  is shown on the employee's page, and takes whatever the owner types, slash commands
  included. Both use the same Claude Code version, tools, mail and permission rules.
- Step 7, move: `office backup`, `office restore` with a report, and one installer for
  macOS and Ubuntu/Debian (`./install.sh`, with `--restore FILE` to bring an office back
  on any machine). See `docs/install.md`.

## Try it

The quick way on macOS, Ubuntu or Debian: `./install.sh` (see `docs/install.md`). By hand:

Needs Node.js 22.18 or later and a Claude plan token from `claude setup-token`.

```sh
npm install
export OFFICE_DATA=~/office-data
export CLAUDE_CODE_OAUTH_TOKEN=...        # never stored in the data folder
bin/office init
bin/office hire --name Pam --role "Office assistant" --model haiku
npm run build:web                         # the browser pages, once
OFFICE_USER=owner OFFICE_PASSWORD='a long password' bin/office serve &   # the office; browser at http://127.0.0.1:4700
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
node scripts/live-many.ts /tmp/empty-dir  # ten employees working at the same moment
node scripts/live-terminal.ts /tmp/empty-dir # an employee that runs as a live terminal
scripts/linux-check.sh                    # the same, inside a Linux container
```
