// The runtime adapter boundary. The engine knows only these shapes, never the Agent SDK.
import type { Engine, Usage } from "../types.ts";

export interface TurnRequest {
  employeeId: string;
  /** How this employee runs: through the Agent SDK, or as a live Claude Code terminal. */
  runtime: "sdk" | "terminal";
  /** Which agent runs the turn: Claude Code, Codex or OpenCode. */
  engine?: Engine;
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
  /** Office tools this session may call. They run inside the server. */
  tools: OfficeTool[];
  /** Outside tool servers this session starts with, by name, in the form Claude Code takes. May hold key values. */
  servers: Record<string, Record<string, unknown>>;
  /** Skills this session may not use, by name. Every other skill in Claude Code's folder is open to it. */
  skillsOff: string[];
  /** Other folders the session may edit, beside `cwd`. */
  extraDirs: string[];
  /** How tool calls are checked: see `OfficeSettings.permissions`. */
  permissions: "ask" | "auto" | "all";
  /** Called for a tool call the rules do not allow. The answer is the owner's. */
  /** The office's file boundaries, looked at before every tool call at every level. Null: nothing to say. */
  checkTool?(tool: string, input: Record<string, unknown>): { decision: "deny" | "ask"; reason: string } | null;
  askPermission(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ allow: true; mode?: "auto" } | { allow: false; message: string }>;
}

export interface ToolParam {
  type: "string" | "number" | "boolean";
  description: string;
  optional?: boolean;
  enum?: readonly string[];
}

/** A tool the office gives a session. Named mcp__office__<name> inside Claude Code. */
export interface OfficeTool {
  name: string;
  description: string;
  params: Record<string, ToolParam>;
  run(args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}

export const toolId = (name: string) => `mcp__office__${name}`;

/** The office's tools as a tool server lists them (MCP tools/list), for the bridge client inside Codex and OpenCode. */
export function toolList(tools: OfficeTool[]): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return tools.map((t) => ({
    name: t.name, description: t.description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(t.params).map(([k, p]) => [k, { type: p.type, description: p.description, ...(p.enum ? { enum: p.enum } : {}) }])),
      required: Object.entries(t.params).filter(([, p]) => !p.optional).map(([k]) => k),
    },
  }));
}

/** One call of an office tool through the bridge client: its answer, or the reason it could not run. */
export async function runTool(tools: OfficeTool[], name: unknown, args: unknown): Promise<{ text: string; isError?: boolean }> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { text: `No such office tool: ${String(name)}`, isError: true };
  try { return await tool.run(args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}); }
  catch (e) { return { text: `The office tool failed: ${String((e as Error)?.message ?? e)}`, isError: true }; }
}

export type RuntimeEvent =
  | { type: "session"; sessionId: string; model: string; login: string }
  | { type: "spawned"; pid: number }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; content: string; isError: boolean }
  /** Output tokens of one model reply, for the spend-speed rule. */
  | { type: "usage"; outputTokens: number }
  /** The Claude plan's usage limit: a warning, or reached. `resetsAt` is a time in milliseconds. */
  | { type: "limit"; reached: boolean; resetsAt: number | null; kind: string | null }
  | { type: "compacted"; preTokens: number; postTokens: number | null };

export interface TurnOutcome {
  ok: boolean;
  sessionId: string | null;
  result: string;
  error: string | null;
  costUsd: number;
  usage: Usage;
  contextTokens: number | null;
  /** Set when the turn ended because the plan's usage limit was reached. */
  limited?: { resetsAt: number | null };
}

/** Everything about a session except the words of one turn. */
export type SessionSpec = Omit<TurnRequest, "prompt" | "signal">;

/** Something that happened in a live terminal outside a turn the office started. */
export type LooseEvent =
  | RuntimeEvent
  /** The model was changed inside the terminal (/model). `model` is the name to keep for the employee. */
  | { type: "model"; model: string }
  /** The permission mode was changed inside the terminal (Shift+Tab). `permissions` is the office level it means. */
  | { type: "level"; permissions: "ask" | "auto" | "all" }
  /** The owner typed a prompt into the terminal. */
  | { type: "typed"; text: string }
  /** The terminal finished what the owner typed, or reported how full its context is. */
  | { type: "idle"; contextTokens?: number | null }
  | { type: "problem"; text: string };

export interface Runtime {
  runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome>;
  /** Keep a live session open between turns for exactly these employees (the terminal runtime). */
  keep?(specs: SessionSpec[]): void;
  /** The session an employee's open terminal is on, or null. A new one has no transcript until its first prompt. */
  holds?(employeeId: string): string | null;
  /** Told about what happens in a live session between turns. Set by the engine. */
  onLoose?: ((employeeId: string, e: LooseEvent) => void) | undefined;
  close?(): Promise<void>;
}

/** The abort reason a terminal gives a permission question whose own prompt was answered there: the office's copy is over. */
export const ANSWERED_IN_TERMINAL = "answered-in-terminal";
