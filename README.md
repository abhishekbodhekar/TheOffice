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
  A terminal employee's question is shown in its terminal too. Answered there, the
  office's copy closes with it, and the employee's mail is no longer held. A yes closes it as
  soon as the call has run, a no at once.
- Step 5, the guard: run slots, loop, error and spend rules, stalls, a hold at a
  plan's usage limit, schedules, auto-compact, and the owner's interrupt, compact
  and clear. A usage limit holds only the employees on that plan (the Claude plan
  or the ChatGPT plan that Codex employees share) until it resets; everyone else
  works on. The front desk and Settings show the hold, with "Try now" to end it
  early, and Resume ends every hold.
- Step 6, the browser: login, the team tree, the whole conversation of any employee
  with file attach, the feed, what waits on the owner, employees (create, edit,
  pause, archive, delete), and settings (limits, schedules, projects, floor pause,
  backups).
- Two ways to run an employee, chosen per employee ("Runs as" on its form): through
  the Agent SDK in the background, or as a live Claude Code terminal that stays open,
  is shown on the employee's page, and takes whatever the owner types, slash commands
  included. Both use the same Claude Code version, tools, mail and permission rules.
  Text the owner leaves typed in a terminal's box is not sent with the office's next
  message: once the owner has pressed no key for 2 minutes, the office puts it aside
  with Ctrl+S (Claude Code's stash) before typing, and Claude Code puts it back in the
  box as soon as the message is taken. While the owner is still typing, the office waits.
  A picker or panel left open over the box (/model, /usage, a menu) is closed with Esc first, once
  the owner has pressed no key for 2 minutes; a box that is showing never gets an Esc.
- Secrets: keys and passwords for the employees' work are saved by the owner in Settings
  (or `office secret set NAME`). An employee uses one by name, `office-secret run NAME -- command`:
  the command gets the value in its environment, the employee does not see it, and the value is
  taken out of what the command prints. Values are in a private file that is never in a backup;
  the names are, so a restored office shows which values to give again. This keeps a key out of
  the conversation by accident; it is not a wall against an employee that sets out to get it.
- Tool servers (MCP, the Model Context Protocol): the owner adds outside tool servers in
  Settings, as a program or an address. Each is on for everyone or off for everyone, and can be
  set the other way per employee. A key is written as `${SECRET_NAME}` and filled in from Secrets.
  Two are ready to add: context7 (library documentation) and playwright (a headless browser).
  The file boundaries do not see inside a tool server, so only the owner can add one.
- Skills: instruction packs an employee opens when a job fits one. Six come with the office
  (`skills/`: office, spec, review, browser-check, release-check, audit); the owner adds, changes
  and removes their own in Settings, and switches any skill off for everyone or for one employee.
  The owner's own are in the data folder and so in every backup.
- Notes across a clear: when a session is cleared the office writes `last-session.md` in the
  employee's folder, with the cleared session's compact summary and the paths of the last ten
  transcripts. The Rules part of memory.md has its own cap (48 KB unless changed in Settings);
  Rules are never moved, so past the cap the employee is told once a day to tidy them.
- Step 7, move: `office backup`, `office restore` with a report, and one installer for
  macOS and Ubuntu/Debian (`./install.sh`, with `--restore FILE` to bring an office back
  on any machine). See `docs/install.md`.

## Install with install.sh

Works on macOS, Ubuntu and Debian. It installs what is missing (Node.js 22.18 or later, git),
builds the browser pages, makes the office and can keep it running as a service.

```sh
git clone --branch v1.0.0 https://github.com/abhishekbodhekar/TheOffice.git && cd TheOffice && ./install.sh
```

The repository is private, so the machine needs a GitHub login that may read it (an SSH key, or a
token when git asks for a password). Leave out `--branch v1.0.0` to get the newest code on `main`
instead of a version.

A first install asks four things. Each shows its default; Enter takes it.

| It asks | Default | Notes |
| --- | --- | --- |
| Data folder | `~/office-data` | Everything the office keeps lives here. Home installs only. |
| Claude plan token | none (Enter to skip) | Only employees that run as SDK need it. Make one with `claude setup-token`, or save it later in Settings. |
| Owner's user name | `owner` | Your login for the browser. |
| Owner's password | none | 8 characters or more. Not shown as you type. |

Then open `http://127.0.0.1:4700` and log in. With no token, open Michael, switch to
Terminal and run `/login` once: terminal employees use the office's own Claude login.

Options:

| Command | What it does |
| --- | --- |
| `./install.sh` | Install, or update after a `git pull`. |
| `./install.sh --service` | Also keep it running as a service, without asking. |
| `./install.sh --no-service` | Install only; you start the server yourself. |
| `./install.sh --home` | Ubuntu/Debian: install in your home folder (the default), without asking. |
| `./install.sh --system` | Ubuntu/Debian: code in `/opt/the-office`, data in `/var/lib/the-office`, run by its own user `office`. Employees then cannot reach your own account's files. Uses sudo. |
| `./install.sh --restore FILE` | Install, and bring an office back from a backup file. |
| `./install.sh --uninstall` | Remove the service. The data folder is never touched. |
| `./install.sh --help` | Show this list. |

Where things go on a home install: the code runs from the clone, data is in the folder you
chose, and settings (token, user name, password, port) are in `~/.the-office/office.env`, readable
only by you. The service starts at login on macOS (launchd) and at boot on Linux (systemd, which
needs sudo once).

To install without questions, give the answers in the environment:

```sh
OFFICE_DATA=~/office-data OFFICE_USER=owner OFFICE_PASSWORD='a long password' \
  OFFICE_PORT=4700 OFFICE_HOST=127.0.0.1 ./install.sh --service
```

To update: `bin/office update` (see Versions below), or on `main`: `git pull`, then `./install.sh`
again. Either way it keeps the data folder and the saved login, and does not ask for them again. To be asked again, remove the `OFFICE_USER` and
`OFFICE_PASSWORD` lines from the settings file.

More in `docs/install.md`: backups, moving to another machine, and what to do before you put
the office on the internet. Employees on OpenAI's Codex (chosen at hire, on the Team page or with
`office hire --engine codex`): `docs/codex.md`. Employees on OpenCode, on the office's own OpenCode
login (`office hire --engine opencode`): `docs/opencode.md`.

## Versions

A version is a git tag such as `v1.0.0`; `package.json` carries the same number.

| Command | What it does |
| --- | --- |
| `bin/office version` | Which version this is. |
| `bin/office update` | Move to the newest version and run the installer again (it builds, and restarts the service). |
| `bin/office update v1.0.0` | Move to that version, older or newer. |

`office update` works in the clone you installed from. It refuses when files in the clone were
changed by hand. After `./install.sh --system` the running code is a copy in `/opt/the-office`:
update the clone (`git fetch --tags`, `git checkout v1.0.1`) and run `./install.sh --system` again.
Take a backup first (`bin/office backup`) when the office matters.

## Not tested in 1.0.0

These exist and have tests where a test is possible, but nobody has run them for real yet:

- `./install.sh --system` (Ubuntu/Debian, system folders, its own user).
- `bin/office update` on an installed office with a service.
- A tool server from outside (Settings, Tool servers) with the real Claude Code.
- A backup made on Linux restored on a Mac. (Mac to Ubuntu was done and works.)
- The phone pages on an iPhone or Android phone with a live terminal: dragging to scroll the terminal,
  the Memory view, and the Interrupt button.

## Known issues in 1.0.0

- The floor picture, three overlaps: at about 1280 pixels wide the manager's robot covers part of the
  "THE OFFICE" sign; the manager's name label nearly touches the robot in front of it; the first row
  of robots stands over the lower edge of the cabin, front desk and coffee areas.
- The floor has no second room: past about 36 desks the rows just keep adding.
- `npm test` in a sandbox that blocks terminals: the terminal employee test times out
  ("waiting for the terminal to open"). It passes in an ordinary shell.
- A project's own `.claude/skills` are not loaded; only the office's skills are.

## Try it by hand

Without the installer:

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
