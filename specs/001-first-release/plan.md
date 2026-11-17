# Plan 001: how the first release is built

Status: approved by the owner, 17 November 2026.
Read `spec.md` first. This file says how each thing in it is built.

## 1. Shape

One program, `office`, written in TypeScript on Node.js. It is one long-running
process that does four jobs:

| Part | Job |
|---|---|
| Store | Reads and writes the data folder. The only code that touches those files. |
| Engine | Decides who runs next, runs turns, delivers mail, applies the guardrails. |
| Runtime adapter | The only code that calls the Claude Agent SDK. |
| Web | Serves the browser pages, the login, and a live stream of events. |

The browser pages are React with TypeScript, built once and served as static files
by the same process. There is no second service and no database.

On Linux it runs under systemd (the standard Linux service manager), which starts
it at boot, restarts it if it dies, and stops every child process with it.

## 2. The data folder

Everything is under one folder, given by `OFFICE_DATA`. Every path stored inside it
is relative to it.

```text
<data>/
  office.json            settings: caps, guardrail limits, schedules
  auth.json              owner's username and password hash, login sessions
  registry.json          every employee and temp: fields in section 3
  tasks.json             the shared task list
  messages/              one file per message, kept for good; the feed reads these
  log.jsonl              one line per event; the feed and the audit trail
  usage.jsonl            one line per turn: tokens and estimated cost
  requests/
    hire/                one file per hire request, with its answer
    ask/                 one file per question to the owner, with its answer
  employees/<id>/
    identity.md          written by the app from the registry
    memory.md            the employee's durable facts; rules under a Rules heading
    handoff.md           one section per piece of work in flight
    inbox/               mail waiting to be read
    inbox/done/          mail already delivered in a wake
    events/<session id>.jsonl   every event of every turn, in order (section 4)
    uploads/             files the owner attached, one folder per message
    state.json           status, session id, past session ids, queue, lock
  projects/<name>/
    repo/                the main checkout, or a plain folder when there is no git
    trees/<employee id>/ that employee's own working copy (git worktree)
  claude-home/           Claude Code's own folder (CLAUDE_CONFIG_DIR)
    projects/<employee id>/<session id>.jsonl    transcripts
  backups/               backup files made here; never included in a backup
```

Rules for the store:
- Every write is: write a temporary file, then rename it over the old one. A crash
  never leaves half a file.
- Each file has one writer. The app writes `registry.json`, `state.json`, the
  inboxes and the logs. An employee writes only its own `memory.md` and
  `handoff.md` and its project files.
- The Claude login token is read from the environment (`CLAUDE_CODE_OAUTH_TOKEN`),
  set in the service's own settings file outside the data folder.

## 3. An employee

Fields in `registry.json`:

| Field | Meaning |
|---|---|
| `id` | Fixed for life. Short name plus a few random letters. |
| `name`, `role`, `instructions` | Shown to the employee as who it is. |
| `reportsTo` | Another employee's id, or `owner` for Michael. |
| `isFloorManager` | True for Michael only. |
| `model` | Which Claude model it uses. |
| `project` | The project folder it works in, or none. |
| `allowedTools` | Extra tools or commands it may use without asking. |
| `kind` | `employee` or `temp`. A temp also has `startedBy` and `objective`. |
| `status` | `active`, `paused`, `stopped`, `archived`. |

Live state in `state.json`: whether a turn is running, the current session id, the
list of past session ids, context fill, failed turns in a row, guardrail level, and
the lock. The queue of things waiting to wake it is the `inbox/` folder itself: one
file per item, moved to `inbox/done/` only when the turn that read it ends well.

## 4. A turn

A turn is one call to the Agent SDK's `query()` with:

- `resume`: the employee's session id, or nothing for a first turn.
- `cwd`: its working copy, or its own folder when it has no project.
- an environment holding `CLAUDE_CONFIG_DIR=<data>/claude-home`,
  `CLAUDE_CODE_PROJECT_DIR_NAME=<employee id>` and the login token. Variables from
  the server's own shell are not passed on.
- the standing instructions (section 6) appended to Claude Code's system prompt.
- the office tools (section 7).
- the permission rules (section 9).

The adapter turns the SDK's stream into our own events: turn started, text, tool
used, tool result, question asked, turn ended (with tokens, cost and session id),
turn failed. The engine and the browser see only these events.

**The conversation record.** Every event is appended to
`employees/<id>/events/<session id>.jsonl` as it happens, starting with the wake
message that began the turn and where it came from (owner, mail, schedule,
recovery). This file is what the browser shows when an employee is clicked: the
whole conversation, live and scrolled back. It is our own record, in our own
format, so the page does not depend on the layout of Claude Code's transcript.
The transcript stays the thing a session resumes from. The record is written
before the event is sent to the browser, so a reload never shows less than was
seen.

**Attached files.** A file the owner attaches is saved under
`employees/<id>/uploads/<message id>/` with its own name. The wake message lists
each file's path, size and kind. The employee reads it with its normal file tool,
which shows images as images and reads PDFs. Nothing is pasted into the prompt, so
a large file costs no context until the employee opens it. There is a size limit
per file, set by the owner. Uploads are part of the data folder and of a backup.

**What starts a turn.** Each employee has a queue. Four things add to it:

1. Mail arrives in its inbox.
2. The owner types in its chat.
3. A schedule fires.
4. The server starts and finds the employee was mid-turn (recovery).

When the employee is idle and a run slot is free, the engine takes everything in
the queue and writes one wake message from it. Mail is printed in full with
sender, type, work id and subject. The owner's words are marked as the owner's.
While a turn runs, new items wait and are delivered together when it ends.

**The lock.** Before a turn, the engine writes the lock into `state.json` with the
server's start id and the child process id. One server process holds all locks.
On start, any lock from an earlier server run is stale: the engine kills that
process group if it still lives, then queues a recovery wake.

**Recovery wake.** It tells the employee it was interrupted, that work in progress
may be half done, and to check the real state of its files before carrying on.
This is the behaviour tested in the proof stage.

## 5. Messages

A message is one JSON file: id, from, to, type, subject, body, work id, thread id,
the id it replies to, time, and a hop count.

- Types are `request`, `query`, `propose` (reply expected) and `inform`, `note`,
  `done`, `agree`, `refuse` (no reply expected).
- An employee sends with the `send_message` tool. The app checks the fields, gives
  the id and time, writes the file into the receiver's inbox, and logs it. A bad
  message is refused on the spot with the reason, so the sender can fix it.
- `to` is one employee id, `manager` (the sender's `reportsTo`), `michael`, or
  `owner`. Mail to `owner` shows in the browser.
- Each reply in a thread counts a hop. Past the cap (12) the reply is refused and
  logged, and the sender is told to take it to its manager.
- A reply of a no-reply type to a message of a no-reply type is refused. This is
  what stops a thanks-for-the-thanks loop.
- Until the roster of step 3, each wake lists who is on the floor (name, id, role).
- When the owner gives an employee work in chat, the app sends the employee's
  manager a `note` with the owner's words.

This differs from Munder Difflin in one way: there an agent writes a JSON file
into an outbox and the app picks it up. Here the agent calls a tool. The message
is still a file. The tool was chosen because a malformed file is silently lost,
and a refused tool call is seen and corrected.

## 6. Standing instructions

The same text is given to an employee on every turn. It holds only things that do
not change during the employee's life, so that Claude's prompt cache keeps working.
Anything that changes goes in the wake message.

For every employee:
- Who you are, your folder, the office's folder, who you report to.
- At the start of a session read your handoff file and the rules in your memory
  file. Do not read all of your memory file.
- Keep your handoff section up to date before you stop.
- Put durable facts in your memory file, rules under the Rules heading.
- How to send a message, and which types expect a reply. Never send a message that
  only thanks or acknowledges.
- Take unclear questions to your manager. Ask the owner only for what only the
  owner can give.
- Work in your own working copy. Read-only in anyone else's.
- What a guardrail warning means and what to do when you get one.

For an employee with reports, also:
- You lead these employees. Hand out work as a contract: the goal, the result
  wanted, what to use and what to read, and where the job ends.
- Check the state of your reports shown in each wake. Re-engage anyone stalled.
- You may ask the owner for a new employee with `request_hire`.

For Michael, also:
- You run the floor and do not do the work yourself.
- Prefer an employee already on the floor to a new one.
- You own splitting work across teams, conflicts between teams, and final sign-off.

**Per wake, not standing:** the roster. Michael's wake begins with one line per
employee on the floor. A manager's wake begins with one line per report. Each line
has status, context fill, guardrail level, mail waiting and last activity.

## 7. Office tools

Given to every session as in-process tools, so no extra program runs:

| Tool | Who | What |
|---|---|---|
| `send_message` | all | Send one message. |
| `task_list` | all | Read the shared task list. |
| `task_update` | all | Add a task or change one's status, owner or note. |
| `ask_owner` | all | Put a question, with optional choices, in front of the owner. Holds this employee until answered. |
| `request_hire` | employees, not temps | Ask the owner for a new employee: role, reason, proposed `reportsTo`. It files a request and nothing more. (The spec lets any employee ask, so a lead with no reports yet can ask for its first.) |
| `start_temp` | employees, not temps | Start a temp with an objective; optional copy of self. |
| `roster` | managers, Michael | The current roster on demand. |
| `request_compact` | managers, Michael | Ask the app to compact a report's context. |

## 8. Projects and working copies

- A project is a named folder under `projects/`, with an optional git remote.
- For a git project, `repo/` is the main checkout. Each employee assigned to it
  gets `trees/<employee id>/` as a git worktree on a branch named after it.
- Worktrees are created with relative paths, so they survive a move. After a
  restore the app also runs git's worktree repair as a safeguard. This is not yet
  tested and is on the risk list.
- A temp gets its own worktree and branch. When it reports done, the app commits
  anything left, removes the worktree, keeps the branch if it has commits, and
  tells the starter the branch name.
- Git access (an SSH key or a token) belongs to the server's user account, outside
  the data folder. A restored office needs it set up again.

## 9. Permissions

- Sessions run in the mode that accepts file edits inside the working folders and
  asks for everything else. Permission checks are never switched off.
- Each employee may write only in its own folder and its own working copy.
- An allow list covers everyday commands (git, the common build and test tools,
  reading and moving files). It is `allowedCommands` in `office.json`. Removing
  files, network tools and anything else not on it asks. The owner can add to it
  per employee by answering "allow always".
- Anything not allowed becomes a question in the browser. The owner answers allow
  once, allow always, or deny. The employee waits; the floor carries on.
- A permission question unanswered for a set time is denied, and the employee is
  told nobody was there, so it can try another way or message its manager.
- Where Claude Code's own sandbox works on the server's Linux, it is switched on
  as a second layer. Not yet tested.

## 10. Guardrails

| Guardrail | Rule | Action |
|---|---|---|
| Run slots | At most N turns at once (default 6, set by the owner). | Others wait in line. Owner chat goes first, then mail, then schedules. |
| Loop | The same tool call with the same input 8 times in a row. | Warn, then restrict, then stop. |
| Error storm | 5 failed calls in a row with no progress between. | Same. |
| Spend speed | Output tokens per minute over a set limit. | Same. |
| Stall | A running turn with no event for 15 minutes. Waiting on the owner's answer to a permission question does not count. | Interrupt, tell the manager, try again after a wait; five failed turns in a row stop the employee. |
| Plan limit | Claude reports the usage limit is reached. | Pause the floor, keep queues, resume after the reset time. |
| Temps | Per-employee and floor-wide caps (default 2 and 6). | An extra request is refused with the reason, and the employee tries later or does the job itself. |

A rule that trips cuts the running turn. Warn means the employee is woken with a
notice saying what it did and to change approach. Restrict means its next turn is
told to stop, summarise and wait for its manager. A clean turn steps the level
back down by one. Stop means no more turns until a person
or its manager's request restarts it. Each step tells the manager; a stop also
tells the owner.

Context: the app records context fill after every turn. **Auto-compact:** when a
turn ends with the context at or over a bar, the app compacts that employee
before its next turn. The bar is by tokens: half of a 200,000 token window, or
30 percent of a 1,000,000 token window (the values Munder Difflin uses today;
the owner can change them). The compact carries a standing note on what to keep:
the current task, recent decisions, open questions and file paths in play. A
compact never interrupts a running turn, and happens at most once in 10 minutes
per employee. Claude Code's own compact when the window is nearly full stays on
as the last line. A clear is done by the app: it asks the employee to update its
handoff, ends the session, and starts a new one. The old transcript stays and is
listed under past sessions.

## 11. The browser

| Page | Holds |
|---|---|
| Login | Username and password. |
| Floor | The tree of employees by reporting line with live status. The first page. |
| Chat | One per employee, opened by clicking it. The whole conversation of its session from the record in section 4: every wake with its source, the employee's text, each tool call folded shut and opened with a click to show input and result, questions and answers. Live while a turn runs, scrolls back to the session's start, loads older parts as you scroll. A box to type in, with file attach by button, drag and paste. A path inside the data folder that the employee names is a link to open or download the file. Buttons: interrupt, stop or start, compact, clear. |
| Feed | Every message between employees, newest first, filtered by employee or work id. |
| Asks | Hire requests, permission questions and `ask_owner` questions, each with its answer buttons. |
| Employees | Create, edit, pause, archive, delete. A hire request opens this form filled in. |
| Sessions | Per employee, the past sessions, each readable. |
| Settings | Run slots, guardrail limits, temp caps, schedules, token present or missing, backup now. |

Live updates come over one WebSocket (a connection the server can push events
down). The browser holds no state of its own: a reload shows the same thing.

## 12. Login and safety

- One owner. Username and first password are set on first start from the service's
  settings. The password is stored only as a salted scrypt hash.
- A login gives a session cookie that expires. Logout ends it.
- Five wrong passwords lock login for a few minutes.
- The server listens on an address the owner sets. It is meant for a private
  network. HTTPS is added by a reverse proxy when wanted.
- Every owner action and every guardrail action is written to `log.jsonl`.

## 13. Backup and restore

`office backup`:
1. Stop handing out new turns.
2. Wait for running turns to end, up to a limit; then interrupt the rest and note
   which were interrupted.
3. Write a manifest: app version, format version, time, counts of employees,
   messages, tasks and sessions, and a checksum of every file.
4. Pack the data folder into one file, leaving out `backups/`, a list of build
   folders inside projects that the owner can edit (such as `node_modules`), and
   everything in Claude Code's own folder except the transcripts.
5. Start handing out turns again.

`office restore <file>`:
1. Refuse if the data folder is not empty, unless told to replace it. On replace
   the old folder is kept beside the new one, never deleted.
2. Unpack. Check every checksum against the manifest.
3. Repair git worktrees.
4. Compare the counts with the manifest. Check every employee's current transcript
   is present.
5. Write the restore report: what matched, what is missing, which employees were
   interrupted at backup time.
6. On start, with the token set, interrupted employees get a recovery wake.

An older backup format is read by a newer app. The format version in the manifest
decides which reader is used.

## 14. Build order

Each step ends with tests passing and something the owner can try.

| Step | Built | Shown by |
|---|---|---|
| 1. Engine | Store, registry, one employee, turns, the conversation record, attached files, resume, lock, crash recovery. | Command line: give a job, kill the server, start it, the job carries on. |
| 2. Mail | Messages, the wake, standing instructions, office tools. | Two employees finish a shared job by mail alone. |
| 3. Team | Michael, `reportsTo`, rosters, hire requests, `ask_owner`, tasks. | Michael hands work to a manager who hands it on; a hire request is filed. |
| 4. Work | Projects, worktrees, temps, permissions. | Two employees and a temp change one repository without collision. |
| 5. Guard | Run slots, loop, error and spend rules, stall, plan limit, schedules, compact, clear. | Each rule tripped on purpose in a test. |
| 6. Browser | Login and every page in section 11. | The owner runs steps 1 to 5 from the browser. |
| 7. Move | The Linux service, backup, restore, the report. | The demonstration in section 8 of the spec. |

Steps 1 to 5 are driven from the command line and tests. This keeps the core
complete and proven before any screen is drawn.

## 15. Tests

- **Unit:** the store's atomic writes, message checks, wake text, queue order,
  each guardrail's decision, roster lines, manifest and checksums. No Claude calls.
- **Engine with a fake runtime:** a stand-in adapter plays scripted turns, so
  crash recovery, the lock, slots and delivery order are tested fast and for free.
- **Live:** a small set that runs real turns on the smallest model: resume, kill
  and resume, two-employee mail, a temp, restore at a new path. Run before each
  step is called done.
- **Linux:** the live set and the backup and restore run inside a Linux container
  on the Mac before the real server is used.

## 16. Risks and open points

| Point | State | What settles it |
|---|---|---|
| Anthropic may stop plan logins for the Agent SDK | A change was announced and then paused | The adapter. The second adapter is built (`src/runtime/terminal.ts`): it drives the Claude Code terminal program, as Munder Difflin does, and any employee can be switched to it. |
| Proof ran on macOS only | Closed: the tests and the live checks for steps 1 to 5 and 7 passed in a Linux container (Node 22, 17 November 2026, `scripts/linux-check.sh`) | Run again after any change to the engine. |
| Git worktrees after a move | Fixed, 17 November 2026. A test on Linux (git 2.39) showed that `git worktree repair` left a restored working copy pointing at the old folder, so a commit after a restore went to the old place. The office now rewrites both links itself (`repairWorktrees`) | The backup test, on macOS and on Linux. |
| Claude Code sandbox on Linux | Open | A test in step 4. Without it, permissions rest on the rules in section 9. |
| How the SDK reports a plan usage limit | Read from the SDK's types: a `rate_limit_event` with status `rejected` and a reset time. The floor pause is tested with a fake runtime. It has not been seen live, because the limit cannot be reached on purpose | Watch the first real occurrence; the log line is `plan-limit`. |
| Reading an attached image or PDF through the SDK | Proven, 17 November 2026 (`scripts/live-step1.ts`) | Done. |
| A Claude Code child outlives a killed server | Seen in the step 1 live run. The next start kills the leftover process group before the recovery wake | Done; re-checked on Linux. |
| Claude Code runs a few read-only shell commands (`ls`, `cat`, `hostname`) without asking | Seen in live runs. They read and change nothing | Accepted. Everything else goes through the allow list or a question to the owner. |
| A harmless chained command became a question to the owner | Seen in the step 4 live run and again in the demonstration (a chain, a group in brackets, a heredoc). Claude Code asks about these even when each command is allowed | Settled: a line made only of commands on the everyday list is allowed at once (`everyday` in `src/engine/permissions.ts`); one command off the list and the owner is asked. The owner tightens it by shortening the list in Settings. |
| A server behind a network proxy | The session is passed the machine's proxy and certificate settings and nothing else from the shell | Done. |
| Triggering a compact through the SDK | Proven, 17 November 2026: a turn whose prompt is `/compact` plus the keep note took a context from 24,157 to 3,386 tokens in the same session, and the employee still knew its facts (`scripts/live-step5.ts`) | Done. |
| Backup size with large repositories | Build folders inside projects are left out (`backupLeaveOut` in `office.json`) and named in the manifest | Pushing work to the remote keeps unpushed work small. |
| Claude Code keeps short-lived, per-process files in its own folder | Seen in the step 7 live run: a key file vanished while the backup was packing | A backup takes only the transcripts (`claude-home/projects/`) from that folder. Resume after a restore was proven with exactly that. |
| The systemd unit | Proven, 17 November 2026: installed by following `docs/install.md` in a Linux container that runs systemd (`deploy/test/Dockerfile`). The service started as user `office`, was reached from a browser on another machine, and was started again by systemd after `kill -9`; the employee cut mid-turn got its recovery notice | Done. |
| The password hash | scrypt from Node's own library, not Argon2id as first planned: Argon2id needs a compiled add-on, or Node 24 | Accepted. Both are slow, salted password hashes. |
| Eight to ten turns at once on eight cores | Proven, 17 November 2026 (`scripts/live-many.ts`): ten employees ran ten turns at the same moment on an 8-core machine, all finished in 26 seconds with no failure, peak load 7 | Done. The run slot default stays at 6; the owner can raise it in Settings. |
| The terminal runtime types the wake text, it does not paste it | Seen live: Claude Code wraps pasted text as "pasted content" and the model then refused instructions in it. Typed in pieces of 64 characters it arrives as the user's own words (a piece of 1024 was taken for a paste) | Done; `scripts/live-terminal.ts`. A Claude Code update could change the size at which typing is taken for a paste. |
| A permission prompt answered inside the terminal | Not tested. The office's question to the owner stays open until its time limit if the owner answers the same prompt by hand in the terminal | Answer from the Asks page, or accept the wait. |
