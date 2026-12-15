// Messages: the checks, the delivery, and the tool an employee sends with.
import { notesTools } from "./upkeep.ts";
import { scheduleTools } from "./schedules.ts";
import { backupTools } from "./backup-tools.ts";
import { openReview, reviewNotice, reviewTools, type Review } from "./review.ts";
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { OfficeTool } from "../runtime/types.ts";
import { END_TYPES, REPLY_TYPES, type Attachment, type Employee, type Message, type MessageType } from "../types.ts";

/** A thread deeper than this is going in circles. */
export const HOP_CAP = 12;
const ALL_TYPES: readonly string[] = [...REPLY_TYPES, ...END_TYPES];
export const expectsReply = (t: MessageType) => (REPLY_TYPES as readonly string[]).includes(t);

export interface SendInput {
  to: string;
  type: string;
  subject: string;
  body: string;
  work?: string;
  replyTo?: string;
  /** The office's own notices only: the receiver is not woken for it; it reads it at its next wake. */
  quiet?: boolean;
}

export type SendResult = { ok: true; message: Message; review?: Review } | { ok: false; reason: string };

/** Who a `to` value means for this sender: an employee id, or "owner". */
export function resolveTo(store: Store, from: Employee | null, to: string): { id: string } | { reason: string } {
  const all = store.employees();
  const key = to.trim();
  const low = key.toLowerCase();
  if (!key) return { reason: "`to` is empty." };
  if (low === "owner") return { id: "owner" };
  if (low === "manager") {
    if (!from) return { reason: "`manager` only works for an employee." };
    return { id: from.reportsTo };
  }
  if (low === "michael" || low === "floor-manager") {
    const fm = all.find((e) => e.isFloorManager && e.status !== "archived");
    if (fm) return { id: fm.id };
    if (low === "floor-manager") return { reason: "This office has no floor manager yet. Write to your manager or to `owner`." };
  }
  const byId = all.find((e) => e.id === key);
  const hit = byId ?? (() => {
    const named = all.filter((e) => e.name.toLowerCase() === low && e.status !== "archived");
    return named.length === 1 ? named[0] : undefined;
  })();
  if (!hit) {
    const names = all.filter((e) => e.status !== "archived").map((e) => `${e.name} (${e.id})`).join(", ");
    return { reason: `No employee is called "${to}". On the floor: ${names || "nobody"}. You may also use \`manager\` or \`owner\`.` };
  }
  if (hit.status === "archived") return { reason: `${hit.name} is archived and takes no mail.` };
  return { id: hit.id };
}

/** Check a message, keep it for good, and put it in the receiver's inbox. A bad message is refused with the reason. */
export function sendMessage(store: Store, fromId: string, input: SendInput): SendResult {
  const from = fromId === "owner" || fromId === "office" ? null : store.employee(fromId);
  if (fromId !== "owner" && fromId !== "office" && !from) return { ok: false, reason: `Unknown sender: ${fromId}` };
  if (!ALL_TYPES.includes(input.type)) {
    return { ok: false, reason: `type must be one of: ${ALL_TYPES.join(", ")}.` };
  }
  const type = input.type as MessageType;
  const subject = (input.subject ?? "").trim();
  const body = (input.body ?? "").trim();
  if (!subject) return { ok: false, reason: "subject is empty." };
  if (subject.length > 200) return { ok: false, reason: "subject is longer than 200 characters. Put the detail in the body." };
  if (!body) return { ok: false, reason: "body is empty." };
  const dest = resolveTo(store, from ?? null, input.to ?? "");
  if ("reason" in dest) return { ok: false, reason: dest.reason };
  if (dest.id === fromId) return { ok: false, reason: "You cannot send a message to yourself. Use your handoff or memory file for notes." };

  let thread: string | null = null;
  let hops = 0;
  let work = (input.work ?? "").trim();
  if (input.replyTo) {
    const parent = store.message(input.replyTo);
    if (!parent) return { ok: false, reason: `replyTo names no message: ${input.replyTo}` };
    if (!expectsReply(parent.type) && !expectsReply(type)) {
      return {
        ok: false,
        reason: `Message ${parent.id} was a "${parent.type}", which ends its thread and is never answered. Send nothing. If there is new work, open it with a request, query or propose.`,
      };
    }
    thread = parent.thread;
    hops = parent.hops + 1;
    work ||= parent.work;
    if (hops > HOP_CAP) {
      store.log("message-dropped", { from: fromId, to: dest.id, thread, hops, reason: "hop cap" });
      return { ok: false, reason: `This thread is ${hops} messages deep, past the limit of ${HOP_CAP}. Stop replying in it. If it is stuck, take it to your manager in a new message.` };
    }
  }
  if (!work) return { ok: false, reason: "work is empty. Name the piece of work this is about (a task, a branch, a short name)." };

  const id = newId("m");
  const message: Message = {
    id, from: fromId, to: dest.id, type, subject, body, work,
    thread: thread ?? id, replyTo: input.replyTo ?? null, time: nowIso(), hops,
  };
  store.saveMessage(message);
  if (dest.id !== "owner") {
    store.enqueue(dest.id, { id, source: "mail", from: fromId, text: body, message, quiet: fromId === "office" && Boolean(input.quiet) });
  }
  store.log("message", { id, from: fromId, to: dest.id, type, subject, work, thread: message.thread, hops });
  // A `done` naming commits opens a review for the receiver; it is in front of the reviewer at the wake the `done` brings.
  let review: Review | null = null;
  if (type === "done" && from) {
    try { review = openReview(store, message); } catch (e) { store.log("review-problem", { message: id, error: String((e as Error)?.message ?? e).slice(0, 300) }); }
    if (review) {
      sendMessage(store, "office", {
        to: review.reviewer, type: "note", work: `review ${review.id}`, quiet: true,
        subject: `Review ${review.id}: ${subject}`.slice(0, 200), body: reviewNotice(store, review),
      });
    }
  }
  return { ok: true, message, ...(review ? { review } : {}) };
}

/**
 * The owner speaks to an employee. If that employee has a manager, the manager is told, quietly:
 * the notice does not cost the manager a turn; it is in front of it at its next wake.
 */
export function ownerSay(store: Store, employeeId: string, text: string, attachments: Attachment[] = [], id = newId("m")): string {
  const emp = store.employee(employeeId);
  if (!emp) throw new Error(`no such employee: ${employeeId}`);
  store.enqueue(emp.id, { id, source: "owner", from: "owner", text, attachments });
  if (emp.reportsTo !== "owner" && store.employee(emp.reportsTo)) {
    sendMessage(store, "office", {
      to: emp.reportsTo, type: "note", work: "owner-direct", quiet: true,
      subject: `The owner gave ${emp.name} work directly`,
      body: `The owner wrote to ${emp.name} (${emp.id}):\n\n${text}${attachments.length ? `\n\n(${attachments.length} file(s) attached)` : ""}\n\nThis is for your information. No reply is needed.`,
    });
  }
  return id;
}

/** The tools every employee's session gets. */
export function officeTools(store: Store, emp: Employee): OfficeTool[] {
  return [
    {
      name: "send_message",
      description:
        "Send one message to a colleague, your manager or the owner. " +
        "request, query and propose expect a reply. inform, note, done, agree and refuse end a thread and are never answered. " +
        "Never send a message that only thanks or acknowledges.",
      params: {
        to: { type: "string", description: "An employee's id or name, or `manager`, `michael`, or `owner`." },
        type: { type: "string", enum: ALL_TYPES, description: "request | query | propose (reply expected), or inform | note | done | agree | refuse (no reply)." },
        subject: { type: "string", description: "One line, under 200 characters." },
        body: { type: "string", description: "The whole message. For a request: the goal, the result wanted, what to use and read, and where the job ends." },
        work: { type: "string", optional: true, description: "The piece of work this is about. Required for a new thread; a reply inherits it." },
        replyTo: { type: "string", optional: true, description: "The id of the message you are answering, when you are answering one." },
      },
      async run(args) {
        const r = sendMessage(store, emp.id, args as unknown as SendInput);
        if (!r.ok) return { text: `Not sent. ${r.reason}`, isError: true };
        const m = r.message;
        const who = m.to === "owner" ? "the owner" : (store.employee(m.to)?.name ?? m.to);
        const there = m.to === "owner" ? undefined : store.employee(m.to);
        const away = there && there.status !== "active" ? ` Note: ${there.name} is ${there.status} and takes no turns now; the message waits until the owner starts them again. If it is urgent, tell your manager.` : "";
        const rev = r.review ? ` The office opened review ${r.review.id} of ${r.review.commits.length} commit(s) for ${who}; you are told its verdict. Do not push these commits to a main branch before it is accepted.` : "";
        return { text: `Sent to ${who} as ${m.id} (${m.type}).${away} ${expectsReply(m.type) ? "You will be woken when the reply comes; do not wait in this turn." : "This ends the thread; no reply will come."}${rev}` };
      },
    },
    ...notesTools(store, emp),
    ...scheduleTools(store, emp),
    ...backupTools(store, emp),
    ...reviewTools(store, emp, sendMessage),
  ];
}
