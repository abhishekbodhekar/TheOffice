// Sends each employee's turns to the runtime it is set to: the Agent SDK, a live terminal, Codex, or OpenCode.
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
      if (!this.codex) return Promise.resolve(refused(req, "this office runs no Codex"));
      return this.codex.runTurn(req, emit);
    }
    // OpenCode is not built yet (docs/opencode-plan.md, step 3): its turn fails, and never falls through to Claude.
    if (req.engine === "opencode") return Promise.resolve(refused(req, "this office runs no OpenCode"));
    return (req.runtime === "terminal" ? this.terminal : this.sdk).runTurn(req, emit);
  }

  keep(specs: SessionSpec[]): void {
    // A Codex employee's terminal is its own app-server, which Codex's terminal app views: the Codex runtime keeps it.
    this.terminal.keep?.(specs.filter((s) => s.runtime === "terminal" && (s.engine ?? "claude") === "claude"));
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

function refused(req: TurnRequest, error: string): TurnOutcome {
  return { ok: false, sessionId: req.resume, result: "", error, costUsd: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null };
}
