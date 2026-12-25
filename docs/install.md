# Install

## The quick way: install.sh (macOS, Ubuntu, Debian)

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/abhishekbodhekar/TheOffice/main/install.sh)"
```

It fetches the newest version into `~/.the-office/app` (git is installed first when it is missing on
Ubuntu/Debian). Options go after a name, as in `... install.sh)" install --system`. From a clone of the
repository, `./install.sh` does the same with the clone's own code.

It installs Node.js when it is missing or too old, builds the browser pages, and makes the office. A first
install asks for the data folder (home installs; the default is `~/office-data`), the owner's user name and
password, and the Claude token (optional; Enter skips it). Each question shows its default. A later run keeps
what is in the settings file and does not ask again; to be asked again, remove that line from the file.

- **In your home (macOS always, Ubuntu/Debian by default):** it runs as you from `~/.the-office/app` (or the
  clone), the data in the folder you chose (`~/office-data` by default), the settings in
  `~/.the-office/office.env`, and an `office` command in `~/.local/bin`. A service keeps it running:
  at login on macOS, at boot on Linux (systemd, which needs sudo once). `--service` or
  `--no-service` skips the question.
- **System folders (Ubuntu/Debian, `./install.sh --system`, or answer 2 when asked):** the code goes
  to `/opt/the-office`, the data to `/var/lib/the-office`, the settings to
  `/etc/the-office/office.env`, and a systemd service runs it as the user `office`. Choose this
  when employees should not be able to reach the files of your own account.
- **Update:** `office update` moves to the newest version (a git tag such as `v1.1.0`) and runs the installer
  again; running the install command again does the same. On a clone of `main`, `git pull`, then `./install.sh`
  again (`office update` leaves code that is newer than the newest version as it is). Nothing is asked twice,
  the data is kept, and it stays installed the way it was.
- **Remove the service:** `--uninstall` (`./install.sh --uninstall` in a clone). Data, settings and code stay.
- Without a terminal (a script, a container) give the values in the environment:
  `CLAUDE_CODE_OAUTH_TOKEN`, `OFFICE_PASSWORD`, and optionally `OFFICE_USER`, `OFFICE_PORT`, `OFFICE_HOST`.

The rest of this page is the same install by hand, and day to day use.

# By hand on a Linux server

Needs: Linux with systemd, Node.js 22.18 or later, git, tar.

## First install

```sh
sudo useradd --system --create-home --home-dir /var/lib/the-office office
sudo git clone https://github.com/abhishekbodhekar/TheOffice.git /opt/the-office
cd /opt/the-office
sudo npm ci
sudo npm run build:web                      # builds the browser pages into web/dist

sudo mkdir -p /etc/the-office
sudo cp deploy/office.env.example /etc/the-office/office.env
sudo chmod 600 /etc/the-office/office.env
sudo nano /etc/the-office/office.env        # set the token and the owner's password

sudo -u office env OFFICE_DATA=/var/lib/the-office /opt/the-office/bin/office init
sudo cp deploy/the-office.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now the-office
sudo systemctl status the-office
```

Open `http://<server>:4700` from a machine that can reach it. The server listens
on `OFFICE_HOST`; keep it on a private network, or put a reverse proxy with HTTPS
in front.

If employees push to a git remote, give the `office` user an SSH key or a token.
That access belongs to the server, not to the data folder.

## Day to day

```sh
sudo systemctl restart the-office           # employees mid-turn carry on after a recovery notice
journalctl -u the-office -f                 # the server's own log
sudo -u office env OFFICE_DATA=/var/lib/the-office /opt/the-office/bin/office tree
```

## Back up

- In the browser: Settings, Backups: make one and download it.
- Or on the command line:

```sh
bin/office backup                                                                    # home install
sudo -u office env OFFICE_DATA=/var/lib/the-office /opt/the-office/bin/office backup # system install
```

Safe while the server runs: new turns are held, running turns get up to two
minutes to end (`--wait SECONDS` changes that), the rest are cut and told so, and
the floor carries on when the file is written. The file lands in
`<data>/backups/` unless `--out FILE` names another place. Copy it off the machine.

A backup holds the office, not the code: employees, their notes and conversations,
mail, tasks, schedules, settings, skills. It leaves out other backups and the whole
`projects` folder (every clone and every employee's working copy), and it never holds
the Claude token. For each project it notes the name and the remote address, without
any name or password written into that address. Of Codex's folder (`codex-home`, for Codex employees) it
keeps only the conversations: never its login (`auth.json`) or its settings. Of OpenCode's folder (`opencode-home`,
for OpenCode employees) it keeps only the conversations, a consistent copy of each employee's database: never
its login, the employees' settings, logs or caches. It leaves out the office's own copies of Codex and OpenCode
(`engines`): after a restore on another machine, install them again from Settings, Engines.

So before a backup that matters, have the work pushed. What a restore cannot bring back:

- commits that were never pushed (each employee works on its own branch, `office/<id>`),
- files changed or made but not committed,
- the code of a project that has no remote address. It comes back as an empty project.

`office backup` says how many projects will be cloned again and names any without a
remote. The office's own backups folder keeps the newest ones, up to "Backups kept"
in Settings (7 unless changed); a file written elsewhere with `--out` is never deleted.

Inside the employees' folders a backup also leaves out what a tool makes again:
`node_modules`, `.cache`, Playwright browser folders, Python caches and environments
(`__pycache__`, a `venv` with `pyvenv.cfg`), and build caches (`.next`, `.turbo`,
`.parcel-cache`, `.vite`), and reviewers' checkouts (`employees/<id>/review/<name>/`
holding a `.git`, made with `git clone --shared` from the project's repository). It also leaves out any file there larger than "Leave out
files larger than" in Settings (100 MB unless changed, 0 for no limit), and the paths
you list under "Left out of backups". Notes, mail, uploads and conversations are never
left out for their size. Each backup names what it left out and its size: `office
backup` prints it, the Settings page shows it under the backup, and the backup's
manifest lists it.

The office has one browser for everyone: Playwright's Chromium in the server user's
`~/.cache/ms-playwright`, outside the data folder and so never in a backup. On a new
machine install it once, as the server's user:
`npx playwright@1.58.0 install --with-deps chromium` (it asks for sudo for the system
libraries and fonts).

## Restore, or move to another machine

Copy the backup file (`office-<time>.tar.gz`) to the machine, then:

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/abhishekbodhekar/TheOffice/main/install.sh)" \
  install --restore /path/to/office-<time>.tar.gz             # add --system for system folders
```

From a clone, the same is `./install.sh --restore /path/to/office-<time>.tar.gz`.

That one command installs what is missing, asks for the Claude token (a backup never
holds it), stops the service if one runs, brings the office back, and starts it again.
It works on a new machine and over an office that is already there. A data folder that
was there is not deleted: it is kept beside the new one as `<data>.before-restore-<time>`.

- Log in with the user name and password of the machine the backup came from.
  Browsers have to log in again.
- The report of what came back is printed and saved as `<data>/restore-report.json`:
  anything missing or changed, which employees were cut for the backup, what to do next.
- Each project is cloned again from its remote, so the machine needs git access to it
  at that moment. A project that could not be cloned is named in the report with the
  command to run once access is there: `office project add NAME --git ADDRESS`.
- Every employee gets a new working copy on its first turn. A branch it had pushed is
  taken up again; anything it never pushed is gone. Tell the floor manager that this is
  a restored office, and have each lead check its notes against what is on the remote
  before work goes on.
- The data folder may be at a different path than before, and a backup from a home
  install restores into a system install and the other way round.
- If you started the server by hand, stop it first (Ctrl+C); the installer refuses
  to restore under a running server.

By hand, without the installer: stop the server, then

```sh
bin/office restore /path/to/office-<time>.tar.gz --replace    # home install
```

`--replace` is needed when the data folder is not empty; the old folder is kept beside it.
On a system install the user `office` cannot rename `/var/lib/the-office`, so use the
installer there, or move the old folder away as root first and restore without `--replace`.

## Logging in to Claude: no token needed

A new office does not need `CLAUDE_CODE_OAUTH_TOKEN`. Michael and every new employee run as a live terminal
and use the office's own Claude login:

1. Open Michael in the browser, switch to **Terminal**, and run `/login` once.
2. The login is kept in the office's own Claude folder (`claude-home` in the data folder; on macOS the secret
   goes to the keychain). Every terminal employee shares it, Remote Control works with it, and it is not
   copied into backups.

Only employees that run as **SDK** (in the background, no terminal) need the token from `claude setup-token`.
Save it in **Settings → Claude token**; it is kept in `claude-home/.office-token`, readable only by the
server's user, never shown again and left out of backups. A token in the server's environment still works; a
saved one wins. Choosing SDK for an employee while no token is set is refused with a message.

Terminal employees never use the token, in any office: they always use the office's own login. In an office
made before this change, employees keep the way they ran; after updating, run `/login` once in a terminal.

## What the office enforces in code

- **File boundaries.** Before every tool call, at every permission level: an employee may write only in its own
  folder and working copy; colleagues' folders and the office's own files are read-only; the office's login,
  saved token and password file cannot be read; a write outside the data folder is a question to you. A shell
  command that names a colleague's folder is a question only when it could write there (rm, mv, sed -i, output
  sent into it, cp or ln aimed at it, git that changes their working copy); reading their files, running their
  scripts and copying or linking from them are not. This
  reads the call as text. It is not an operating-system sandbox: a shell command that hides a path is not seen.
- **Reviews.** A `done` that names commits of a git project opens a review for whoever it was sent to. Only that
  reviewer closes it (`review_close`): accepting needs what was read and what was run, sending back names what to fix,
  and the author is told. A `git push` to `main` or `master` of commits that no accepted review covers is a question
  to you, at every permission level; a rebased copy of a reviewed commit still counts as reviewed. The records are in
  `reviews.json` in the data folder. Merge commits and merges into main made without a push are not checked, nor a
  push hidden from the text (`sh -c "git push ..."`) or a bare `git push` from a branch whose upstream is main. A
  squash merge makes a new change, so it is asked about until reviewed.
- **Notes upkeep.** `handoff.md` keeps its newest 12 sections and `memory.md` stays under 48 KB. What is taken
  out moves, word for word, to `handoff-archive.md` and `memory-archive.md` beside it; the Rules section never
  moves. Employees search notes and archives with the `memory_search` tool.
- **Token budgets** (Settings; off until you set a number). Per 24 hours, for the office and for each employee,
  counted as input + output + cache-write tokens. Over a budget no turn starts, except when you write to the
  employee yourself.
- **Temps.** A temp that does nothing for 30 minutes without reporting done is removed; its work stays on its
  branch and its starter is told.
- **Backups on a schedule** (Settings; off until you set the hours). The newest backups in the office's
  backups folder are kept, up to "Backups kept" (7), whoever made them.

## Before you put it on the internet

The server listens on this machine only (`127.0.0.1:4700`). To reach it from elsewhere, put a reverse proxy
with https in front of it; do not set `OFFICE_HOST=0.0.0.0` on an open network.

- **Tell the office it is behind https.** Either have the proxy send `X-Forwarded-Proto: https` (nginx:
  `proxy_set_header X-Forwarded-Proto $scheme;`) or set `OFFICE_HTTPS=1` in the settings file. The login cookie
  is then sent over https only.
- **Pass the visitor's address.** Have the proxy send `X-Forwarded-For` (nginx:
  `proxy_set_header X-Forwarded-For $remote_addr;`). Wrong passwords then lock only the address they came from.
- **Pass WebSockets** for `/ws` and `/term` (nginx: `proxy_set_header Upgrade $http_upgrade;` and
  `proxy_set_header Connection "upgrade";`), and keep the `Host` header (`proxy_set_header Host $host;`).
- **Use a long password.** There is one owner and one password; five wrong tries lock that address for five minutes.
- **Prefer the system install** on a shared or cloud machine: employees then run as their own user and cannot
  reach your files. In both installs the service cannot gain root through sudo.
- **Permission level.** Keep "ask" unless you trust every project and every instruction the employees read.
  The file boundaries hold at every level, but they read each call as text and are not a sandbox.
  At "ask", the everyday commands (such as `touch`, `cp`, `mv`) are judged by name, not by path, so a Claude
  employee can run one that writes outside the office's data folder without a question.
- **Backups.** Set a schedule in Settings and copy the files off the machine. A backup holds no token or password.

