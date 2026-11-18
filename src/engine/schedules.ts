// Tools that let an employee make a recurring schedule: a text that wakes an employee every so many minutes.
// An employee may schedule itself and anyone below it in the reporting line; the floor manager, anyone.
// The owner sees every schedule in Settings and can drop any of them.
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Employee, Schedule } from "../types.ts";
import type { OfficeTool } from "../runtime/types.ts";

/** The shortest interval an employee may set. The owner may set less from Settings or the command line. */
export const MIN_EVERY = 5;
/** The most schedules one employee may be the target of, so a loop cannot fill the floor with them. */
export const MAX_PER_EMPLOYEE = 20;
const MAX_TEXT = 4000;

/** True when `id` is `boss` or reports to `boss` through any number of managers. */
function under(store: Store, boss: Employee, id: string): boolean {
  if (boss.isFloorManager) return true;
  const seen = new Set<string>();
  for (let cur: string | null | undefined = id; cur && !seen.has(cur); cur = store.employee(cur)?.reportsTo) {
    if (cur === boss.id) return true;
    seen.add(cur);
  }
  return false;
}

function find(store: Store, emp: Employee, who: unknown): Employee | string {
  const name = String(who ?? "").trim().toLowerCase();
  if (!name || name === "me" || name === "self") return emp;
  const all = store.employees().filter((e) => e.status !== "archived");
  const byName = all.filter((e) => e.name.toLowerCase() === name);
  const found = all.find((e) => e.id.toLowerCase() === name) ?? (byName.length === 1 ? byName[0] : undefined);
  if (!found) return byName.length > 1 ? `More than one employee is called ${who}: give the id.` : `No employee is called ${who}.`;
  return found;
}

const line = (store: Store, s: Schedule, fired: Record<string, string>) =>
  `${s.id}  every ${s.everyMinutes} min  to ${store.employee(s.employee)?.name ?? s.employee}` +
  `${s.createdBy ? `  made by ${store.employee(s.createdBy)?.name ?? s.createdBy}` : "  made by the owner"}  last fired ${fired[s.id] ?? "never"}\n  ${s.text.slice(0, 300)}`;

export function scheduleTools(store: Store, emp: Employee): OfficeTool[] {
  if (emp.kind === "temp") return []; // a temp is gone when its job is done
  return [
    {
      name: "schedule_add",
      description:
        "Make a recurring schedule: every so many minutes the office wakes an employee with your text, until the schedule is dropped. " +
        "Use it when the owner or your manager asks for something to happen regularly (a daily report is every 1440 minutes, a weekly one every 10080). " +
        "You may schedule yourself and the people below you. The first firing comes one interval from now. " +
        "The text is all the woken employee gets, so write the whole job into it: what to do, what result is wanted and who to tell.",
      params: {
        every_minutes: { type: "number", description: `Minutes between firings, ${MIN_EVERY} or more. 60 is hourly, 1440 daily, 10080 weekly.` },
        text: { type: "string", description: "What the woken employee is told each time. Complete in itself." },
        employee: { type: "string", optional: true, description: "Who is woken: an id or a name. Default: you." },
      },
      async run(args) {
        const target = find(store, emp, args.employee);
        if (typeof target === "string") return { text: target, isError: true };
        if (!under(store, emp, target.id)) return { text: `Not made. You may schedule yourself and the people below you; ${target.name} is not one of them. Ask their manager or the owner.`, isError: true };
        if (target.kind === "temp") return { text: "Not made. A temp is removed when its job is done; schedule a lasting employee.", isError: true };
        const every = Math.floor(Number(args.every_minutes));
        const text = String(args.text ?? "").trim();
        if (!(every >= MIN_EVERY)) return { text: `Not made. every_minutes must be a number, ${MIN_EVERY} or more.`, isError: true };
        if (every > 525_600) return { text: "Not made. The longest interval is one year (525600 minutes).", isError: true };
        if (!text) return { text: "Not made. Give the text the employee is woken with.", isError: true };
        if (text.length > MAX_TEXT) return { text: `Not made. The text is ${text.length} characters; keep it under ${MAX_TEXT}. Put long instructions in a file and name the file.`, isError: true };
        const list = store.schedules();
        if (list.some((s) => s.employee === target.id && s.everyMinutes === every && s.text === text)) return { text: "Not made: the same schedule already exists.", isError: true };
        if (list.filter((s) => s.employee === target.id).length >= MAX_PER_EMPLOYEE) return { text: `Not made. ${target.name} already has ${MAX_PER_EMPLOYEE} schedules; drop one first.`, isError: true };
        const s: Schedule = { id: newId("sch"), employee: target.id, everyMinutes: every, text, createdAt: nowIso(), createdBy: emp.id };
        store.saveSchedules([...list, s]);
        store.log("schedule-added", { schedule: s.id, employee: target.id, by: emp.id, everyMinutes: every });
        return { text: `Schedule ${s.id} made: ${target.name} is woken every ${every} minutes, first in ${every} minutes. The owner sees it in Settings.` };
      },
    },
    {
      name: "schedule_list",
      description: "List the recurring schedules you may see: your own, those you made, and those of the people below you.",
      params: {},
      async run() {
        const fired = store.scheduleState();
        const list = store.schedules().filter((s) => s.createdBy === emp.id || under(store, emp, s.employee));
        return { text: list.length ? list.map((s) => line(store, s, fired)).join("\n") : "No schedules." };
      },
    },
    {
      name: "schedule_drop",
      description: "Drop a recurring schedule by its id (see schedule_list). You may drop one you made, or one made by an employee for you or for someone below you. A schedule the owner made is the owner's to drop.",
      params: { id: { type: "string", description: "The schedule's id." } },
      async run(args) {
        const id = String(args.id ?? "").trim();
        const list = store.schedules();
        const s = list.find((x) => x.id === id);
        if (!s) return { text: `No schedule has the id ${id}.`, isError: true };
        if (!s.createdBy) return { text: "Not dropped. The owner made this schedule; ask the owner to drop it in Settings.", isError: true };
        if (s.createdBy !== emp.id && !under(store, emp, s.employee)) return { text: "Not dropped. It is not yours and not for someone below you.", isError: true };
        store.saveSchedules(list.filter((x) => x.id !== id));
        store.log("schedule-dropped", { schedule: id, by: emp.id });
        return { text: `Schedule ${id} dropped.` };
      },
    },
  ];
}
