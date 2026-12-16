# Codex employees

An employee can run on OpenAI's Codex instead of Claude. Its turns go through `codex app-server`, on the
office's own ChatGPT login. The standing text, mail, tasks, handoff and memory are the same as for a Claude
employee.

## Setting one up

1. Install Codex on the server's machine (tested with 0.177). On Linux, also install bubblewrap
   (`sudo apt install bubblewrap`). Without it, a Codex turn refuses to start.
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

Codex employees run in the background for now. The browser terminal comes later.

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

## Backups

A backup keeps `codex-home/sessions`, the Codex conversations. It never keeps the login (`auth.json`) or
Codex's settings.

## Known gaps

- The background turn's tests use a stand-in for `codex app-server`. Real Codex runs have been checked only
  by hand.
- The hook's view of a patch was read from Codex's own hook schema. It has not been seen on a live patch yet.
- Skills, the model list, the login status and `CLAUDE.md` were checked against real Codex 0.177 without a
  login (`skills/list`, `model/list`, `account/read`, and `thread/start`'s list of loaded instructions). A
  logged-in turn that opens a skill comes with the live check.
