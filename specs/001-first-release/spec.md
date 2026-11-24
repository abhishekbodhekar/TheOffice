# Spec 001: first release

Status: approved by the owner, 17 November 2026.
This spec says **what** the first release does. `plan.md` beside it says **how**.

## 1. Why

The owner runs a team of AI agents in Munder Difflin today and is content with how
the agents work together. Three things are missing there, and they are the reason
for this project:

1. It needs a desktop. The Office must run on a Linux server with no screen.
2. It is a desktop app. The Office must be managed from a web browser.
3. It cannot be moved. The Office must be backed up on one machine and restored on
   another.

Everything else in this release exists to make agents work together as well as
they do today.

## 2. Who

| Word | Meaning |
|---|---|
| Owner | The one human. Logs in to the browser. Above everyone. |
| Employee | A lasting AI agent with a name, a role, its own folder and its own memory. |
| Michael | The floor manager: the employee who runs the floor. Reports to the owner. Does not do the work. There is exactly one. He comes with the office, with his role and instructions already written, and cannot be created, renamed, edited or deleted; the owner may change only his model (and pause or start him). |
| Manager | Any employee that other employees report to. Not a separate type. |
| Temp | A short-lived helper an employee starts for one job. It reports done and is removed. |
| Turn | One run of an employee: it wakes, works with its tools, and stops. |
| Session | The conversation an employee carries across turns, kept as a transcript file. |
| Data folder | The one folder that holds the whole office. |

## 3. What the owner can do

### 3.1 Run the office as a service
- Start The Office on a Linux server as a background service that starts again
  after a reboot.
- Open it in a browser at the server's address and log in with a username and a
  password.
- Close the browser, or lose the network, and work carries on.

**Accepted when:** an employee given a 10 minute job finishes it with no browser
open, and the result is on screen when the owner logs in again.

### 3.2 Create and shape the team
- Create an employee: name, role text, extra instructions, model, project folder,
  and who it reports to.
- Edit any of those at any time. The change reaches the employee on its next turn.
- Set `reportsTo` to Michael, to any other employee, or change it later. An
  employee may report straight to Michael.
- Pause, stop, archive or delete an employee.
- Choose how each employee runs: through the SDK in the background, or as a live
  terminal. A terminal employee's Claude Code terminal is always open and shown on
  its page; the owner can type into it, slash commands included, and what is typed
  there is on the employee's record.
- See and answer hire requests. An employee may ask for a new colleague, giving a
  role and a reason. The owner creates the employee from the request or turns it
  down. The asker is told either way.

**Accepted when:** no path exists by which an agent creates, deletes or re-parents
a lasting employee, and a hire request reaches the owner's screen within seconds.

### 3.3 Talk to anyone
- Chat with Michael. The browser opens on Michael.
- Chat with any other employee in the same way.
- See the employee's reply appear as it is written, with the tools it used.
- **See the whole conversation.** Clicking an employee shows everything in its
  session, in order, not only the owner's chat: every wake (mail from colleagues,
  schedule firings, recovery notices), everything the employee wrote, every tool
  call with its input and result, and every question it asked. It scrolls back
  through the current session, and past sessions open the same way.
- **Attach files.** The owner can attach one or more files to a chat message:
  documents, images, archives, anything. The employee is told where each file is
  and can read it. Images are seen as images.
- **Get files back.** When an employee names a file inside the office's data
  folder, the owner can open or download it from the chat.
- When the owner gives work straight to an employee who has a manager, the manager
  is sent a short note saying so.

**Accepted when:** a message typed to an idle employee starts its turn at once, and
a message typed to a busy employee is taken up when its current turn ends; the
page for an employee that worked for an hour on mail alone shows that whole hour;
and an employee sent a PDF and a screenshot answers a question about each.

### 3.4 Watch the floor
- See every employee as a tree by reporting line, each with: running, idle,
  waiting on the owner, paused or stopped; how full its context is; what it last did.
- See one feed of every message between employees.
- See every question waiting for the owner in one place: hire requests, permission
  questions, and questions employees ask.
- Open any employee's past sessions and read them.

### 3.5 Step in
- Interrupt a running turn. The employee stops cleanly and waits.
- Stop an employee. It takes no more turns until started again.
- Ask an employee to compact (shrink) its context, or to clear it and start a fresh
  session that reads its handoff notes.

### 3.6 Back up and move
- Run one command to make a backup file of the office: employees, notes,
  conversations, mail, tasks and settings. Project code is not in it. The backup
  notes each project's remote address, and a restore clones it again; work never
  pushed there, and the code of a project with no remote, do not come back.
- The office's own backups folder keeps the newest backups, up to the number in
  Settings (7 unless changed, never fewer than 1); older ones are deleted after
  each new backup, whoever made it. A backup written elsewhere is never deleted.
- On another Linux machine: install The Office, run one command to restore the
  file, enter the Claude login token once, and start.
- Read a restore report that says what came back and whether anything is missing.

**Accepted when:** after a restore on a machine with a different folder path, every
employee, message, memory file, project file and past session is present, and an
employee asked "what were you working on?" answers from its old session.

## 4. What employees can do

### 4.1 Keep an identity
Each employee has its own folder with: who it is (written by the app), a memory
file for durable facts and rules, and a handoff file for work in flight. These
survive every restart, compact and clear.

### 4.2 Message each other
- Send a message to one employee, to Michael, or to the owner.
- Every message has a type. `request`, `query` and `propose` expect a reply.
  `inform`, `note` and `done` end a thread and are never answered.
- A message to an idle employee wakes it. A message to a busy one is delivered when
  its turn ends. Several waiting messages arrive together in one wake.
- A wake names the colleagues on the floor, and for a lead the state of the people
  it leads, in full on the first wake of a session, after a compaction, and when
  either has changed (a hire, a removal, a new role, manager or status, a report
  held on the owner or failing). Otherwise one line says nothing changed; a lead's
  `roster` tool shows the live state at any time.
- Every message is kept for good and shown in the feed.

**Accepted when:** two employees given a shared job exchange requests and results
without the owner, and the thread ends without an acknowledgement loop.

### 4.3 Work in their own copy
Each employee that works on a git repository has its own working copy (a git
worktree) on its own branch, so two employees never overwrite each other. Pushing
to the remote is the employee's own job, with the git access the server has.

### 4.4 Escalate the right way
- An employee with a manager takes unclear or cross-cutting questions to that
  manager. A manager takes them to Michael. Michael takes them to the owner.
- A question only the owner can answer is shown in the browser and holds that
  employee, not the floor.

### 4.5 Lead a team
- An employee with reports is shown, at the start of each of its turns, the current
  state of each report.
- Michael is shown the state of the whole floor in the same way.
- A manager is told when one of its reports stalls or is stopped by a guardrail.

### 4.6 Start a temp
- An employee may start a temp for a side job, as a plain helper or as a copy of
  itself.
- The temp gets its own working copy and branch, does the job, reports done to the
  employee that started it, and is removed. Its branch is kept if it holds work.
- The owner sets how many temps one employee may run and how many the floor may run.
- A temp cannot start a temp.

### 4.7 Keep a shared task list
Employees keep a shared list of tasks (to do, doing, blocked, done) with an owner
for each. It is a file the agents read and write through a tool. The first release
does not draw it as a board.

### 4.8 Be woken on a schedule
The owner can set a recurring message to an employee, such as an hourly
"check your team" to a manager. This is the safety net for a team that has gone quiet.

## 5. What the app guarantees

| Guarantee | Meaning |
|---|---|
| Nothing is lost on a crash | After the server or the machine dies mid-turn, every employee resumes its own session with its context, and is told it was interrupted. |
| No double runs | Two sessions never work for the same employee at once. |
| No runaway | An employee repeating one tool call, failing over and over, or spending far too fast is warned, then restricted, then stopped, and its manager is told. |
| A cap on load | No more than a set number of turns run at once. The rest wait in line. |
| Usage is visible | Tokens and estimated cost are recorded per turn and totalled per employee. |
| Limits are respected | When the Claude plan's usage limit is reached, the floor pauses and resumes after the reset, without losing queued work. |
| Context stays small | An employee whose context passes a set size is compacted when its turn ends, keeping its current task, decisions and open questions. No one has to ask. |
| Stalls are seen | A turn that produces nothing for a long time is interrupted and reported. |

## 6. Out of this release

- A database of any kind.
- A task board, milestones or due dates in the browser.
- Agents creating, deleting or re-parenting employees.
- More than one human user, roles for humans, or sign-up.
- Any agent runtime other than Claude Code through the Agent SDK.
- Scheduled backups, backup to cloud storage, backup encryption.
- Docker or Kubernetes packaging. One service on one machine.
- Slack, webhooks and other outside connections.
- Cost budgets in money. The first release caps load and watches speed of spend.
- Pixel art, themes, or any office picture.

## 7. Proven before this spec

Run on 17 November 2026 on macOS with Agent SDK 0.3.326 and a Claude plan token
(code in `poc/`):

| Claim | Result |
|---|---|
| The Agent SDK works on a Claude plan login, with no API key | Yes |
| Transcripts can live inside our data folder under a fixed name | Yes |
| A session resumes in a new process | Yes |
| A session resumes after a hard kill mid-turn | Yes |
| A data folder restored at a different path resumes the same session | Yes |
| The data folder holds no login secret | Yes |

Not yet proven: the same on Linux; a git worktree after a move to a new path; the
Claude Code sandbox on Linux; how the SDK reports a plan usage limit; triggering a
compact through the SDK. (Reading an attached image and PDF was proven in build
step 1.)
`plan.md` section 16 names the build step that tests each.

## 8. The demonstration that closes this release

1. Start The Office as a service on a Linux machine with no desktop.
2. Log in from a browser on another machine.
3. Michael is there from the start. Create one manager and two employees who report to the manager.
4. Ask Michael for a small project. Michael hands it to the manager.
5. The manager splits it, the two employees build it in their own working copies,
   and one of them starts a temp.
6. An employee asks for a new colleague. The owner approves and creates it.
7. Close the browser for the length of the work. Reopen and read what happened.
8. Kill the server process mid-turn. Start it. Every employee carries on.
9. Make a backup. Restore it on a second Linux machine at a different path.
10. On the second machine, check the report, then ask the manager what the team
    was doing. The answer comes from the old session.
