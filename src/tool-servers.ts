// Outside tool servers (MCP, the Model Context Protocol: the way Claude Code plugs in tools made by others).
// Only the owner adds one. A server is on for every employee or off for every employee, and each employee
// can be set the other way. A key a server needs is named as ${SECRET_NAME} in its environment or headers and
// filled in from the secrets store when a session starts, so it is never typed into the server's settings.
//
// What an outside server does is not seen by the office's file boundaries: a server that reads or writes
// files reaches wherever its own program reaches. That is why an employee cannot add one.
import { nowIso, readJson, writeJson } from "./store/files.ts";
import type { Store } from "./store/store.ts";
import type { Employee } from "./types.ts";
import { secretValues } from "./secrets.ts";

export interface ToolServer {
  name: string;
  /** A program the session starts and talks to, or an address it calls. */
  kind: "command" | "url";
  /** For a command: the program and its arguments. */
  command: string[];
  /** For a url: the address. */
  url: string;
  /** Environment of a command, or headers of a url. A value may hold ${SECRET_NAME}. */
  vars: Record<string, string>;
  note: string;
  /** On for every employee that has not been set otherwise. */
  on: boolean;
  savedAt: string;
}

export interface ToolServerState extends ToolServer {
  /** Secrets it names that have no value on this machine. It is not started while any is missing. */
  missing: string[];
}

export const MAX_SERVERS = 20;

/** Servers worth having, offered in Settings. None is added until the owner adds it. */
export const PRESETS: { name: string; note: string; kind: "command"; command: string }[] = [
  { name: "context7", note: "Current documentation of libraries and frameworks", kind: "command", command: "npx -y @upstash/context7-mcp" },
  { name: "playwright", note: "A headless browser: open a page, click, read it, take a screenshot", kind: "command", command: "npx -y @playwright/mcp@latest --headless --isolated" },
];

const file = (store: Store) => store.p("tool-servers.json");

export function toolServers(store: Store): ToolServer[] {
  const list = readJson<ToolServer[]>(file(store), []);
  return Array.isArray(list) ? list.filter((s) => s && typeof s.name === "string") : [];
}

const named = (text: string): string[] => [...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]!);

function missing(s: ToolServer, values: Record<string, string>): string[] {
  return [...new Set(Object.values(s.vars).flatMap(named))].filter((n) => !values[n]);
}

export function listToolServers(store: Store): ToolServerState[] {
  const values = secretValues(store);
  return toolServers(store).map((s) => ({ ...s, missing: missing(s, values) })).sort((a, b) => a.name.localeCompare(b.name));
}

/** A command line as its words. Quotes group; nothing else of a shell is read, and no shell runs it. */
export function words(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3]!);
  return out;
}

export interface ToolServerInput { kind?: unknown; command?: unknown; url?: unknown; vars?: unknown; note?: unknown; on?: unknown }

/** Add a server or change one. Throws with a reason the owner can read. */
export function saveToolServer(store: Store, name: string, input: ToolServerInput): ToolServer {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(name)) throw new Error("a name is 2 to 31 small letters, digits and hyphens, starting with a letter (like context7)");
  if (name === "office") throw new Error("office is the name of the office's own tools");
  const list = toolServers(store);
  const old = list.find((s) => s.name === name);
  if (!old && list.length >= MAX_SERVERS) throw new Error(`the office keeps at most ${MAX_SERVERS} tool servers`);
  const kind = input.kind === "url" ? "url" : "command";
  const command = kind === "command" ? (Array.isArray(input.command) ? input.command.map(String) : words(String(input.command ?? ""))) : [];
  const url = kind === "url" ? String(input.url ?? "").trim() : "";
  if (kind === "command" && !command.length) throw new Error("the command is empty");
  if (kind === "command" && command.join(" ").length > 2000) throw new Error("the command is too long");
  if (kind === "url" && !/^https?:\/\/[^\s]+$/.test(url)) throw new Error("the address starts with http:// or https://");
  const vars: Record<string, string> = {};
  const given = input.vars && typeof input.vars === "object" && !Array.isArray(input.vars) ? input.vars as Record<string, unknown> : {};
  for (const [k, v] of Object.entries(given)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(k)) throw new Error(`${k} is not a name of a variable or header`);
    if (typeof v !== "string" || v.length > 2000 || /[\r\n\0]/.test(v)) throw new Error(`the value of ${k} is one line of text`);
    vars[k] = v;
  }
  if (Object.keys(vars).length > 30) throw new Error("at most 30 variables or headers");
  const next: ToolServer = {
    name, kind, command, url, vars,
    note: String(input.note ?? old?.note ?? "").trim().slice(0, 200),
    on: input.on === undefined ? old?.on ?? true : Boolean(input.on),
    savedAt: nowIso(),
  };
  writeJson(file(store), [...list.filter((s) => s.name !== name), next]);
  return next;
}

export function dropToolServer(store: Store, name: string): boolean {
  const list = toolServers(store);
  if (!list.some((s) => s.name === name)) return false;
  writeJson(file(store), list.filter((s) => s.name !== name));
  // Nobody keeps a setting for a server that is gone.
  for (const e of store.employees()) {
    if (e.toolServers && name in e.toolServers) {
      const { [name]: _gone, ...rest } = e.toolServers;
      store.updateEmployee(e.id, { toolServers: Object.keys(rest).length ? rest : undefined });
    }
  }
  return true;
}

/** Is this server on for this employee? Its own setting if it has one; a temp follows whoever started it; else the server's. */
export function serverOnFor(store: Store, emp: Employee, s: ToolServer): boolean {
  const own = emp.toolServers?.[s.name];
  if (own !== undefined) return own;
  const starter = emp.startedBy ? store.employee(emp.startedBy)?.toolServers?.[s.name] : undefined;
  return starter ?? s.on;
}

/**
 * The servers a session of this employee starts with, in the form Claude Code takes, with secrets filled in.
 * A server that names a secret with no value is left out. The result holds key values: it goes to the
 * session and nowhere else.
 */
export function serversFor(store: Store, emp: Employee): Record<string, Record<string, unknown>> {
  const list = toolServers(store).filter((s) => serverOnFor(store, emp, s));
  if (!list.length) return {};
  const values = secretValues(store);
  const out: Record<string, Record<string, unknown>> = {};
  for (const s of list) {
    if (missing(s, values).length) continue;
    const vars = Object.fromEntries(Object.entries(s.vars).map(([k, v]) => [k, v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_m, n: string) => values[n] ?? "")]));
    out[s.name] = s.kind === "url"
      ? { type: "http", url: s.url, ...(Object.keys(vars).length ? { headers: vars } : {}) }
      : { type: "stdio", command: s.command[0], args: s.command.slice(1), ...(Object.keys(vars).length ? { env: vars } : {}) };
  }
  return out;
}
