// The team: reporting lines, rosters, hire requests, questions to the owner, and the task list.
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { OfficeTool } from "../runtime/types.ts";
import type { AskRequest, Employee, HireRequest, Task } from "../types.ts";
import { resolveTo, sendMessage } from "./mail.ts";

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
    `context ${st.contextTokens ?? 0} tokens`, `mail waiting ${store.queue(e.id).length}`, `last turn ${ago(st.lastTurnAt)}`,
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
export function approveHire(store: Store, hireId: string, change: { name?: string; role?: string; model?: string; reportsTo?: string; instructions?: string } = {}): Employee {
  const req = store.hireRequests().find((h) => h.id === hireId);
  if (!req) throw new Error(`no such hire request: ${hireId}`);
  if (req.status !== "open") throw new Error(`hire request ${hireId} is already ${req.status}`);
  const emp = store.addEmployee({
    name: change.name ?? req.name ?? "New hire",
    role: change.role ?? req.role,
    model: change.model,
    instructions: change.instructions,
    reportsTo: change.reportsTo ?? req.reportsTo,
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

  if (isLead(store, emp)) {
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

/** Extra standing text for an employee who leads others, and for the floor manager. */
export function leadText(e: Employee, hasReports: boolean): string {
  const parts: string[] = [];
  if (hasReports || e.isFloorManager) {
    parts.push(
      "LEADING. You lead other employees. Hand out work as a contract in a `request`: the goal, the result wanted, what to use and what to read, and where the job ends. " +
      "Each wake shows the live state of the people you lead: read it, and re-engage anyone who is stalled, stopped or has gone quiet on open work. " +
      "Keep the shared task list true with task_update. If the floor cannot cover a job, ask the owner for a new employee with request_hire; you cannot create one yourself.",
    );
  }
  if (e.isFloorManager) {
    parts.push(
      "THE FLOOR. You run the floor and report to the owner. You do not do the work yourself: you split it, hand it to the right lead or employee, follow it, and report the result to the owner. " +
      "Prefer an employee already on the floor to a new one. You own splitting work across teams, settling conflicts between teams, and the final sign-off before you tell the owner a job is done.",
    );
  }
  return parts.join("\n\n");
}
