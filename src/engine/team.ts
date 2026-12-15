// The team: reporting lines, rosters, hire requests, questions to the owner, and the task list.
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { OfficeTool } from "../runtime/types.ts";
import type { AskRequest, Employee, HireRequest, PermissionLevel, Task } from "../types.ts";
import { resolveTo, sendMessage } from "./mail.ts";
import { retireWorkspace } from "./projects.ts";

export const TASK_STATUS = ["todo", "doing", "blocked", "done"] as const;

export function reportsOf(store: Store, id: string): Employee[] {
  return store.employees().filter((e) => e.reportsTo === id && e.status !== "archived");
}

/** Leads people: has reports, or is the floor manager. */
export function isLead(store: Store, e: Employee): boolean {
  return e.isFloorManager || reportsOf(store, e.id).length > 0;
}

function ago(iso: string | null): string {
  if (!iso) return "never ran";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

/** One line of live state for one employee. */
export function rosterLine(store: Store, e: Employee): string {
  const st = store.state(e.id);
  const live = e.status !== "active" ? e.status : st.lock ? "running" : st.waitingOn ? "waiting on the owner" : "idle";
  const boss = e.reportsTo === "owner" ? "owner" : (store.employee(e.reportsTo)?.name ?? e.reportsTo);
  const parts = [
    `${e.name} (${e.id})`, e.role.split("\n")[0]!.slice(0, 80), `reports to ${boss}`, live,
    `context ${st.contextTokens ?? 0} tokens`, `mail waiting ${store.waitingCount(e.id)}`, `last turn ${ago(st.lastTurnAt)}`,
  ];
  if (st.failures) parts.push(`${st.failures} failed turn(s) in a row`);
  return `- ${parts.join(" · ")}`;
}

/** What a lead sees at the top of each wake: the whole floor for the floor manager, its reports for a manager. */
export function roster(store: Store, me: Employee): string {
  const all = store.employees().filter((e) => e.id !== me.id && e.status !== "archived");
  const mine = me.isFloorManager ? all : all.filter((e) => e.reportsTo === me.id);
  if (!mine.length) return me.isFloorManager ? "The floor: nobody else yet." : "";
  const open = [...store.hireRequests(), ...store.askRequests()].filter((r) => r.status === "open").length;
  return [
    me.isFloorManager ? "The floor now:" : "Your reports now:",
    ...mine.map((e) => rosterLine(store, e)),
    ...(me.isFloorManager && open ? [`Waiting on the owner: ${open} request(s).`] : []),
  ].join("\n");
}

/**
 * What a lead must hear about again: who it leads and the state each is in. The figures that move
 * on their own (context size, waiting mail, time since the last turn, running or idle) are left out,
 * so that a wake repeats the roster only when something a lead would act on has changed.
 */
export function rosterMark(store: Store, me: Employee): string {
  const all = store.employees().filter((e) => e.id !== me.id && e.status !== "archived");
  const mine = me.isFloorManager ? all : all.filter((e) => e.reportsTo === me.id);
  const open = me.isFloorManager ? [...store.hireRequests(), ...store.askRequests()].filter((r) => r.status === "open").length : 0;
  return [
    ...mine.map((e) => {
      const st = store.state(e.id);
      return [e.id, e.name, e.role.split("\n")[0]!.slice(0, 80), e.reportsTo, e.status, st.waitingOn ? "waiting" : "", st.failures ? "failing" : ""].join("|");
    }),
    `open ${open}`,
  ].join("\n");
}

/** Tell an employee's manager (or the owner, when there is none) something about that employee. */
export function tellManager(store: Store, emp: Employee, subject: string, body: string): void {
  sendMessage(store, "office", { to: emp.reportsTo, type: "note", work: `employee-${emp.id}`, subject, body });
}

// ---- answers by the owner ----

export function answerAsk(store: Store, askId: string, answer: string): AskRequest {
  const ask = store.askRequests().find((a) => a.id === askId);
  if (!ask) throw new Error(`no such question: ${askId}`);
  if (ask.status !== "open") throw new Error(`question ${askId} is already answered`);
  const done: AskRequest = { ...ask, status: "answered", answer, answeredAt: nowIso() };
  store.saveAsk(done);
  if (store.state(ask.from).waitingOn === ask.id) store.setState(ask.from, { waitingOn: null });
  store.enqueue(ask.from, { source: "owner", from: "owner", text: `Answer to your question ${ask.id} ("${ask.question}"):\n\n${answer}` });
  store.log("ask-answered", { ask: ask.id, employee: ask.from, by: "owner" });
  return done;
}

/** The owner creates the employee a request asked for. Only the owner's command calls this. */
export function approveHire(store: Store, hireId: string, change: { name?: string; role?: string; model?: string; reportsTo?: string; instructions?: string; project?: string; runtime?: "sdk" | "terminal"; permissions?: PermissionLevel } = {}): Employee {
  const req = store.hireRequests().find((h) => h.id === hireId);
  if (!req) throw new Error(`no such hire request: ${hireId}`);
  if (req.status !== "open") throw new Error(`hire request ${hireId} is already ${req.status}`);
  const emp = store.addEmployee({
    name: change.name ?? req.name ?? "New hire",
    role: change.role ?? req.role,
    model: change.model,
    instructions: change.instructions,
    reportsTo: change.reportsTo ?? req.reportsTo,
    project: change.project ?? null,
    runtime: change.runtime,
    permissions: change.permissions,
  });
  store.saveHire({ ...req, status: "approved", employee: emp.id, answeredAt: nowIso() });
  const boss = emp.reportsTo === "owner" ? "the owner" : (store.employee(emp.reportsTo)?.name ?? emp.reportsTo);
  sendMessage(store, "office", {
    to: req.from, type: "inform", work: `hire-${req.id}`, subject: `Hire approved: ${emp.name} has joined`,
    body: `The owner approved your request ${req.id}. ${emp.name} (${emp.id}) is on the floor. Role: ${emp.role}. Reports to ${boss}. Send them their first job with a request.`,
  });
  return emp;
}

export function declineHire(store: Store, hireId: string, reason: string): void {
  const req = store.hireRequests().find((h) => h.id === hireId);
  if (!req) throw new Error(`no such hire request: ${hireId}`);
  if (req.status !== "open") throw new Error(`hire request ${hireId} is already ${req.status}`);
  store.saveHire({ ...req, status: "declined", answer: reason, answeredAt: nowIso() });
  sendMessage(store, "office", {
    to: req.from, type: "inform", work: `hire-${req.id}`, subject: "Hire request declined",
    body: `The owner declined your request ${req.id} for "${req.role}".${reason ? ` Reason: ${reason}` : ""} Carry on with the people on the floor.`,
  });
}

// ---- tools ----

export function teamTools(store: Store, emp: Employee): OfficeTool[] {
  const tools: OfficeTool[] = [
    {
      name: "task_list",
      description: "Read the shared task list: every task with its status and owner.",
      params: { status: { type: "string", optional: true, enum: TASK_STATUS, description: "Only tasks with this status." } },
      async run(args) {
        const tasks = store.tasks().filter((t) => !args.status || t.status === args.status);
        if (!tasks.length) return { text: "No tasks." };
        const name = (id: string | null) => (id ? (store.employee(id)?.name ?? id) : "nobody");
        return { text: tasks.map((t) => `${t.id} · ${t.status} · owner ${name(t.owner)} · ${t.title}${t.note ? `\n    note: ${t.note}` : ""}`).join("\n") };
      },
    },
    {
      name: "task_update",
      description: "Add a task to the shared list, or change one's status, owner or note. Leave `id` out to add a task.",
      params: {
        id: { type: "string", optional: true, description: "The task to change. Leave out to add a new task." },
        title: { type: "string", optional: true, description: "Required for a new task." },
        status: { type: "string", optional: true, enum: TASK_STATUS, description: "todo, doing, blocked or done." },
        owner: { type: "string", optional: true, description: "The employee who owns the task: an id or a name." },
        note: { type: "string", optional: true, description: "A short note: what is blocking, or what was done." },
      },
      async run(args) {
        const a = args as { id?: string; title?: string; status?: Task["status"]; owner?: string; note?: string };
        let owner: string | undefined;
        if (a.owner) {
          const r = resolveTo(store, emp, a.owner);
          if ("reason" in r) return { text: `Not saved. ${r.reason}`, isError: true };
          if (r.id === "owner") return { text: "Not saved. A task is owned by an employee, not the owner.", isError: true };
          owner = r.id;
        }
        const tasks = store.tasks();
        if (!a.id) {
          if (!a.title?.trim()) return { text: "Not saved. A new task needs a title.", isError: true };
          const t: Task = {
            id: newId("task"), title: a.title.trim(), status: a.status ?? "todo", owner: owner ?? null,
            note: a.note ?? "", createdBy: emp.id, createdAt: nowIso(), updatedBy: emp.id, updatedAt: nowIso(),
          };
          store.saveTasks([...tasks, t]);
          store.log("task-added", { task: t.id, by: emp.id });
          return { text: `Added ${t.id}: ${t.title} (${t.status}).` };
        }
        const i = tasks.findIndex((t) => t.id === a.id);
        if (i < 0) return { text: `Not saved. No task has the id ${a.id}. Use task_list to see the ids.`, isError: true };
        const t = { ...tasks[i]! };
        if (a.title?.trim()) t.title = a.title.trim();
        if (a.status) t.status = a.status;
        if (owner) t.owner = owner;
        if (a.note !== undefined) t.note = a.note;
        t.updatedBy = emp.id;
        t.updatedAt = nowIso();
        tasks[i] = t;
        store.saveTasks(tasks);
        store.log("task-updated", { task: t.id, by: emp.id, status: t.status });
        return { text: `Saved ${t.id}: ${t.title} (${t.status}).` };
      },
    },
    {
      name: "ask_owner",
      description:
        "Put a question in front of the human owner. Use it only for what only the owner can give: a decision, a secret, a sign-off. " +
        "Take other questions to your manager. You are held until the owner answers, so end your turn after asking.",
      params: {
        question: { type: "string", description: "The whole question, with what the owner needs to know to answer it." },
        choices: { type: "string", optional: true, description: "Answers to pick from, separated by ` | `." },
      },
      async run(args) {
        const question = String(args.question ?? "").trim();
        if (!question) return { text: "Not asked. The question is empty.", isError: true };
        const open = store.askRequests().find((x) => x.from === emp.id && x.status === "open");
        if (open) return { text: `Not asked. Your question ${open.id} is still waiting for the owner. End your turn; you will be woken with the answer.`, isError: true };
        const ask: AskRequest = {
          id: newId("ask"), from: emp.id, question, status: "open", time: nowIso(),
          choices: String(args.choices ?? "").split("|").map((c) => c.trim()).filter(Boolean),
        };
        store.saveAsk(ask);
        store.setState(emp.id, { waitingOn: ask.id });
        store.log("ask", { ask: ask.id, employee: emp.id });
        return { text: `Asked as ${ask.id}. End your turn now. You will be woken with the owner's answer; other mail waits until then.` };
      },
    },
  ];

  if (emp.kind === "employee") {
    tools.push({
      name: "request_hire",
      description:
        "Ask the owner for a new lasting employee. Only the owner creates employees: this files a request and nothing more. " +
        "Prefer someone already on the floor. You will get mail when the owner approves or declines.",
      params: {
        role: { type: "string", description: "What the new employee would do, in a sentence or two." },
        reason: { type: "string", description: "Why the people on the floor cannot cover it." },
        name: { type: "string", optional: true, description: "A suggested name." },
        reportsTo: { type: "string", optional: true, description: "Who they would report to: an id, a name, or `owner`. Default: you." },
      },
      async run(args) {
        const role = String(args.role ?? "").trim(), why = String(args.reason ?? "").trim();
        if (!role || !why) return { text: "Not filed. Give both a role and a reason.", isError: true };
        let reportsTo = emp.id;
        if (args.reportsTo) {
          const r = resolveTo(store, emp, String(args.reportsTo));
          if ("reason" in r) return { text: `Not filed. ${r.reason}`, isError: true };
          reportsTo = r.id;
        }
        const req: HireRequest = {
          id: newId("hire"), from: emp.id, role, reason: why, reportsTo, status: "open", time: nowIso(),
          ...(args.name ? { name: String(args.name).trim() } : {}),
        };
        store.saveHire(req);
        store.log("hire-request", { hire: req.id, employee: emp.id });
        return { text: `Filed as ${req.id}. The owner will approve or decline; you will get mail either way. Carry on meanwhile.` };
      },
    });
  }

  if (emp.kind === "employee") {
    tools.push({
      name: "start_temp",
      description:
        "Start a temp: a short-lived helper for one side job. It gets its own working copy and branch, does the job, reports `done` to you by mail, and is removed. " +
        "Its work is left on a branch that the office names to you; merging it is your job. Use a temp for work that can run beside yours, not for a quick step you can do yourself.",
      params: {
        objective: { type: "string", description: "The whole job as a contract: the goal, the result wanted, what to use and read, and where it ends. The temp knows nothing else." },
        copyOfSelf: { type: "boolean", optional: true, description: "True to give the temp your own role and instructions. Default: a plain helper." },
      },
      async run(args) {
        const objective = String(args.objective ?? "").trim();
        if (objective.length < 20) return { text: "Not started. Give the whole job: the temp knows only what the objective says.", isError: true };
        const set = store.settings();
        const temps = store.employees().filter((e) => e.kind === "temp" && e.status === "active");
        const mine = temps.filter((e) => e.startedBy === emp.id);
        if (mine.length >= set.tempsPerEmployee) return { text: `Not started. You already have ${mine.length} temp(s), the most you may run at once. Wait for one to finish.`, isError: true };
        if (temps.length >= set.tempsFloor) return { text: `Not started. The floor already runs ${temps.length} temps, the most allowed. Try again later or do the job yourself.`, isError: true };
        const n = store.employees().filter((e) => e.startedBy === emp.id).length + 1;
        const temp = store.addEmployee({
          kind: "temp", name: `${emp.name}-temp-${n}`, startedBy: emp.id, objective, reportsTo: emp.id,
          model: emp.model, project: emp.project, allowedTools: emp.allowedTools,
          role: args.copyOfSelf ? emp.role : `Temp helper for ${emp.name}`,
          instructions: args.copyOfSelf ? emp.instructions : "",
        }, emp.id);
        sendMessage(store, emp.id, { to: temp.id, type: "request", work: `temp-${temp.id}`, subject: "Your one job", body: objective });
        return { text: `Started ${temp.name} (${temp.id}). It will send you \`done\` by mail when it finishes. Do not wait in this turn.` };
      },
    });
  }

  if (isLead(store, emp)) {
    tools.push({
      name: "request_compact",
      description: "Ask the office to compact (shrink) the context of someone you lead, when their context has grown large. It happens before their next turn, at most once in ten minutes.",
      params: { employee: { type: "string", description: "The id or name of someone you lead." } },
      async run(args) {
        const r = resolveTo(store, emp, String(args.employee ?? ""));
        if ("reason" in r) return { text: `Not done. ${r.reason}`, isError: true };
        const target = store.employee(r.id);
        if (!target || (!emp.isFloorManager && target.reportsTo !== emp.id)) return { text: "Not done. You can only ask this for someone you lead.", isError: true };
        const st = store.state(target.id);
        if (st.lastCompactAt && Date.now() - Date.parse(st.lastCompactAt) < store.settings().compactEveryMs) {
          return { text: `Not done. ${target.name} was compacted less than ten minutes ago.`, isError: true };
        }
        store.setState(target.id, { compactDue: true });
        store.log("compact-requested", { employee: target.id, by: emp.id });
        return { text: `${target.name} will be compacted before their next turn.` };
      },
    });
    tools.push({
      name: "request_clear",
      description: "Ask the office to end the session of someone you lead and start them a fresh one, when they move to different work or their context is beyond what a compact helps. They first bring handoff.md and memory.md up to date. At most once in thirty minutes for one employee.",
      params: { employee: { type: "string", description: "The id or name of someone you lead." } },
      async run(args) {
        const r = resolveTo(store, emp, String(args.employee ?? ""));
        if ("reason" in r) return { text: `Not done. ${r.reason}`, isError: true };
        const target = store.employee(r.id);
        if (!target || (!emp.isFloorManager && target.reportsTo !== emp.id)) return { text: "Not done. You can only ask this for someone you lead.", isError: true };
        const st = store.state(target.id);
        if (st.lastClearAt && Date.now() - Date.parse(st.lastClearAt) < 30 * 60_000) return { text: `Not done. ${target.name} was cleared less than thirty minutes ago.`, isError: true };
        if (!st.sessionId) return { text: `Not done. ${target.name} has no session to clear.`, isError: true };
        store.setState(target.id, { clearDue: true });
        store.log("clear-requested", { employee: target.id, by: emp.id });
        return { text: `${target.name} will write a handoff and start a fresh session before their next turn.` };
      },
    });
    tools.push({
      name: "roster",
      description: "The live state of the people you lead: running, idle, waiting, stopped; context size; mail waiting; last turn.",
      params: {},
      async run() {
        return { text: roster(store, emp) || "You lead nobody yet." };
      },
    });
  }
  return tools;
}

/** Has this temp reported `done` to the employee that started it? */
export function tempDone(store: Store, temp: Employee): boolean {
  return store.messages().some((m) => m.from === temp.id && m.type === "done" && (m.to === temp.startedBy || m.to === temp.reportsTo));
}

/** Remove a finished temp. Its branch is kept, and named to its starter, when it holds work. */
export function retireTemp(store: Store, temp: Employee, why = ""): void {
  let branch: string | null = null;
  let stuck = "";
  try { branch = retireWorkspace(store, temp); } catch (e) { stuck = String((e as Error)?.message ?? e); store.log("temp-cleanup-failed", { temp: temp.id, error: stuck }); }
  store.updateEmployee(temp.id, { status: "archived" });
  store.log("temp-removed", { temp: temp.id, startedBy: temp.startedBy, branch });
  // Its starter, or whoever it reports to when the starter is gone; failing both, the owner.
  const to = [temp.startedBy, temp.reportsTo].find((x) => x && store.employee(x)) ?? "owner";
  if (stuck) why = `${why || "it was finished"} (and ${stuck})`;
  const kept = branch ? ` Its commits are on the git branch \`${branch}\` of project ${temp.project}. Review that branch and merge it into yours if you want the work (git merge ${branch}).` : "";
  if (why) {
    // Removed by the office, not because it finished: its starter must know, with or without a branch.
    sendMessage(store, "office", {
      to, type: "inform", work: `temp-${temp.id}`, subject: `${temp.name} was removed without finishing`,
      body: `The office removed ${temp.name} because ${why}. Its job may be unfinished.${kept || " It left no commits."}`,
    });
  } else if (branch) {
    sendMessage(store, "office", {
      to, type: "note", work: `temp-${temp.id}`, subject: `${temp.name} was removed; its work is on branch ${branch}`,
      body: `${temp.name} reported done and was removed.${kept}`,
    });
  }
}

/** Extra standing text for a temp. */
export function tempText(store: Store, e: Employee): string {
  if (e.kind !== "temp") return "";
  const starter = e.startedBy ? (store.employee(e.startedBy)?.name ?? e.startedBy) : "your starter";
  return `TEMP. You are a temp: a short-lived helper started by ${starter} for one job. Do that job and nothing else. Commit your work in your working copy. ` +
    `When it is finished, send ${starter} one \`done\` message with the result (set replyTo to the id of the request). You are removed after that, so leave nothing unsaid. ` +
    "You cannot start temps or ask for hires. If the job cannot be done, send `done` saying why.";
}

/** Extra standing text for an employee who leads others, and for the floor manager. */
export function leadText(e: Employee, hasReports: boolean): string {
  const parts: string[] = [];
  if (hasReports || e.isFloorManager) {
    parts.push(
      "LEADING. You lead other employees. Your job is to split the work, hand it out, follow it and check the result. " +
      "Hand work to the people who report to you. Do a piece yourself only when none of them fits it, or when it is smaller than the message needed to hand it over. " +
      "Hand out work as a contract in a `request`: the goal, the result wanted, what to use and what to read, and where the job ends. " +
      "REVIEW every piece of work the people you lead report as done, before you count it done or pass it on, with the `review` skill. On a git project their branch is `office/<their id>` in the same repository: read the whole change (git log and git diff from your branch to theirs, every changed line), and run its done checks and tests yourself, in your own checkout: your working copy, or a clone of the project's shared repository (projects/<project>/repo) in your own folder. Never run them in their working copy: anything that writes there needs the owner's word. The author's list of what they checked is not a review. " +
      "When a `done` names commits the office opens a review record and tells you its id; close it with review_close: accept, saying the range you read and the commands you ran, or send it back naming each thing to fix. Commits no review accepted cannot be pushed to a main branch without the owner's word. " +
      "If it is right, merge it into your own branch (git merge) and tell them. If it is not, send it back with a `request` that names each thing to fix. Never merge work you have not read. For work that is not code, read the result against the job you handed out. " +
      "Each wake shows the live state of the people you lead: read it, and re-engage anyone who is stalled, stopped or has gone quiet on open work. " +
      "When someone you lead has a large context, ask for a compact with request_compact; when they move to different work, ask for a fresh session with request_clear. " +
      "Keep the shared task list true with task_update. If the floor cannot cover a job, ask the owner for a new employee with request_hire; you cannot create one yourself.",
    );
  }
  if (e.isFloorManager) {
    parts.push(
      "THE FLOOR. You run the floor and report to the owner. You do not do the work yourself: you split it, hand it to the right lead or employee, follow it, and report the result to the owner. " +
      "Prefer an employee already on the floor to a new one. You own splitting work across teams, settling conflicts between teams, and the final sign-off before you tell the owner a job is done. Before that sign-off, check that each lead reviewed their team's work, and review yourself any work that crosses teams and any work reported to you directly, code included. Merge into a project's main branch only when the owner asked for that.",
    );
  }
  return parts.join("\n\n");
}
