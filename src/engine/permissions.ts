// Permission questions: what the rules do not allow goes to the owner. Checks are never switched off.
import { newId, nowIso } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Employee, PermissionLevel, PermissionRequest } from "../types.ts";
import { boundary } from "./boundary.ts";
import { ANSWERED_IN_TERMINAL } from "../runtime/types.ts";

export const BASE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "Skill"];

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

const SHELL_WORDS = new Set(["for", "fi", "done", "export", "exit", "return", "local", "read", "shift", ":", "set", "unset", "wait"]);
const LEADERS = /^(if|then|else|elif|do|while|until|!|time)\s+/;
/** Commands that run the command named in their arguments. */
const RUNNERS = new Set(["xargs", "env", "nohup", "timeout"]);

/**
 * True when every command in a shell line is on the everyday list. Claude Code lets a single listed command
 * through, but asks about the same commands chained, grouped or written with a heredoc; that question tells
 * the owner nothing new, so such a line is allowed here. One command off the list, or anything this cannot
 * read with confidence, and the owner is asked as before.
 */
export function everyday(command: string, allowed: string[]): boolean {
  if (!command.trim() || command.length > 20_000) return false;
  const ok = new Set(allowed);
  // 1. Heredoc bodies are data, not commands.
  const lines = command.replace(/\\\n/g, " ").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const tag = /<<-?\s*(['"]?)(\w+)\1/.exec(line);
    if (!tag) { kept.push(line); continue; }
    kept.push(line.replace(/<<-?\s*(['"]?)\w+\1/, " "));
    const quoted = Boolean(tag[1]);
    let j = i + 1;
    while (j < lines.length && lines[j]!.trim() !== tag[2]) {
      if (!quoted && /\$\(|`/.test(lines[j]!)) return false; // an unquoted heredoc runs what is inside $( )
      j++;
    }
    if (j >= lines.length) return false; // the heredoc never ends
    i = j;
  }
  let text = kept.join("\n");
  // 2. Quoted text is data too, unless double quotes hold a command to run.
  text = text.replace(/'[^']*'/g, " Q ");
  let bad = false;
  text = text.replace(/"(?:[^"\\]|\\.)*"/g, (q) => { if (/\$\(|`/.test(q)) bad = true; return " Q "; });
  if (bad || /['"\\]/.test(text)) return false;
  // 3. A command inside $( ), backticks or a group is one more command to check.
  text = text.replace(/\$\(|<\(|>\(|`/g, " ; ").replace(/[(){}]/g, " ");
  // 4. Where output goes does not change which commands run.
  text = text.replace(/\d*>>?\s*&?\s*[^\s;|&]+|&>\s*[^\s;|&]+|<\s*[^\s;|&]+/g, " ");
  for (const raw of text.split(/&&|\|\||[;|&\n]/)) {
    let part = raw.trim();
    while (LEADERS.test(part)) part = part.replace(LEADERS, "");
    const words = part.split(/\s+/).filter(Boolean);
    while (words.length && /^\w+=/.test(words[0]!)) words.shift(); // NAME=value before a command
    const cmd = words[0];
    if (!cmd || SHELL_WORDS.has(cmd)) continue;
    if (cmd === "office-secret") {
      // The office's own command. What it runs comes after `--`, and is checked like any other command.
      const at = words.indexOf("--");
      if (words[1] === "list" && words.length === 2) continue;
      if (words[1] !== "run" || at < 0) return false;
      const inner = words[at + 1];
      if (!inner || !ok.has(inner)) return false;
      continue;
    }
    if (!ok.has(cmd)) return false;
    if (RUNNERS.has(cmd)) {
      const inner = words.slice(1).find((w) => !w.startsWith("-") && !/^\w+=/.test(w) && !/^\d+[smh]?$/.test(w));
      if (inner && !ok.has(inner)) return false;
    }
    if (cmd === "find") {
      if (words.includes("-delete")) return false;
      for (let k = 0; k < words.length; k++) {
        if (/^-(exec|execdir|ok|okdir)$/.test(words[k]!) && !ok.has(words[k + 1] ?? "")) return false;
      }
    }
  }
  return true;
}

/** The commands an employee may run without a question: the everyday list plus what the owner allowed it for good. */
export function allowedFor(store: Store, emp: Employee): string[] {
  const own = emp.allowedTools.map((t) => /^Bash\(([\w./-]+):\*\)$/.exec(t)?.[1]).filter((c): c is string => Boolean(c));
  return [...store.settings().allowedCommands, ...own];
}

/** `mode`: the owner changed this employee's level to "auto" during the turn, so the session switches to it with this answer. */
export type Decision = { allow: true; mode?: "auto" } | { allow: false; message: string };

/** How an employee's tool calls are checked now: its own level if the owner set one; a temp follows whoever started it; otherwise the office setting. */
export function levelFor(store: Store, emp: Employee): PermissionLevel {
  return emp.permissions ?? (emp.startedBy ? store.employee(emp.startedBy)?.permissions : undefined) ?? store.settings().permissions;
}

/** Ask the owner and wait: for an answer, for the time limit, or for the turn to be cut. */
export async function askPermission(
  store: Store, emp: Employee, tool: string, input: Record<string, unknown>, signal: AbortSignal, pollMs = 500,
  started: PermissionLevel = levelFor(store, emp),
): Promise<Decision> {
  // The owner may change the level while a turn runs. The turn began under `started`; what holds is the level now.
  const now = (): PermissionLevel => levelFor(store, store.employee(emp.id) ?? emp);
  // Under "auto" Claude Code's own checker decides. A session that began under another level is switched with an allowed answer.
  const allowed = (): Decision => (now() === "auto" && started !== "auto" ? { allow: true, mode: "auto" } : { allow: true });
  // The file boundaries come first and hold at every level.
  const edge = boundary(store, emp, tool, input);
  if (edge.kind === "deny") {
    store.log("boundary-denied", { employee: emp.id, tool });
    return { allow: false, message: edge.message };
  }
  if (now() === "all" && edge.kind !== "ask") {
    if (started !== "all") store.log("permission-auto", { employee: emp.id, tool, why: "the level is now all" });
    return { allow: true };
  }
  if (edge.kind !== "ask" && tool === "Bash" && typeof input.command === "string" && everyday(input.command, allowedFor(store, emp))) {
    store.log("permission-auto", { employee: emp.id, tool, why: "everyday commands only" });
    return allowed();
  }
  // The owner allowed a tool for good. "Always" on a shell question can save a bare "Bash": every command, then.
  if (edge.kind !== "ask" && emp.allowedTools.includes(tool)) {
    store.log("permission-auto", { employee: emp.id, tool, why: "the owner allowed it for good" });
    return allowed();
  }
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
      if (cur.status === "allowed") return allowed();
      if (now() === "all" && edge.kind !== "ask") {
        // Switched to "all" while this question waited: it needs no answer any more.
        store.savePermission({ ...cur, status: "allowed", answer: "the level is now all", answeredAt: nowIso() });
        store.log("permission-auto", { employee: emp.id, tool, why: "the level is now all" });
        return { allow: true };
      }
      if (cur.status === "denied") {
        return { allow: false, message: `The owner denied this${cur.answer ? `: ${cur.answer}` : "."} Do not try it again. Find another way or ask your manager.` };
      }
      if (signal.aborted && signal.reason === ANSWERED_IN_TERMINAL) {
        // The owner answered the terminal's own prompt; the office's copy of the question is closed with it.
        store.savePermission({ ...cur, status: "expired", answer: "answered in the terminal", answeredAt: nowIso() });
        store.log("permission-answered", { permission: req.id, employee: emp.id, by: "terminal" });
        return { allow: false, message: "Answered in the terminal." };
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
