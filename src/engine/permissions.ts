// Permission questions: what the rules do not allow goes to the owner. Checks are never switched off.
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Employee, PermissionRequest } from "../types.ts";

export const BASE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

export function commandRules(commands: string[]): string[] {
  return commands.map((c) => `Bash(${c}:*)`);
}

/** The rule that would let this call through next time. */
export function ruleFor(tool: string, input: Record<string, unknown>, allowed: string[] = []): string {
  if (tool === "Bash" && typeof input.command === "string") {
    // A command line may chain several commands. Name the first one the rules do not already allow.
    const words = input.command.split(/&&|\|\||[;|\n]/).map((part) => part.trim().split(/\s+/)[0] ?? "").filter(Boolean);
    const first = words.find((w) => !allowed.includes(w)) ?? words[0] ?? "";
    if (/^[\w./-]+$/.test(first)) return `Bash(${first}:*)`;
  }
  return tool;
}

export type Decision = { allow: true } | { allow: false; message: string };

/** Ask the owner and wait: for an answer, for the time limit, or for the turn to be cut. */
export async function askPermission(
  store: Store, emp: Employee, tool: string, input: Record<string, unknown>, signal: AbortSignal, pollMs = 500,
): Promise<Decision> {
  const text = JSON.stringify(input);
  const req: PermissionRequest = {
    id: newId("perm"), from: emp.id, tool, status: "open", time: nowIso(),
    input: text.length > 4000 ? `${text.slice(0, 4000)}…` : text,
    rule: ruleFor(tool, input, store.settings().allowedCommands),
  };
  store.savePermission(req);
  if (!store.state(emp.id).waitingOn) store.setState(emp.id, { waitingOn: req.id });
  store.log("permission-asked", { permission: req.id, employee: emp.id, tool });
  const limit = store.settings().permissionTimeoutMs;
  const end = Date.now() + limit;
  try {
    for (;;) {
      const cur = store.permissionRequests().find((p) => p.id === req.id) ?? req;
      if (cur.status === "allowed") return { allow: true };
      if (cur.status === "denied") {
        return { allow: false, message: `The owner denied this${cur.answer ? `: ${cur.answer}` : "."} Do not try it again. Find another way or ask your manager.` };
      }
      if (signal.aborted) {
        store.savePermission({ ...cur, status: "expired", answeredAt: nowIso() });
        return { allow: false, message: "The turn was cut before the owner answered." };
      }
      if (Date.now() > end) {
        store.savePermission({ ...cur, status: "expired", answeredAt: nowIso() });
        store.log("permission-expired", { permission: req.id, employee: emp.id });
        return {
          allow: false,
          message: `Nobody answered within ${Math.round(limit / 60000)} minutes, so this was not allowed. Try another way that needs no permission, or message your manager.`,
        };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    if (store.state(emp.id).waitingOn === req.id) store.setState(emp.id, { waitingOn: null });
  }
}

/** The owner's answer. `always` also adds a rule so the employee is not asked again. */
export function answerPermission(store: Store, id: string, allow: boolean, opts: { always?: boolean; reason?: string } = {}): PermissionRequest {
  const req = store.permissionRequests().find((p) => p.id === id);
  if (!req) throw new Error(`no such permission question: ${id}`);
  if (req.status !== "open") throw new Error(`permission question ${id} is already ${req.status}`);
  const done: PermissionRequest = { ...req, status: allow ? "allowed" : "denied", answer: opts.reason, answeredAt: nowIso(), always: Boolean(allow && opts.always) };
  if (done.always) {
    const emp = store.employee(req.from);
    if (emp && !emp.allowedTools.includes(req.rule)) store.updateEmployee(emp.id, { allowedTools: [...emp.allowedTools, req.rule] });
  }
  store.savePermission(done);
  store.log("permission-answered", { permission: id, employee: req.from, allow, always: done.always, by: "owner" });
  return done;
}
