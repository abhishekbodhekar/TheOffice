# The Office

A self-hosted, lasting team of AI agents. It runs on your own Mac or Linux machine, headless if you like, and
you manage it from a browser. Its employees have names, roles and a manager: they mail each other, work in git
projects on branches of their own, keep notes across sessions, and ask you before anything outside their
everyday work. The whole office can be backed up and restored on another machine.

Each employee runs on one of three engines, chosen when you hire it:

- **Claude** (Claude Code) on your Claude plan, in the background or as a live terminal you can type into.
- **Codex** (OpenAI) on your ChatGPT plan: `docs/codex.md`.
- **OpenCode** on a provider login of its own, or on OpenCode's free models: `docs/opencode.md`.

## Before you start

- **A machine** with macOS, Ubuntu or Debian. The installer adds Node.js 22.18 or later and git when they are
  missing.
- **A plan for at least one engine.** For Claude employees, a Claude plan: log in once from an employee's
  terminal (`/login`), or give the installer a token made with `claude setup-token`. Codex and OpenCode are
  optional: the office installs its own copy of each (Settings, Engines), and you log each in as its page in
  `docs/` says.
- **Usage.** Every turn spends your plan's usage. Settings has a 24-hour limit for the whole office and one for
  each employee; both are off until you set them.
- **What it does on your machine.** Employees run shell commands and change files, as the user the office runs
  as. The office checks every call against file boundaries and, at the default level ("ask"), puts anything
  outside the everyday commands to you first. That check reads each call as text: it is not a sandbox.
  - On a shared or cloud machine, use the system install (`./install.sh --system`): the office then runs as a
    user of its own and cannot reach your files.
  - Before you open it to a network, read "Before you put it on the internet" in `docs/install.md`.

## Install

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/abhishekbodhekar/TheOffice/main/install.sh)"
```

That one command fetches the newest version into `~/.the-office/app`, installs what is missing (Node.js, git),
builds the browser pages, makes the office and can keep it running as a service. A first install asks four
things. Each shows its default; Enter takes it.

| It asks | Default | Notes |
| --- | --- | --- |
| Data folder | `~/office-data` | Everything the office keeps lives here. Home installs only. |
| Claude plan token | none (Enter to skip) | Only employees that run as SDK need it. Make one with `claude setup-token`, or save it later in Settings. |
| Owner's user name | `owner` | Your login for the browser. |
| Owner's password | none | 8 characters or more. Not shown as you type. |

Then open `http://127.0.0.1:4700` and log in. Michael, the floor manager, is there from the start. With no
token, open Michael, switch to Terminal and run `/login` once: terminal employees use the office's own Claude
login. Then tell Michael what you want done. You hire employees on the Team page (New employee); Michael can
ask you for a hire, and only you can approve it.

A home install also gives you an `office` command, in `~/.local/bin`; when that folder is not on your PATH,
the installer says how to add it. The commands below are written `office`.

Options go after the command and a name, for example `... install.sh)" install --system`:

| Option | What it does |
| --- | --- |
| (none) | Install, or move to the newest version and install again. |
| `--service` | Also keep it running as a service, without asking. |
| `--no-service` | Install only; you start the server yourself (`office serve`). |
| `--home` | Ubuntu/Debian: install in your home folder (the default), without asking. |
| `--system` | Ubuntu/Debian: code in `/opt/the-office`, data in `/var/lib/the-office`, run by its own user `office`. Employees then cannot reach your own account's files. Uses sudo. |
| `--restore FILE` | Install, and bring an office back from a backup file. |
| `--uninstall` | Remove the service. The data folder is never touched. |
| `--help` | Show this list. |

Where things go on a home install: the code is in `~/.the-office/app`, data is in the folder you chose, and
settings (token, user name, password, port) are in `~/.the-office/office.env`, readable only by you. The
service starts at login on macOS (launchd) and at boot on Linux (systemd, which needs sudo once).

To install without questions, give the answers in the environment:

```sh
OFFICE_DATA=~/office-data OFFICE_USER=owner OFFICE_PASSWORD='a long password' OFFICE_PORT=4700 /bin/bash -c \
  "$(curl -fsSL https://raw.githubusercontent.com/abhishekbodhekar/TheOffice/main/install.sh)" install --service
```

From a clone instead, with the newest code on `main` rather than a version:

```sh
git clone https://github.com/abhishekbodhekar/TheOffice.git && cd TheOffice && ./install.sh
```

The same options work there (`./install.sh --system`). More in `docs/install.md`: backups, moving to another
machine, and what to do before you put the office on the internet.

## Update

`office update` moves to the newest version and runs the installer again; running the install command again
does the same. Either way it keeps the data folder and the saved login, and does not ask for them again. To be
asked again, remove the `OFFICE_USER` and `OFFICE_PASSWORD` lines from the settings file. Take a backup first
(`office backup`) when the office matters.

On a clone of `main`: `git pull`, then `./install.sh` again. There `office update` leaves the code as it is,
because it is already newer than the newest version.

## Versions

A version is a git tag such as `v1.1.0`; `package.json` carries the same number.

| Command | What it does |
| --- | --- |
| `office version` | Which version this is (and the exact commit, when it is not a tag). |
| `office update` | Move to the newest version and run the installer again (it builds, and restarts the service). Code newer than the newest version is left as it is. |
| `office update v1.0.0` | Move to that version, older or newer. |

- `v1.2.0`: the office installs its own Codex and OpenCode and shows its engines (Settings, Engines;
  `office engines`); Claude Code 2.1.358 and Codex 0.180.0. A Claude terminal turn now counts the tokens of its
  last reply (a turn of one short reply used to count none), and a Codex employee's Terminal tab opens on its
  conversation, without asking whether to trust the folder.
- `v1.1.0`, among other changes: the one-line install and the `office` command, employees on Codex and on
  OpenCode, and a plan's usage limit that holds only that plan's employees.
- `v1.0.0` (23 November 2026): the first release.

`office update` works in the copy you installed from (`~/.the-office/app`, or your clone). It refuses when files
there were changed by hand. After a system install the running code is a copy in `/opt/the-office`: run the
install command again with `install --system`, or update your clone and run `./install.sh --system`.

## Engines

Each version of the office is tried with one version of each engine, and runs that one.

| Engine | Tried with | Where it comes from |
| --- | --- | --- |
| Claude | Claude Code 2.1.358 (Agent SDK 0.3.358) | Comes with the office. |
| Codex | 0.180.0 | The office's own copy, installed when you ask, in the data folder. |
| OpenCode | 1.19.6 | The same. |

Settings, Engines shows each engine's tried version, the one in use and where it comes from, and a newer one
when npm has it. **Install** puts the tried version of Codex or OpenCode in `<data folder>/engines/`: no global
install, no sudo, and nothing else on the machine (a global npm, a self-update) changes what the office runs.
From the command line: `office engines`, and `office engines install codex` (or `opencode`).

- **Which program runs:** the one named by `OFFICE_CODEX` or `OFFICE_OPENCODE` when set, else the office's own
  copy, else one on the PATH. A Codex of another version runs with a warning; OpenCode of another version does
  not start.
- **Newer engines** come with a newer version of the office, once they were tried for real: `office update`, then
  Install on Settings, Engines. Each version gets a folder of its own, and the older ones are kept.
- **Backups** leave `engines` out. After a restore on another machine, install again from Settings.
- **OpenCode 2.x** (`@opencode/cli`) is a new line with breaking changes; the office runs 1.x. Settings says when
  a 2.x is out.

## What's in it

- **Employees and turns:** each employee has its own conversation, attached files, notes (`memory.md`) and work
  in flight (`handoff.md`). A turn that is cut short, by a crash or a restart, carries on in the same session.
- **Mail:** employees message each other with a tool and are woken by mail; threads end without
  acknowledgement loops.
- **The team:** a floor manager (Michael), reporting lines, a live roster for each lead, hire requests that only
  the owner can act on, questions to the owner, and a shared task list.
- **The floor manager is kept in the picture:** a floor heartbeat wakes Michael with a summary (mail between
  others by subject, who worked, open tasks, who is held up) when the floor goes quiet after work, and an hourly
  stand-up schedule asks him for a review. Neither fires on a floor where nothing moved. Both are in Settings.
- **Work:** projects, a git working copy and branch per employee, temps, and permission questions to the owner
  for anything outside the everyday commands (the list is in Settings; a line made only of listed commands runs
  without asking). The level (ask, auto, all) is an office setting, and each employee's form can set its own. A
  change holds at once, during a running turn too: set to auto, the next question is the last one; set to all,
  open questions close by themselves. A terminal employee's question is shown in its terminal too. Answered
  there, the office's copy closes with it, and the employee's mail is no longer held.
- **The guard:** run slots, loop, error and spend rules, stalls, schedules, auto-compact, and the owner's
  interrupt, compact and clear. A plan's usage limit holds only the employees on that plan (the Claude plan, or
  the ChatGPT plan that Codex employees share) until it resets; everyone else works on. The front desk and
  Settings show the hold, with "Try now" to end it early, and Resume ends every hold.
- **The browser:** login, the team tree, the whole conversation of any employee with file attach, the feed, what
  waits on the owner, employees (create, edit, pause, archive, delete), and settings (limits, schedules,
  projects, floor pause, backups). The pages work on a phone too.
- **Two ways to run a Claude employee**, chosen per employee ("Runs as" on its form): through the Agent SDK in
  the background, or as a live Claude Code terminal that stays open, is shown on the employee's page, and takes
  whatever the owner types, slash commands included. Both use the same Claude Code version, tools, mail and
  permission rules. Text the owner leaves typed in a terminal's box is not sent with the office's next message,
  and a picker or panel left open over the box is closed first, once the owner has pressed no key for 2 minutes.
- **Codex and OpenCode employees:** the same standing text, mail, tasks, notes and permission levels, on the
  office's own Codex or OpenCode login. Each can run in the background or as a terminal. See `docs/codex.md`
  and `docs/opencode.md`.
- **Secrets:** keys and passwords for the employees' work are saved by the owner in Settings (or
  `office secret set NAME`). An employee uses one by name, `office-secret run NAME -- command`: the command gets
  the value in its environment, the employee does not see it, and the value is taken out of what the command
  prints. Values are in a private file that is never in a backup; the names are, so a restored office shows
  which values to give again. This keeps a key out of the conversation by accident; it is not a wall against an
  employee that sets out to get it.
- **Tool servers** (MCP, the Model Context Protocol): the owner adds outside tool servers in Settings, as a
  program or an address. Each is on for everyone or off for everyone, and can be set the other way per
  employee. A key is written as `${SECRET_NAME}` and filled in from Secrets. Two are ready to add: context7
  (library documentation) and playwright (a headless browser). The file boundaries do not see inside a tool
  server, so only the owner can add one.
- **Skills:** instruction packs an employee opens when a job fits one. Six come with the office (`skills/`:
  office, spec, review, browser-check, release-check, audit); the owner adds, changes and removes their own in
  Settings, and switches any skill off for everyone or for one employee. The owner's own are in the data folder
  and so in every backup.
- **Notes across a clear:** when a session is cleared the office writes `last-session.md` in the employee's
  folder, with the cleared session's compact summary and the paths of the last ten transcripts. The Rules part
  of `memory.md` has its own cap (48 KB unless changed in Settings); Rules are never moved, so past the cap the
  employee is told once a day to tidy them.
- **Move:** `office backup`, `office restore` with a report, backups on a schedule (Settings), and one installer
  for macOS and Ubuntu/Debian (`./install.sh --restore FILE` brings an office back on any machine). See
  `docs/install.md`.

The first release closed on 17 November 2026 with a demonstration: The Office ran as a systemd service in a Linux
container, a team of five built a small site (with a temp and a hire the owner approved), the server was killed
mid-turn and carried on, and a backup was restored on a second Linux machine at a different path, where the
manager answered from its old session.

## Not yet tried for real

These exist and have tests where a test is possible, but nobody has run them for real yet:

- `--system` (Ubuntu/Debian, system folders, its own user).
- The one-line install on macOS. (On Linux it was run for real, without a service.)
- `office update` on an installed office with a service.
- A tool server from outside (Settings, Tool servers) with the real Claude Code.
- A backup made on Linux restored on a Mac. (Mac to Ubuntu was done and works.)
- The phone pages on an iPhone or Android phone with a live terminal: dragging to scroll the terminal,
  the Memory view, and the Interrupt button.
- What `docs/codex.md` and `docs/opencode.md` list under their known gaps.

## Known issues

- The floor picture, three overlaps: at about 1280 pixels wide the manager's robot covers part of the
  "THE OFFICE" sign; the manager's name label nearly touches the robot in front of it; the first row
  of robots stands over the lower edge of the cabin, front desk and coffee areas.
- The floor has no second room: past about 36 desks the rows just keep adding.
- `npm test` in a sandbox that blocks terminals: the terminal employee test times out
  ("waiting for the terminal to open"). It passes in an ordinary shell.
- A project's own `.claude/skills` are not loaded; only the office's skills are.

## Try it by hand

Without the installer. Needs Node.js 22.18 or later and a Claude plan token from `claude setup-token`.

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

Kill the `serve` process mid-job and start it again: the employee carries on in the same session.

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

The live scripts make real turns, so they spend your plan's usage.

## How it was built

- `constitution.md`: the rules for the whole project.
- `specs/001-first-release/spec.md`: what the first release does.
- `specs/001-first-release/plan.md`: how it is built, in 7 steps.
- `docs/codex.md`, `docs/opencode.md`, `docs/opencode-plan.md`, `docs/opencode-trial.md`: the Codex and OpenCode
  engines, and how OpenCode was planned and tried.
- `poc/`: the proof runs done before the spec.
