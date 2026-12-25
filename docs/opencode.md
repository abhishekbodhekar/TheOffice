# OpenCode employees

An employee can run on OpenCode instead of Claude. Each OpenCode employee has its own `opencode serve`, started
by the office on this machine only. It uses the office's own OpenCode login and whatever model that login offers.
The standing text, mail, tasks, handoff and memory are the same as for a Claude employee. How it was built and
tried: `docs/opencode-plan.md` and `docs/opencode-trial.md`.

## Setting one up

1. Install OpenCode: Settings, Engines, **Install** (or `office engines install opencode`). The office puts its own
   copy of the version it was tried with (1.19.6) in its data folder, `engines/opencode-1.19.6`, and runs that one.
   An `opencode` 1.19.6 on the PATH (`npm i -g opencode-ai@1.19.6`) also works when the office has no copy of its
   own. The office starts no other version, and not the 2.x line; Settings, OpenCode, says which one is in use. Optional: `sudo apt install ripgrep`, or OpenCode downloads its own copy on first use.
2. Log the office in: Settings, OpenCode. Pick the provider (OpenCode Go is first), paste its API key and press
   **Log in**. Each logged-in provider has a **Log out** button.
   - **Where the key goes.** OpenCode's own login file in the office's OpenCode folder, `opencode-home` in the data
     folder, apart from your personal `~/.local/share/opencode`. The office passes the key straight to OpenCode: it
     is never shown again, logged or put in a backup.
   - **Employees pick it up.** Background turns start a fresh OpenCode each time. An employee running as a terminal
     has its OpenCode started again once it is idle.
   - **Sign-ins that are not a key** (ChatGPT, GitHub Copilot) are on the server's command line. Settings shows these
     commands with the office's paths filled in:

     ```
     XDG_DATA_HOME=<data folder>/opencode-home/data opencode auth login
     XDG_DATA_HOME=<data folder>/opencode-home/data opencode auth logout
     ```
   - **Without a login,** OpenCode still offers its own free models. Settings says so ("no OpenCode login").
3. Hire. On the Team page, choose New employee, then the engine OpenCode.
   - **The model list** is the login's providers' models, written `provider/model`. Leave it at OpenCode's default
     or pick one. The default is the first model of a logged-in provider, and OpenCode's free model only when there
     is no login. Settings shows which.
   - **From the command line:** `office hire --name N --role "R" --engine opencode [--model provider/model]`.

The engine is chosen at hire and cannot be changed later. An OpenCode employee runs in the background, or as a
terminal (Runs as, on its form; `office set --runtime terminal` from the command line). Switching between the two
keeps its conversation.

## What they get

- **Standing text, mail, tasks, handoff and memory**, as a Claude employee. The standing text is written to a
  file OpenCode reads again for every turn.
- **The office's tools**, as `office_*`, from the office's own tool server. They reach the office only as this
  employee.
- **The owner's outside tool servers.** A command one is started by OpenCode; an address one is reached by it.
  None of them gets the server's password, settings file or database, and none but the office's gets the way back
  to the office. The record names their calls `mcp__<server>__<tool>`, as Claude's does.
- **The office's skills.**
  - **What is offered:** the starters in the code's `skills` folder and the owner's own in the data folder. An
    owner's skill with a starter's name replaces it.
  - **What is off:** a skill switched off for the employee is refused by name. So is OpenCode's own built-in skill.
  - **What is not read:** `~/.claude`, `~/.agents` and a project's `.claude` or `.agents` skills.
- **The project's instructions.** The working copy's `AGENTS.md` is read. When there is none, `CLAUDE.md` is
  read instead.

## What holds them

- **The office's guard.** A plugin the office writes into OpenCode's global plugin folder.
  - **Every call is judged.** It sends every tool call to the office before it runs, the employee's own and its
    subagents', and the office judges it as this employee. That covers shell commands, reads and writes, OpenCode's
    patch tool (each file in the patch as a write to that file), tool servers and subagents.
  - **Fail-closed.** No answer from the office means no.
  - **No guard, no turn.** A server whose guard did not say hello gets no turn.
- **Shell environment.** Before each shell command the guard blanks OpenCode's folders, its settings file, its
  database, its password and the way back to the office. So `env` shows none of them, and git, npm and the like
  see the machine as usual.
- **Secrets.**
  - `opencode-home` holds the office's login and every employee's settings, so it is out of bounds for every
    employee.
  - Your own `~/.config/opencode` and `~/.local/share/opencode` are a question to you.
  - The server's variable names are refused in commands, as is any process's environment file under `/proc`.
- **No sandbox.** Unlike Codex, OpenCode runs commands with no sandbox. An OpenCode employee is held as a Claude
  employee is: by the boundary, not by a sandbox.
- **No questions to nobody.** OpenCode's question tool is off. Employees ask through the office's `ask_owner`.
- **Nothing unattended.** The models list fetch, update checks, sharing, language servers and formatters are off.
  The plugin package OpenCode would install itself is installed once by the office.

## Permission levels

The levels are given to OpenCode as its own permission rules, and the office's guard judges every call before
them.

| Level | Claude employee | OpenCode employee |
|---|---|---|
| ask | Shell commands off the everyday list are put to the owner. | Reading, searching and editing files, skills, the office's and the tool servers' tools run. Everything else is asked: commands (the everyday ones are answered by the office at once), the web, subagents. |
| auto | Claude Code's own checker decides. | OpenCode has no such checker. Everything runs, except leaving the working copy (the employee's own folder is not leaving) and the same call over and over: those are put to the owner. |
| all | Nothing is asked. | Nothing is asked. |

The file boundary holds at every level. The known limit at "ask" in `docs/codex.md` applies here too: an everyday
command that writes outside the data folder runs without a question.

## As a terminal: the employee's kept server

An OpenCode employee set to run as a terminal has one `opencode serve` kept running by the office. The Terminal
tab shows OpenCode's own terminal app viewing it:
`opencode attach <address> --session <conversation> --dir <working copy>`.
The server's password goes in the app's environment, never on its command line.

- **Typed turns.** What you type there is a turn of yours in the employee's conversation: it shows in the record
  as typed in the terminal. The office's next turn waits for it to end. A typed turn OpenCode says nothing more
  about for 15 minutes is let go, and the office logs that.
- **Questions on both sides.** A question shows in the terminal app and on the Front desk (the Asks page).
  Whichever is answered first closes the other. One nobody answers within 10 minutes is refused.
- **The model.** The office's turns use the model set on the Team page. The terminal app picks its model from the
  conversation's last message when it opens, so after a change it may still show the old one, and what you type
  runs on that. Switch it in the app with Ctrl+X then M, or `/models`.
- **Restarts.** A new model, level, tool, tool server, skill setting or folder starts the server again once it is
  idle. A new standing text does not.
- **Scrolling.** The mouse wheel or a finger drag scrolls the app's messages, and so do PageUp and PageDown.
- **A server that ends** by itself is reported and started again.
- **Back to the background.** A background turn stops the kept server and its terminal app first.

## Backups

A backup keeps each OpenCode employee's conversations: its database in `opencode-home/db`.
- **How it is copied.** The database may be open, so a consistent copy is taken with SQLite's `VACUUM INTO`.
- **Where it goes.** The copy is staged in `opencode-db/` in the data folder for the backup and removed after.
- **On a restore** the copies go back into `opencode-home/db`.
- **What is never kept:** the login, the employees' settings files, the logs and caches. OpenCode's own
  sign-in tables in the database (`account`, `account_state`, `control_account`, `credential`, `session_share`)
  are emptied in the copy, with secure delete and a vacuum, so none of their bytes reach the backup.
- **If a copy fails,** the database is named in the backup's list of what was left out, and the backup goes on.

When an OpenCode employee's session is cleared, `last-session.md` lists the office's own record of its sessions
(`employees/<id>/events/`). OpenCode's own copy is in the database, which employees do not open.

## Known gaps

- **Tested so far:**
  - The tests use a stand-in for `opencode serve`, built from recordings of the real 1.19.6.
  - Real OpenCode 1.19.6 was checked by hand with a scripted model (no login, no cost): the guard, the levels, the
    tools and skills, the terminal app, scrolling and Settings.
  - Live on the floor (17 Dec), one employee on a free model as a terminal: mail in and out, the office skill,
    writes and edits of its own files, writes and edits into a colleague's folder refused, everyday commands
    answered at once, other commands asked and answered in the terminal app, a typed turn followed at once by mail.
  - **Not yet seen:** OpenCode's `apply_patch` tool on a real `gpt-` model (it needs an active OpenCode Go plan).
- **An ended plan looks logged in.** Settings shows a provider as logged in when its key is saved; it cannot tell
  whether the plan behind the key is still paid. The first sign is a turn failing ("Your OpenCode Go subscription
  has ended"). After five failures in a row the office stops the employee and keeps its mail; start it again on
  another model.
- **Typed turns are not counted in usage**, only the office's own turns. The same holds for Claude and Codex
  terminals.
- **At "ask"** OpenCode asks about every command, `ls` too. The office answers the everyday ones at once, but the
  terminal app may show a dialog for a moment.
- **The server is reachable on 127.0.0.1** by anything on the machine. Its password keeps others out, but every
  employee runs as the same user. The boundary refuses a process's environment file and the guard blanks the
  password in commands: a boundary, not a sandbox.
- **Two of OpenCode's server routes run commands without the guard:** the terminal app's `!command` and its
  pseudo-terminal. The model cannot call them, and the office never does. A `!command` you type is your own act.
- **Memory:** one OpenCode process per OpenCode employee, about 270 MB idle and up to 550 MB after a dozen turns.
- **Other sessions are not followed.** A session you open in the terminal app with `/new` is not recorded; the
  employee's conversation stays the office's.
- **No `/compact` from the office.** OpenCode compacts its own sessions when they fill, and that shows in the
  record. The office's `/compact` is refused plainly.
- **`office hire --model`** on the command line does not check the `provider/model` form; the pages do.
