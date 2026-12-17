// Shared shapes. Every path stored in the data folder is relative to it.

export type Engine = "claude" | "codex" | "opencode";
export const ENGINES: readonly Engine[] = ["claude", "codex", "opencode"];

export type EmployeeStatus = "active" | "paused" | "stopped" | "archived";

export interface Employee {
  id: string;
  name: string;
  role: string;
  instructions: string;
  /** Another employee's id, or "owner". */
  reportsTo: string;
  isFloorManager: boolean;
  /** How it runs: through the Agent SDK (the default), or as a live Claude Code terminal the owner can watch and type into. */
  runtime?: "sdk" | "terminal";
  /** Which agent does the work: Claude Code (the default) or OpenAI's Codex. A Codex employee runs in the background or as a terminal, as a Claude one does. */
  engine?: Engine;
  /** How this employee's tool calls are checked. Unset: the office setting. The owner may change it at any time, during a turn too. */
  permissions?: PermissionLevel;
  /** This employee's own token budget for 24 hours. Unset: the office's number for every employee. 0: no limit. */
  tokensPerDay?: number;
  /** Skills set for this employee alone, by name: on or off. A name not here follows the skill's own setting. */
  skills?: Record<string, boolean>;
  /** Outside tool servers set for this employee alone, by name: on or off. A name not here follows the server's own setting. */
  toolServers?: Record<string, boolean>;
  model: string;
  project: string | null;
  /** Extra tools this employee may use without asking. */
  allowedTools: string[];
  kind: "employee" | "temp";
  status: EmployeeStatus;
  createdAt: string;
  /** For a temp: the employee that started it, and its one job. */
  startedBy?: string;
  objective?: string;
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
  /** Id of the question to the owner this employee is held on, if any. */
  waitingOn: string | null;
  /** 0 fine, 1 warned, 2 restricted. A third trip stops the employee. */
  guardLevel: number;
  /** The context is to be compacted before the next turn. */
  compactDue: boolean;
  /** The session is to be ended and a fresh one started, after the handoff is brought up to date. */
  clearDue: boolean;
  lastClearAt?: string | null;
  /** When the employee was last told its Rules are over the cap. */
  rulesToldAt?: string | null;
  /** Over its token budget: it takes no turn, except on the owner's word, until its use falls under the budget. */
  overBudget?: boolean;
  /** What the last finished turn was told about the floor, so a wake repeats it only when it has changed. */
  floorTold?: { floor: string; roster: string; at: string } | null;
  lastCompactAt: string | null;
}

/** A recurring message to an employee. */
export interface Schedule {
  id: string;
  employee: string;
  everyMinutes: number;
  text: string;
  createdAt: string;
  /** The employee who made it with the schedule_add tool. Absent: the owner made it. */
  createdBy?: string;
  /** "standup": the floor manager's review. It carries a digest of the floor and is skipped when nobody has worked since the last one. */
  kind?: "standup";
}

/** A command from the owner's command line to the running server. */
export interface Control {
  id: string;
  type: "interrupt" | "compact" | "clear" | "cut-for-backup";
  employee: string;
}

export interface Task {
  id: string;
  title: string;
  status: "todo" | "doing" | "blocked" | "done";
  /** An employee id, or null. */
  owner: string | null;
  note: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** A question an employee put to the owner. */
export interface AskRequest {
  id: string;
  from: string;
  question: string;
  choices: string[];
  status: "open" | "answered";
  time: string;
  answer?: string;
  answeredAt?: string;
}

/** An employee's request for a new colleague. Only the owner acts on it. */
export interface HireRequest {
  id: string;
  from: string;
  role: string;
  reason: string;
  name?: string;
  reportsTo: string;
  status: "open" | "approved" | "declined";
  time: string;
  /** The employee created from it, when approved. */
  employee?: string;
  answer?: string;
  answeredAt?: string;
}

export type WakeSource = "owner" | "mail" | "schedule" | "recovery" | "office";

export interface Attachment {
  /** Relative to the employee's own folder. */
  path: string;
  name: string;
  size: number;
  kind: string;
}

/** Types that expect a reply, and types that end a thread and are never answered. */
export const REPLY_TYPES = ["request", "query", "propose"] as const;
export const END_TYPES = ["inform", "note", "done", "agree", "refuse"] as const;
export type MessageType = (typeof REPLY_TYPES)[number] | (typeof END_TYPES)[number];

/** One message between employees, the owner and the office. Kept for good. */
export interface Message {
  id: string;
  /** An employee id, "owner" or "office". */
  from: string;
  /** An employee id or "owner". */
  to: string;
  type: MessageType;
  subject: string;
  body: string;
  /** The piece of work this is about: a task, a branch, a name. */
  work: string;
  /** Id of the first message of the thread. */
  thread: string;
  replyTo: string | null;
  time: string;
  /** How many messages deep the thread is. */
  hops: number;
}

/** One thing waiting to wake an employee. Stored as a file in its inbox. */
export interface QueueItem {
  /** Present when the item is mail. */
  message?: Message;
  id: string;
  source: WakeSource;
  from: string;
  text: string;
  attachments: Attachment[];
  time: string;
  /** Order among items queued in the same millisecond by this process. Older items have none. */
  seq?: number;
  /** Does not start a turn by itself: it is read at the employee's next wake, whatever causes that. */
  quiet?: boolean;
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
  | { type: "compacted"; preTokens: number; postTokens: number | null }
  | { type: "guard"; rule: string; level: number; text: string }
);

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type PermissionLevel = "ask" | "auto" | "all";

export interface OfficeSettings {
  formatVersion: number;
  /** Most turns that may run at once. */
  runSlots: number;
  /** Largest attached file, in bytes. */
  maxUploadBytes: number;
  defaultModel: string;
  /** How every employee works, whatever the job; part of each one's standing text. Unset means the built-in rules. */
  houseRules?: string;
  /**
   * How tool calls are checked. "ask": everyday commands run, the rest is a question to the owner.
   * "auto": Claude Code's own classifier decides each call and asks the owner only when it cannot.
   * "all": nothing is checked or asked (Claude Code's bypass mode).
   */
  permissions: PermissionLevel;
  /** How long a permission question waits for the owner before it is denied. */
  permissionTimeoutMs: number;
  /** Everyday commands every employee may run without asking. */
  allowedCommands: string[];
  /** Most temps one employee may have at once, and most on the whole floor. */
  tempsPerEmployee: number;
  tempsFloor: number;
  /** Guardrails: the same tool call this many times in a row; failed calls in a row; output tokens in a minute. */
  loopLimit: number;
  errorLimit: number;
  outputTokensPerMinute: number;
  /** A running turn with no event for this long is cut. */
  stallMs: number;
  /** Compact when a turn ends with the context at or over this many tokens: for a 200,000 window, and for a 1,000,000 window. */
  compactAt200k: number;
  compactAt1m: number;
  /** At most one compact per employee in this time. */
  compactEveryMs: number;
  /** The floor heartbeat: wake the floor manager when the floor has been quiet this long after work was done, or sits quiet with open tasks. */
  heartbeat: boolean;
  heartbeatQuietMs: number;
  /** The floor manager's stand-up schedule was made once; deleting it is the owner's choice and it is not made again. */
  standupSeeded?: boolean;
  /** handoff.md keeps this many of its newest sections; older ones move to handoff-archive.md. */
  handoffKeep: number;
  /** memory.md is kept under this size; older notes move to memory-archive.md. The Rules section never moves. */
  memoryCapKb: number;
  /** Largest Rules part of memory.md. Rules are never moved: past this the employee is told, once a day, to tidy them. */
  rulesCapKb: number;
  /** Work tokens (input + output + cache writes) the whole office may use in 24 hours. 0: no limit. */
  budgetOfficeTokens: number;
  /** The same for each employee, unless the employee has its own number. 0: no limit. */
  budgetEmployeeTokens: number;
  /** A temp that has done nothing for this long without reporting done is removed. */
  tempIdleMs: number;
  /** Most work tokens one temp may use. 0: no limit. */
  tempMaxTokens: number;
  /** Done tasks leave the task list after this many days (kept in tasks-archive.jsonl). */
  taskDoneKeepDays: number;
  /** Make a backup this often, in hours, and keep this many. 0 hours: only when the owner asks. */
  backupEveryHours: number;
  backupsKeep: number;
  /** A file larger than this (MB) in an employee's folder is left out of a backup, and named. Notes and the office's
   *  own records never are. 0: no limit. */
  backupMaxFileMb: number;
  /** More paths left out of a backup, relative to the data folder, inside employees' folders: "employees/*\/tools/pg". */
  backupSkip: string[];
}

/** A tool call the rules did not allow, put to the owner. */
export interface PermissionRequest {
  id: string;
  from: string;
  tool: string;
  /** The call's input as text, cut if long. */
  input: string;
  /** The rule an "allow always" would add. */
  rule: string;
  status: "open" | "allowed" | "denied" | "expired";
  time: string;
  always?: boolean;
  answer?: string;
  answeredAt?: string;
}
