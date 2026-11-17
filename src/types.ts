// Shared shapes. Every path stored in the data folder is relative to it.

export type EmployeeStatus = "active" | "paused" | "stopped" | "archived";

export interface Employee {
  id: string;
  name: string;
  role: string;
  instructions: string;
  /** Another employee's id, or "owner". */
  reportsTo: string;
  isFloorManager: boolean;
  model: string;
  project: string | null;
  /** Extra tools this employee may use without asking. */
  allowedTools: string[];
  kind: "employee" | "temp";
  status: EmployeeStatus;
  createdAt: string;
}

export interface Lock {
  /** Id of the server run that started the turn. */
  serverRunId: string;
  turnId: string;
  /** Process id of the Claude Code child, once known. It leads its own process group. */
  pid: number | null;
  /** Start time of that process as the system reports it; guards against a reused pid. */
  pidStarted: string | null;
  /** Ids of the queue items this turn was woken with. */
  items: string[];
  since: string;
}

export interface EmployeeState {
  sessionId: string | null;
  pastSessions: string[];
  lock: Lock | null;
  /** Tokens in the context after the last model call. */
  contextTokens: number | null;
  lastTurnAt: string | null;
  lastError: string | null;
  turns: number;
  /** Failed turns in a row. */
  failures: number;
  /** Do not start a turn before this time (set after a failure). */
  retryAt: string | null;
  /** Queue items that may already have been seen by a turn that did not finish. */
  redeliver: string[];
}

export type WakeSource = "owner" | "mail" | "schedule" | "recovery";

export interface Attachment {
  /** Relative to the employee's own folder. */
  path: string;
  name: string;
  size: number;
  kind: string;
}

/** One thing waiting to wake an employee. Stored as a file in its inbox. */
export interface QueueItem {
  id: string;
  source: WakeSource;
  from: string;
  text: string;
  attachments: Attachment[];
  time: string;
}

/** One line of an employee's conversation record. */
export type RecordEvent = { t: string; turn: string } & (
  | { type: "wake"; sources: WakeSource[]; items: string[]; text: string; attachments: Attachment[] }
  | { type: "turn_started"; sessionId: string; model: string; resumed: boolean }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; content: string; isError: boolean; truncated: boolean }
  | { type: "turn_ended"; result: string; costUsd: number; usage: Usage; contextTokens: number | null; durationMs: number }
  | { type: "turn_failed"; error: string; interrupted: boolean }
);

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface OfficeSettings {
  formatVersion: number;
  /** Most turns that may run at once. */
  runSlots: number;
  /** Largest attached file, in bytes. */
  maxUploadBytes: number;
  defaultModel: string;
}
