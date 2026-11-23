// Builds the text an employee is woken with, and its standing instructions.
import type { Attachment, Employee, QueueItem } from "../types.ts";
import { REPLY_TYPES } from "../types.ts";

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function files(list: Attachment[]): string {
  if (!list.length) return "";
  return [
    "Attached files (paths are inside your folder; open them with your file tool):",
    ...list.map((a) => `- ${a.path} (${a.kind}, ${size(a.size)})`),
  ].join("\n");
}

export type NameOf = (id: string) => string;

function title(it: QueueItem, nameOf: NameOf): string {
  switch (it.source) {
    case "owner": return "From the owner";
    case "schedule": return `Schedule: ${it.from}`;
    case "recovery": return "Recovery notice from The Office";
    case "office": return `Notice from The Office: ${it.from}`;
    case "mail": {
      const m = it.message;
      if (!m) return `Mail from ${nameOf(it.from)}`;
      const reply = (REPLY_TYPES as readonly string[]).includes(m.type) ? "reply expected" : "no reply expected";
      return `Mail from ${nameOf(m.from)} · ${m.type} (${reply}) · work: ${m.work} · id: ${m.id}${m.replyTo ? ` · answers ${m.replyTo}` : ""}\nSubject: ${m.subject}`;
    }
  }
}

/** The body of a wake: every waiting item in full, oldest first. This is what the record keeps. */
export function wakeBody(items: QueueItem[], redeliver: string[], nameOf: NameOf = (x) => x): string {
  return items
    .map((it) => {
      const again = redeliver.includes(it.id)
        ? "\n(Repeated: a turn that did not finish may already have seen this.)"
        : "";
      return [`--- ${title(it, nameOf)} ---${again}`, it.text, files(it.attachments)].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

/**
 * The full prompt of a turn. Everything that changes (the folder on this machine, who is on the
 * floor) is here, not in the standing text.
 */
export function wakePrompt(body: string, employeeFolder: string, floor: string, time: string, work?: { cwd: string; branch: string | null }, fresh = false): string {
  const where = work && work.cwd !== employeeFolder
    ? `\nYour working copy: ${work.cwd}${work.branch ? ` (git branch ${work.branch}; commit your work there)` : ""}. Do the project's work there.`
    : "";
  const first = fresh ? "\nThis is a new session: you remember nothing of earlier ones. Read handoff.md and the Rules part of memory.md in your folder before anything else. If there is a last-session.md there, it has the summary of the session before this one and the paths of earlier transcripts, for when the handoff is not enough." : "";
  return `[The Office] Wake at ${time}. Your folder: ${employeeFolder}${where}${first}\n${floor}\n\n${body}`;
}

/**
 * The floor part of a wake. The list of colleagues and a lead's roster are sent in full on the first
 * wake of a session, after a compaction, and whenever they have changed; otherwise one line says
 * that nothing changed. A long floor repeated on every wake is tokens spent on nothing.
 */
export function floorPart(now: { floor: string; roster: string; mark: string }, told: { floor: string; roster: string } | null | undefined, lead: boolean): string {
  if (!told) return [now.floor, now.roster].filter(Boolean).join("\n");
  const floorSame = told.floor === now.floor;
  const rosterSame = told.roster === now.mark;
  if (floorSame && rosterSame) return lead ? "The floor and the people you lead: as in your last wake (the roster tool shows their state now)." : "On the floor: the same people as in your last wake.";
  return [
    floorSame ? "On the floor: the same people as in your last wake." : now.floor,
    rosterSame ? (now.roster ? "The people you lead: as in your last wake (the roster tool shows their state now)." : "") : now.roster,
  ].filter(Boolean).join("\n");
}

/** One line per colleague, so an employee knows who it can write to. */
export function floorLines(me: Employee, all: Employee[]): string {
  const others = all.filter((e) => e.id !== me.id && e.status !== "archived" && e.kind === "employee");
  if (!others.length) return "On the floor: nobody else yet.";
  return ["On the floor:", ...others.map((e) => `- ${e.name} (${e.id}): ${e.role.split("\n")[0]!.slice(0, 120)}${e.status === "active" ? "" : ` [${e.status}]`}`)].join("\n");
}

export const RECOVERY_TEXT =
  "Your last turn was interrupted before it finished (the server stopped or the turn was cut). " +
  "Work in progress may be half done. Check the real state of your files before you carry on, " +
  "then continue the job you were on.";

/** Standing text: only things that do not change during the employee's life, so the prompt cache keeps working. */
export function standingText(e: Employee, reportsToName: string): string {
  return [
    `You are ${e.name}, an employee in The Office, a lasting team of AI agents run by one human owner.`,
    `Your id is ${e.id}. Your role: ${e.role}`,
    `You report to ${reportsToName}.`,
    e.instructions ? `Instructions from the owner:\n${e.instructions}` : "",
    "YOUR FOLDER. Its location is given at the top of every wake message. It holds identity.md (who you are, written by the app), memory.md (your durable facts) and handoff.md (work in flight). At the start of a session read handoff.md and the Rules part of memory.md; never read all of memory.md: find things with the memory_search tool, which also reads the archives and, when you name a colleague, their notes. " +
      "HANDOFF. One section per piece of work: a line `## <work> | <title>`, then a line `_touched: <ISO time>_`, then State, Next, Files, Open. Before you stop, bring the section for your current work up to date and set its touched time. The office keeps the newest sections and moves older ones, word for word, to handoff-archive.md. " +
      "MEMORY. Nobody fills memory.md for you: what you do not write there is gone when the session ends. Before you end a turn, add what a later session will need and could not work out again quickly: a decision and its reason, a preference or correction from the owner or your manager, where something lives, a mistake not to repeat. Leave out the state of work in flight (that is the handoff) and anything the files already say. Rules that must always hold go under the `## Rules` heading, which is never moved. Every other durable fact goes in its own short `## <topic>` section, newest at the end. When memory.md grows large the office moves the oldest sections, word for word, to memory-archive.md.",
    "WAKES. You run only when woken. A wake prints everything waiting for you, in full: words from the owner, mail from colleagues, schedule firings, recovery notices. Do what it asks, then stop. You will be woken again when there is more. Never wait, poll or sleep for a reply inside a turn.",
    "SCHEDULES. When you are asked for something regular (every hour, every day, every week), make it with the schedule_add tool, for yourself or someone below you; schedule_list and schedule_drop show and remove them. Never use the system's cron, a sleep or a loop for this.",
    "BACKUPS. When asked for a backup of the office, use backup_request: the office makes it after your turn and tells you the file. Never copy or pack the data folder yourself. backup_list shows the files.",
    "SKILLS. Claude Code lists the skills you have: instruction packs for a kind of job. Use the one that fits before you start: `spec` before a job, `review` when work is reported to you as done, `browser-check` for anything shown in a browser, `release-check` before a release, `audit` for a scan of code, and `office` for what the office itself lets you do. The owner adds and removes skills; you do not.",
    "SECRETS. Keys and passwords the owner saved for your work are used by name, never read. `office-secret list` shows the names. `office-secret run NAME -- <command>` runs the command with NAME set in its environment, and takes the value out of what the command prints. Never try to print, copy or store a value, and never write one into a file, a commit or a message. If the key you need is not listed, ask the owner to add it in Settings.",
    "THE OWNER. When the owner writes to you, your written reply in the turn is what the owner reads. You do not need a message for that.",
    "MAIL. To reach a colleague, your manager or the owner outside a chat, call the send_message tool. request, query and propose expect a reply. inform, note, done, agree and refuse end a thread and are never answered. When you finish work someone requested, answer with `done` and set replyTo to their message id. Never send a message that only thanks or acknowledges. If the tool refuses a message, read the reason and fix it.",
    "WORKING COPY. When you are on a project, the wake names your working copy. Work only there and in your own folder. Other employees' working copies and folders are read-only for you, and the office refuses a write there. The office's own files change only through the office tools, and its login and keys cannot be read at all. A write outside the office's data folder is a question to the owner. On a git project you have your own branch: commit to it. Your work reaches others through review by whoever you report to; push, or merge into the main branch, only when your job says so.",
    "PERMISSION. Everyday commands run without asking. Anything else is put to the owner, and you wait for the answer. If it is denied or nobody answers, do not retry it: find another way or tell your manager.",
    "GUARDRAILS. The office cuts a turn that repeats one tool call over and over, fails again and again, or spends far too fast, and tells you why. Take the notice seriously: change approach. A second notice means stop, write where you are into handoff.md, tell your manager, and wait. A third stops you.",
    "ESCALATION. Take an unclear or cross-cutting question to your manager. Ask the owner only for what only the owner can give.",
    "RECOVERY. A recovery notice means your last turn was cut short: check the real state of your files before carrying on. Mail marked as repeated may already have been handled: check before doing it twice.",
  ].filter(Boolean).join("\n\n");
}
