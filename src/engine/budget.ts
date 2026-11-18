// Token budgets: how much the office and each employee may use in a rolling 24 hours.
// Counted in "work tokens": input + output + cache writes. Cache reads are left out, because the same context
// read again costs almost nothing against a plan. What the owner types into a terminal is not counted.
import { readLines } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Usage } from "../types.ts";

const DAY = 24 * 3600_000;
export const workTokens = (u: Usage) => (u.input || 0) + (u.output || 0) + (u.cacheWrite || 0);

export class Budget {
  private rows: { t: number; e: string; n: number }[] = [];

  constructor(store: Store) {
    const from = Date.now() - DAY;
    for (const r of readLines<{ t: string; employee: string } & Usage>(store.p("usage.jsonl"))) {
      const t = Date.parse(r.t);
      if (t >= from && r.employee) this.rows.push({ t, e: r.employee, n: workTokens(r) });
    }
  }

  add(employee: string, usage: Usage): void {
    this.rows.push({ t: Date.now(), e: employee, n: workTokens(usage) });
  }

  /** Work tokens in the last 24 hours: of one employee, or of the whole office. */
  used(employee?: string): number {
    const from = Date.now() - DAY;
    if (this.rows.length && this.rows[0]!.t < from) this.rows = this.rows.filter((r) => r.t >= from);
    let n = 0;
    for (const r of this.rows) if (!employee || r.e === employee) n += r.n;
    return n;
  }
}
