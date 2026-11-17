// The runtime adapter boundary. The engine knows only these shapes, never the Agent SDK.
import type { Usage } from "../types.ts";

export interface TurnRequest {
  employeeId: string;
  /** Folder the session works in. */
  cwd: string;
  /** Claude Code's own folder inside the data folder. */
  configDir: string;
  prompt: string;
  /** Session to carry on, or null to start one. */
  resume: string | null;
  model: string;
  allowedTools: string[];
  /** Standing text added to Claude Code's system prompt. */
  standing: string;
  signal: AbortSignal;
}

export type RuntimeEvent =
  | { type: "session"; sessionId: string; model: string; login: string }
  | { type: "spawned"; pid: number }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; content: string; isError: boolean };

export interface TurnOutcome {
  ok: boolean;
  sessionId: string | null;
  result: string;
  error: string | null;
  costUsd: number;
  usage: Usage;
  contextTokens: number | null;
}

export interface Runtime {
  runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome>;
}
