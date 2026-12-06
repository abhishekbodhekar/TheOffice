// Sends each employee's turns to the runtime it is set to: the Agent SDK, or a live terminal.
import type { LooseEvent, Runtime, RuntimeEvent, SessionSpec, TurnOutcome, TurnRequest } from "./types.ts";

export class RouterRuntime implements Runtime {
  private readonly sdk: Runtime;
  private readonly terminal: Runtime;

  constructor(sdk: Runtime, terminal: Runtime) {
    this.sdk = sdk;
    this.terminal = terminal;
  }

  set onLoose(fn: ((employeeId: string, e: LooseEvent) => void) | undefined) {
    this.terminal.onLoose = fn;
  }

  runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    return (req.runtime === "terminal" ? this.terminal : this.sdk).runTurn(req, emit);
  }

  keep(specs: SessionSpec[]): void {
    this.terminal.keep?.(specs.filter((s) => s.runtime === "terminal"));
  }

  holds(employeeId: string): string | null {
    return this.terminal.holds?.(employeeId) ?? null;
  }

  async close(): Promise<void> {
    await this.terminal.close?.();
    await this.sdk.close?.();
  }
}
