// Guardrails inside one turn: a loop, an error storm, or spending far too fast.
import type { RuntimeEvent } from "../runtime/types.ts";

export interface GuardLimits {
  loopLimit: number;
  errorLimit: number;
  outputTokensPerMinute: number;
}

export interface Trip {
  rule: "loop" | "errors" | "spend";
  detail: string;
}

export class TurnGuard {
  private lastCall = "";
  private sameCalls = 0;
  private lastName = "";
  private errors = 0;
  private spend: { t: number; n: number }[] = [];
  private readonly limits: GuardLimits;
  private readonly now: () => number;

  constructor(limits: GuardLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  /** Feed every event of the turn. Returns the rule that tripped, if one did. */
  see(e: RuntimeEvent): Trip | null {
    if (e.type === "tool_use") {
      const key = `${e.name} ${JSON.stringify(e.input)}`;
      this.sameCalls = key === this.lastCall ? this.sameCalls + 1 : 1;
      this.lastCall = key;
      this.lastName = e.name;
      if (this.sameCalls >= this.limits.loopLimit) {
        return { rule: "loop", detail: `you made the same ${e.name} call ${this.sameCalls} times in a row` };
      }
    } else if (e.type === "tool_result") {
      this.errors = e.isError ? this.errors + 1 : 0;
      if (this.errors >= this.limits.errorLimit) {
        return { rule: "errors", detail: `${this.errors} tool calls in a row failed (the last was ${this.lastName || "a tool"})` };
      }
    } else if (e.type === "usage") {
      const t = this.now();
      this.spend.push({ t, n: e.outputTokens });
      this.spend = this.spend.filter((x) => t - x.t <= 60_000);
      const sum = this.spend.reduce((a, x) => a + x.n, 0);
      if (sum > this.limits.outputTokensPerMinute) {
        return { rule: "spend", detail: `you wrote ${sum} output tokens in one minute, over the limit of ${this.limits.outputTokensPerMinute}` };
      }
    }
    return null;
  }
}

export function guardNotice(level: number, detail: string): string {
  if (level <= 1) {
    return `Guardrail warning: ${detail}. Your turn was cut. Do not do the same again. Step back, work out why it happened, and take a different approach. If you are stuck, tell your manager.`;
  }
  return `Guardrail, second time: ${detail}. Stop working on this now. Write where you are into handoff.md, send your manager one message saying what is going wrong, then end your turn and wait for them. One more trip stops you.`;
}

export const KEEP_NOTE =
  "Keep: the current task and its state, recent decisions and the reasons for them, open questions, who is waiting on what, message ids still to answer, and the file paths in play.";

export const CLEAR_TEXT =
  "The office is about to end this session and start you a fresh one. Bring your section of handoff.md fully up to date now: " +
  "the current task and its state, what is next, files in play, and open questions. Put any durable fact into memory.md. Then end your turn. " +
  "Your next session starts with no memory of this one beyond those two files.";
