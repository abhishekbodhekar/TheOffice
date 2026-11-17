// Builds the text an employee is woken with, and its standing instructions.
import type { Attachment, Employee, QueueItem } from "../types.ts";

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

const TITLE: Record<QueueItem["source"], (from: string) => string> = {
  owner: () => "From the owner",
  mail: (from) => `Mail from ${from}`,
  schedule: (from) => `Schedule: ${from}`,
  recovery: () => "Recovery notice from The Office",
};

/** The body of a wake: every waiting item in full, oldest first. This is what the record keeps. */
export function wakeBody(items: QueueItem[], redeliver: string[]): string {
  return items
    .map((it) => {
      const again = redeliver.includes(it.id)
        ? " (repeated: a turn that did not finish may already have seen this)"
        : "";
      return [`--- ${TITLE[it.source](it.from)}${again} ---`, it.text, files(it.attachments)].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

/** The full prompt of a turn. The folder line changes with the machine, so it is here, not in the standing text. */
export function wakePrompt(items: QueueItem[], redeliver: string[], employeeFolder: string, time: string): string {
  return `[The Office] Wake at ${time}. Your folder: ${employeeFolder}\n\n${wakeBody(items, redeliver)}`;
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
    "You have your own folder. Its location is given at the top of every wake message. It holds identity.md (who you are, written by the app), memory.md (your durable facts; rules under the Rules heading) and handoff.md (work in flight).",
    "At the start of a session read handoff.md and the Rules part of memory.md. Before you stop, bring your section of handoff.md up to date.",
    "You are woken by messages. Each wake prints everything that is waiting for you. When you have done what was asked, say what you did and stop; you will be woken again when there is more.",
    "A recovery notice means your last turn was cut short: check the real state of your files before carrying on.",
  ].filter(Boolean).join("\n\n");
}
