// A stand-in runtime that plays scripted turns, so the engine is tested fast and without Claude.
import fs from "node:fs";
import path from "node:path";
import type { Runtime, RuntimeEvent, TurnOutcome, TurnRequest } from "./types.ts";

export type FakeStep = (req: TurnRequest, emit: (e: RuntimeEvent) => void) => Promise<Partial<TurnOutcome> | void>;

export class FakeRuntime implements Runtime {
  readonly calls: TurnRequest[] = [];
  /** Most turns seen running at once for one employee. Must stay 1. */
  maxAtOncePerEmployee = 0;
  maxAtOnce = 0;
  private live = new Map<string, number>();
  private n = 0;
  private readonly step: FakeStep;

  constructor(step: FakeStep = async () => {}) {
    this.step = step;
  }

  async runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    this.calls.push(req);
    const live = (this.live.get(req.employeeId) ?? 0) + 1;
    this.live.set(req.employeeId, live);
    this.maxAtOncePerEmployee = Math.max(this.maxAtOncePerEmployee, live);
    this.maxAtOnce = Math.max(this.maxAtOnce, [...this.live.values()].reduce((a, b) => a + b, 0));
    const sessionId = req.resume ?? `fake-session-${++this.n}`;
    // Like Claude Code: the transcript lives under the config folder, named by employee and session.
    const file = path.join(req.configDir, "projects", req.employeeId, `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ prompt: req.prompt }) + "\n");
    emit({ type: "session", sessionId, model: req.model, login: "fake" });
    const base: TurnOutcome = {
      ok: true, sessionId, result: "done", error: null, costUsd: 0.01,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, contextTokens: 1000,
    };
    try {
      const over = await this.step(req, emit);
      return { ...base, ...(over ?? {}) };
    } finally {
      this.live.set(req.employeeId, (this.live.get(req.employeeId) ?? 1) - 1);
    }
  }
}
