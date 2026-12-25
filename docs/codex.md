# Codex employees

An employee can run on OpenAI's Codex instead of Claude. Its turns go through `codex app-server`, on the
office's own ChatGPT login. The standing text, mail, tasks, handoff and memory are the same as for a Claude
employee.

## Setting one up

1. Install Codex: Settings, Engines, **Install** (or `office engines install codex`). The office puts its own copy
   of the version it was tried with (0.180.0) in its data folder, `engines/codex-0.180.0`, and runs that one. A
   `codex` on the PATH is used only when the office has no copy of its own; another version runs with a warning.
   See "Engines" in the README. On Linux, also install bubblewrap (`sudo apt install bubblewrap`). Without it, a
   Codex turn refuses to start.
2. Log the office in, once: Settings, Codex, **Log in with ChatGPT**. The page shows a link and a one-time
   code; open the link on any device (a phone works), sign in to ChatGPT and enter the code. The page notices
   by itself when it is done. A code nobody enters runs out after 15 minutes. **Log Codex out** is on the same page.

   The login is kept in the office's own Codex folder, `codex-home` in the data folder, separate from your
   personal `~/.codex`. The page shows the ChatGPT plan, never the login's email. Without a browser, the same
   login works on the server's command line (Settings shows it with the office's paths filled in):

   ```
   CODEX_HOME=<data folder>/codex-home codex login --device-auth
   ```

3. Hire: on the Team page, New employee, choose the engine Codex. The model list is Codex's own; leave it at
   Codex's default or pick one. From the command line: `office hire --name N --role "R" --engine codex [--model M]`.

The engine is chosen at hire and cannot be changed later. A Claude conversation cannot carry on in Codex,
nor the other way round.

A Codex employee runs in the background, or as a terminal (Runs as, on its form; `office set --runtime terminal`
from the command line). As a terminal its Terminal tab shows Codex's own terminal app, where you can watch and
type. Switching between the two keeps its conversation.

## What they get

- **Standing text, mail, tasks, handoff and memory**, as a Claude employee.
- **The office's skills.** Codex reads them where the office keeps them: the starters in the code's `skills`
  folder and the owner's own in the data folder. A skill switched off for the employee, in Settings or on its
  form, is off for Codex too. An owner's skill with a starter's name replaces that starter. Codex's own
  bundled skills are off: they are kept in `codex-home`, which no employee may read.
- **The project's instructions.** Codex reads a project's `AGENTS.md`. When there is none, it reads `CLAUDE.md`,
  so a project written for Claude employees works for Codex ones.

## What holds them

- **The office's file boundary.** The office puts a hook in `codex-home/config.toml` and has Codex trust it.
  If Codex does not load and trust the hook, the turn does not start. The hook sees:
  - every shell command, under the same rules as for Claude;
  - every office tool call;
  - every file edit Codex makes with its own patch tool. Each file in the patch is judged as a write to that
    file, so a patch into a colleague's folder is refused or put to the owner.
- **The working folder is untrusted for Codex.** Every app-server the office starts is told so on its command
  line (`-c projects={"<folder>"={trust_level="untrusted"}}`), which holds over a trust saved in Codex's settings.
  Codex then never loads the folder's own `.codex` settings (its config, its hooks), files an employee could
  write. It also means Codex's terminal app does not stop at "Trust this folder?" when the Terminal tab opens;
  before, it did (0.177.4 and 0.180.0), and "Trust and continue", its only way on, let those files load. The
  office sets the approval policy and the sandbox itself, so these do not change. Seen on real Codex 0.180.0
  with a stand-in model: the tab opens on Codex's input, and a model named in the folder's `.codex/config.toml`
  is not used (it is when the folder is trusted).
- **Codex's sandbox.** Commands run sandboxed (`workspace-write`). They can write only in the working copy and
  the employee's own folder. A step outside the sandbox is a question to the office, answered by the
  employee's permission level.
- **Git.** On a git project the sandbox also lets the employee write what a commit in its working copy needs:
  its own entry under the repository's `.git/worktrees`, and `.git/objects`, `refs` and `logs`. So it can
  commit, fetch and pull with rebase on its branch. The repository's config and hooks stay read-only: a hook
  would run for everyone. Git then prints a harmless "Unable to create … packed-refs.lock" now and then.
  Deleting a branch and `git stash -u` fail in the sandbox; they are a step outside it.
- **Secrets.** `codex-home` holds the office's ChatGPT login and every Codex conversation, so it is out of
  bounds for every employee, as Claude's folder is. So is `~/.codex`.
- **Web search.** Codex's built-in web search is off. Codex employees reach the web through their shell and
  the office's tools, as Claude employees do.

## Permission levels

| Level | Claude employee | Codex employee |
|---|---|---|
| ask | Shell commands off the everyday list are put to the owner. | Same, through the hook. A command that then also needs to leave the sandbox is asked about a second time. |
| auto | Claude Code's own checker decides. | Codex has no such checker. Sandboxed commands run; a step outside the sandbox is put to the owner. |
| all | Nothing is asked. | Nothing is asked. Steps outside the sandbox are allowed, but commands still start inside the sandbox. |

The file boundary holds at every level, for both engines.

**Known limit at "ask": writes outside the data folder.** The everyday list goes by the command's name, not
by the paths it touches. So an everyday command such as `touch /home/<you>/file` runs on a Claude employee
with no question, even though it writes outside the office's data folder. A Codex employee is asked, because
its sandbox stops the write. The boundary still keeps the login, the keys and colleagues' folders out of reach
for both engines. (Seen in the parity check, 16 Dec.)

**Network and reading.** These are the same at every level and for both engines. Commands can reach the
network and read the disk; the boundary keeps the login, the keys and colleagues' folders out of reach.
Codex's sandbox could narrow reading further. The office does not use that yet, so that the two engines
behave alike.

## As a terminal: the employee's own app-server

A Codex employee set to run as a terminal has one `codex app-server` of its own, started by the office. The office's turns go to it, and
Codex's terminal app will view it. The office never starts a second Codex for that employee, because Codex
lets only one process write a conversation. A background turn first stops the employee's app-server and
waits for it to exit.

**The Terminal tab.** It runs Codex's terminal app as a viewer of that app-server:
`codex --remote unix://<checked socket> -C <working copy> resume <conversation>`.
The terminal app runs no tools itself. What the owner types there becomes a turn on the app-server, under the
office's hook and sandbox. The sandbox settings are not given to the terminal app: Codex 0.177 refuses extra writable
folders with `--remote` and `-s`/`-a` when resuming a remote conversation. The extra folders and network are set on the
app-server; the sandbox and approval policy are the conversation's, set by the office's turns. A terminal app that ends at once has its reason written to the office's log
(`terminal-problem`). It opens once the conversation has had a turn, because Codex cannot resume a conversation
that has none. A terminal app that ends is started again; one that ends at once waits a little longer each time.

**One connection.** The office keeps one connection open to the app-server, with the employee's conversation
on it. Every office turn runs on that connection, and the office sees the turns typed in the terminal app too:
- A turn typed in the terminal app goes into the employee's record as typed by the owner, not inside an office
  turn. The office knows which turn is its own by the turn's id.
- An office turn waits until a typed turn has ended, but not for ever: a typed turn Codex has said nothing about
  for 15 minutes is let go, and the office logs it (`terminal-problem`, with the turn's id and the last event
  heard). A typed turn at work keeps sending events, so it is waited for however long it runs.
- A question to the owner closes when Codex no longer waits for it: when Codex ends the call (the hook goes),
  or when the office turn it came from ends. Until then it holds the employee's mail, as for a Claude terminal.
  (Seen 16 Dec: Codex ended a call still waiting on the owner, and its question stayed open for 10 minutes.)
- A cut office turn is asked to stop. If it has not stopped 5 seconds later, the app-server is stopped, which
  always ends it, and is started again when the employee is next needed.
- When the employee's standing text, model, level, skills or tools change, the app-server is started again once
  no turn is running on it.

**Where it listens.** The office asks for a socket at `codex-home/run/<employee>.sock`. Codex always makes
that path a link to `/tmp/codex-daemon-<uid>/<sha256 of the path>`, whatever the path's length, so the real
socket is always under `/tmp`. That folder is Codex's own, the one its daemon uses too. Codex makes the
folder `0700` and the socket `0600`.

**Checks.** Before connecting, the office checks the real place with `lstat`. The folder and the socket must
be this user's, the folder `0700`, the socket `0600` and a socket. If not, the app-server is stopped and the
turn fails with the reason.

**Stopping.** The app-server is stopped, and waited for, at these times:
- when the employee goes back to the background;
- when the employee is archived or deleted;
- when the office stops.

After a crash, the office removes the link and the socket and lock it pointed to. It removes them only if
they sit in a `codex-daemon-<uid>` folder that passes the checks. It removes nothing else under `/tmp`. An
app-server that an earlier run of the office left running is ended if its process id and start time match
the ones the office wrote down. Otherwise it is left alone and not trusted.

**Known limit: an employee can reach the socket.** Every employee runs as the same user as the office. The
boundary refuses the link inside `codex-home`, but not `/tmp/codex-daemon-<uid>` itself. It passes
`ls /tmp/codex-daemon-<uid>`, and it passes a command that connects to a socket there. So any employee could
find a Codex employee's app-server and speak to it. The same holds for the owner's own Codex daemon, whose
sockets share that folder.
- At "ask", such a command is off the everyday list, so it is put to the owner.
- At "auto" and "all" it runs.
- Codex's own sandbox gives no protection here: it lets commands write in `/tmp` and reach the network. This
  was reasoned, not tested against a live sandbox.

The checks above stop the office from using a socket someone else made. They do not stop a colleague
connecting to one. (Checked with the boundary function, 16 Dec. No fix is built.)

**Esc and a decline are not the same.** A question about stepping outside the sandbox goes both to the office
(the Asks page) and to the terminal app. The first answer counts, and the other prompt clears. A late
answer is ignored. But pressing Esc in the terminal app declines the step *and interrupts the turn*, while a
decline from the office lets the turn carry on: Codex is told the step was refused and keeps going. (Seen with
real Codex 0.177.4, 16 Dec.)

## Backups

A backup keeps `codex-home/sessions`, the Codex conversations. It never keeps the login (`auth.json`) or
Codex's settings.

## Known gaps

- **Checked live on Codex 0.180.0** (25 Dec, signed in, in a throwaway office, the office's own copy of Codex):
  - In the background: a turn that wrote a file, called an office tool, was refused a write into a colleague's
    notes (put to the owner, who said no) and mailed the owner. The next turn was on the same conversation, and
    the tokens were counted.
  - As a terminal: a mail turn through the employee's app-server. The Terminal tab showed the conversation, and a
    line typed there was answered (logged `terminal-typed`).
- The background turn's tests use a stand-in for `codex app-server`. Real Codex runs have been checked only
  by hand.
- The hook's view of a patch was read from Codex's own hook schema. It has not been seen on a live patch yet.
- Skills, the model list, the login status and `CLAUDE.md` were checked against real Codex 0.177 without a
  login (`skills/list`, `model/list`, `account/read`, and `thread/start`'s list of loaded instructions). A
  logged-in turn that opens a skill comes with the live check.
- The app-server host was tested with the stand-in. Against real Codex 0.177.4 without a login (a fake model)
  these were seen:
  - the socket's place and modes;
  - the terminal app joining a conversation the office started;
  - one answer winning;
  - the update prompt staying off.

  The host code itself has not run against real Codex yet. Seen with real Codex 0.177.4 (16 Dec): the terminal app refuses `-c sandbox_workspace_write.writable_roots`
  with `--remote`, and (seen live, once signed in) `-s`/`-a` when resuming a remote conversation; the app-server takes the roots.
  A check without a login stops at the sign-in screen before these refusals, so it proves nothing about the arguments. Not yet seen: the
  terminal app using those sandbox settings for the turns typed there; a typed turn's events reaching the office's connection with their turn id; the shape of the user
  message item.
