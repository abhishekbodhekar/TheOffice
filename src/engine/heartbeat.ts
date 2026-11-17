// What keeps the floor manager in the picture without mail addressed to him:
//   the heartbeat  wakes him when the floor has gone quiet after work was done, or sits quiet with tasks still open;
//   the stand-up   a schedule that asks him for a review of the whole floor, skipped when nothing has happened.
// Both carry a digest: what was said and done on the floor since he last looked.
import type { Store } from "../store/store.ts";
import type { Employee } from "../types.ts";

/** Fired at most this often while the floor stays quiet with open tasks, as a multiple of the quiet time. */
const REPEAT = 6;

const at = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : 0);

function others(store: Store, fm: Employee): Employee[] {
  return store.employees().filter((e) => e.id !== fm.id && e.status !== "archived");
}

/** Has anyone else finished a turn since `since`? */
export function floorMoved(store: Store, fm: Employee, since: number): boolean {
  return others(store, fm).some((e) => at(store.state(e.id).lastTurnAt) > since);
}

/** What happened on the floor since `since`, in a few lines: mail by subject, open tasks, who is held up. */
export function digest(store: Store, fm: Employee, since: number): string {
  const name = (id: string) => (id === "owner" ? "the owner" : id === "office" ? "the office" : (store.employee(id)?.name ?? id));
  const team = others(store, fm);
  const lines: string[] = [];

  const mail = store.messages().filter((m) => at(m.time) > since && m.from !== fm.id && m.to !== fm.id && m.from !== "office");
  if (mail.length) {
    lines.push(`Mail between others since you last looked (${mail.length}):`);
    for (const m of mail.slice(-15)) lines.push(`- ${name(m.from)} to ${name(m.to)} [${m.type}] ${m.subject.slice(0, 120)}${m.work ? ` (work: ${m.work})` : ""}`);
    if (mail.length > 15) lines.push(`- and ${mail.length - 15} earlier`);
  } else lines.push("No mail between others since you last looked.");

  const ran = team.filter((e) => at(store.state(e.id).lastTurnAt) > since).map((e) => e.name);
  lines.push(ran.length ? `Worked since then: ${ran.join(", ")}.` : "Nobody has worked since then.");

  const open = store.tasks().filter((t) => t.status !== "done");
  if (open.length) {
    lines.push(`Open tasks (${open.length}):`);
    for (const t of open.slice(0, 12)) lines.push(`- [${t.status}] ${t.title.slice(0, 100)} · ${t.owner ? name(t.owner) : "nobody"}`);
  } else lines.push("No open tasks on the task list.");

  const held = team.filter((e) => e.status === "stopped" || e.status === "paused" || store.state(e.id).waitingOn || store.state(e.id).failures > 0);
  if (held.length) {
    lines.push("Held up:");
    for (const e of held) {
      const st = store.state(e.id);
      const why = e.status !== "active" ? e.status : st.waitingOn ? "waiting on the owner" : `${st.failures} failed turn(s) in a row`;
      lines.push(`- ${e.name}: ${why}`);
    }
  }
  return lines.join("\n");
}

/**
 * The heartbeat text when it is due, else null. Due when nobody is running or about to, the floor has been
 * quiet for the set time, and either someone worked since the floor manager last looked or tasks are still open.
 */
export function heartbeatDue(store: Store, fm: Employee, running: ReadonlySet<string>, lastBeat: number, now: number): string | null {
  const set = store.settings();
  if (!set.heartbeat || fm.status !== "active" || running.size > 0 || store.pause()) return null;
  if (store.queue(fm.id).some((i) => !i.quiet)) return null; // he is about to be woken anyway
  const team = others(store, fm);
  if (!team.length) return null;
  // Someone with mail to read and nothing in the way will start by itself: the floor is not quiet yet.
  const ready = team.some((e) => {
    const st = store.state(e.id);
    return e.status === "active" && !st.waitingOn && !(st.retryAt && Date.parse(st.retryAt) > now) && store.queue(e.id).some((i) => !i.quiet);
  });
  if (ready) return null;
  const lastWork = Math.max(0, ...team.map((e) => at(store.state(e.id).lastTurnAt)));
  if (now - lastWork < set.heartbeatQuietMs) return null;
  const looked = Math.max(lastBeat, at(store.state(fm.id).lastTurnAt));
  const moved = lastWork > looked;
  const openTasks = store.tasks().some((t) => t.status !== "done");
  if (!moved && !(openTasks && now - looked >= set.heartbeatQuietMs * REPEAT)) return null;
  const minutes = Math.round((now - lastWork) / 60_000);
  return [
    `Floor heartbeat: the floor has been quiet for ${minutes} minute(s)${moved ? " after work was done" : " and tasks are still open"}.`,
    "",
    digest(store, fm, looked),
    "",
    "Look at the state of the floor above. Re-engage anyone stalled or blocked with a `request`, hand out what is open and unowned, and keep the task list true. " +
    "Tell the owner only about a finished result or a real blocker. If everything is in order, say so in one line and stop.",
  ].join("\n");
}

export const STANDUP_TEXT =
  "Stand-up. Review everyone on the floor: who is doing what, and whether each is still moving. Check the task list: is the work in flight on track, and is anything blocked or without an owner? " +
  "Re-engage anyone stalled with a `request`, and keep the task list true. Then give the owner a short report: what was finished, what is in flight, what is blocked.";
