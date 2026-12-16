// Sends each employee's turns to the runtime it is set to: the Agent SDK, a live terminal, or Codex.
import type { LooseEvent, Runtime, RuntimeEvent, SessionSpec, TurnOutcome, TurnRequest } from "./types.ts";

export class RouterRuntime implements Runtime {
  private readonly sdk: Runtime;
  private readonly terminal: Runtime;
  private readonly codex: Runtime | null;

  constructor(sdk: Runtime, terminal: Runtime, codex: Runtime | null = null) {
    this.sdk = sdk;
    this.terminal = terminal;
    this.codex = codex;
  }

  set onLoose(fn: ((employeeId: string, e: LooseEvent) => void) | undefined) {
    this.terminal.onLoose = fn;
    if (this.codex) this.codex.onLoose = fn;
  }

  runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    if (req.engine === "codex") {
      if (!this.codex) return Promise.resolve({ ok: false, sessionId: req.resume, result: "", error: "this office runs no Codex", costUsd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null });
      return this.codex.runTurn(req, emit);
    }
    return (req.runtime === "terminal" ? this.terminal : this.sdk).runTurn(req, emit);
  }

  keep(specs: SessionSpec[]): void {
    // A Codex employee's terminal is its own app-server, which Codex's terminal app views: the Codex runtime keeps it.
    this.terminal.keep?.(specs.filter((s) => s.runtime === "terminal" && s.engine !== "codex"));
    this.codex?.keep?.(specs.filter((s) => s.runtime === "terminal" && s.engine === "codex"));
  }

  holds(employeeId: string): string | null {
    return this.terminal.holds?.(employeeId) ?? this.codex?.holds?.(employeeId) ?? null;
  }

  async close(): Promise<void> {
    await this.terminal.close?.();
    await this.sdk.close?.();
    await this.codex?.close?.();
  }
}
