// The office's own OpenCode folder (`opencode-home` in the data folder), and what an employee's OpenCode server is
// started with. OpenCode keeps everything under the XDG folders, so pointing those here keeps the owner's own
// OpenCode (~/.config/opencode, ~/.local/share/opencode) untouched:
//   config/   XDG_CONFIG_HOME: OpenCode's global config folder, with the office's guard
//             (opencode/plugins/office-guard.js, written on every start) and the @opencode-ai/plugin package
//             OpenCode wants beside it, installed once by the office
//   data/     XDG_DATA_HOME: the login (data/opencode/auth.json), shared by every OpenCode employee, and
//             OpenCode's own log and snapshots
//   cache/, state/  XDG_CACHE_HOME, XDG_STATE_HOME
//   db/<id>.db              OPENCODE_DB: one database per employee, its conversations
//   employees/<id>/opencode.json  OPENCODE_CONFIG: the employee's settings, written by the office on every start;
//                                 they hold the outside tool servers' keys
//   employees/<id>/standing.md    the employee's standing text, listed in the settings' `instructions`
//   run/<id>.pid            the server's process id and start time, to end it after a crash of the office
//   logs/<id>.log           the server's own output (OpenCode's one log file is shared by every server)
// No employee may read any of it (boundary.ts), and none of it goes in a backup (backup.ts).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PASS_ENV } from "./claude.ts";
import { STARTER_DIR } from "../skills.ts";

/** The office's guard as it ships, beside this file (src/runtime/opencode-guard.mjs). */
export const GUARD_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "opencode-guard.mjs");
/** The office's tool server, the same stdio bridge Claude's terminals and Codex use. */
export const BRIDGE_CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "bridge-client.mjs");
/** OpenCode's own built-in skill. It teaches editing OpenCode's settings, which here are the office's: off for every employee. */
export const BUILTIN_SKILL = "customize-opencode";

/** The OpenCode version the office was built and tried with (docs/opencode-trial.md). Others are refused. */
export const OPENCODE_TESTED = "1.19.6";
/** The package OpenCode installs into every config folder that lacks it, from npm, on its own. */
export const PLUGIN_PACKAGE = "@opencode-ai/plugin";

export const opencodeHomeOf = (configDir: string) => path.join(path.dirname(configDir), "opencode-home");

/** Where the `opencode` program is: OFFICE_OPENCODE, else the PATH, else the usual user and system folders. */
export function opencodeBin(): string | null {
  const own = process.env.OFFICE_OPENCODE;
  if (own) return fs.existsSync(own) ? own : null;
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, "opencode");
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* not here */ }
  }
  return null;
}

export interface OpenCodePaths {
  home: string; config: string; data: string; cache: string; state: string; db: string; run: string; logs: string;
  /** OpenCode's global config folder, where its plugins and the plugin package live. */
  pluginDir: string;
  /** The office's guard, in the global plugin folder OpenCode loads even with project config off. */
  guardFile: string;
  employeeDir: string; configFile: string; standingFile: string; dbFile: string; pidFile: string; logFile: string;
}

export function opencodePaths(home: string, employeeId: string): OpenCodePaths {
  const config = path.join(home, "config");
  const employeeDir = path.join(home, "employees", employeeId);
  return {
    home, config, data: path.join(home, "data"), cache: path.join(home, "cache"), state: path.join(home, "state"),
    db: path.join(home, "db"), run: path.join(home, "run"), logs: path.join(home, "logs"),
    pluginDir: path.join(config, "opencode"),
    guardFile: path.join(config, "opencode", "plugins", "office-guard.js"),
    employeeDir, configFile: path.join(employeeDir, "opencode.json"), standingFile: path.join(employeeDir, "standing.md"),
    dbFile: path.join(home, "db", `${employeeId}.db`), pidFile: path.join(home, "run", `${employeeId}.pid`), logFile: path.join(home, "logs", `${employeeId}.log`),
  };
}

/** Make the folders, open to this user only. The home itself is closed even when the owner's login made it first. */
export function makeHome(p: OpenCodePaths): void {
  for (const d of [p.home, p.config, p.pluginDir, p.data, p.cache, p.state, p.db, p.run, p.logs, p.employeeDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const d of [p.home, p.employeeDir, p.run]) fs.chmodSync(d, 0o700);
}

/** An OpenCode model is named "<provider>/<model>". Anything else (empty, or a Claude model) leaves OpenCode's. */
export const opencodeModel = (model: string): string | null => (/^[\w.-]+\/\S+$/.test(model) ? model : null);

// A tool server OpenCode starts gets the server's whole environment with its entry's `environment` laid over it
// (1.19.6). So each entry blanks what no tool server needs: OpenCode's folders, its settings file (which holds
// keys), its database and its password. The way back to the office (bridge address and key) stays only in the
// office's own tool server, which needs it; the address, employee and key come from the server's environment and
// are never written into the file.
const XDG_BLANK = { XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_CACHE_HOME: "", XDG_STATE_HOME: "" };
const SERVER_BLANK = { OPENCODE_SERVER_PASSWORD: "", OPENCODE_CONFIG: "", OPENCODE_DB: "" };
const BRIDGE_BLANK = { OFFICE_BRIDGE_URL: "", OFFICE_BRIDGE_KEY: "" };
const strings = (o: unknown): Record<string, string> =>
  o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)])) : {};

/** The office's tools, as a local tool server OpenCode starts: the bridge client, run by the office's own node. */
export function officeServer(node = process.execPath, client = BRIDGE_CLIENT): Record<string, unknown> {
  return { type: "local", command: [node, client, "mcp"], environment: { ...XDG_BLANK, ...SERVER_BLANK }, enabled: true };
}

/**
 * Outside tool servers, from Claude Code's form (stdio {command, args, env}; http {url, headers}) into OpenCode's
 * (local, remote). A remote one gets no OAuth: the office has no browser to finish it, and its keys come as headers.
 * The name "office" is the office's own.
 */
export function opencodeServers(servers: Record<string, Record<string, unknown>>): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, s] of Object.entries(servers)) {
    if (name === "office") continue;
    if (typeof s.command === "string") {
      const args = Array.isArray(s.args) ? s.args.map(String) : [];
      out[name] = { type: "local", command: [s.command, ...args], environment: { ...XDG_BLANK, ...strings(s.env), ...SERVER_BLANK, ...BRIDGE_BLANK }, enabled: true };
    } else if (typeof s.url === "string") {
      const headers = strings(s.headers);
      out[name] = { type: "remote", url: s.url, ...(Object.keys(headers).length ? { headers } : {}), oauth: false, enabled: true };
    }
  }
  return out;
}

const hasSkill = (dir: string, name: string) => fs.existsSync(path.join(dir, name, "SKILL.md"));
const folders = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; } };

/**
 * The office's skills for an OpenCode employee, as one folder per skill: the starters beside the code that no
 * skill of the owner's replaces, then the owner's own (in the data folder). Each name is listed once, because
 * OpenCode loads skills all at once and keeps whichever of two of a name it read last. The ones switched off for
 * this employee are not listed (and are refused by name besides: opencodePermission).
 */
export function opencodeSkills(skillsOff: string[], ownDir: string, starterDir = STARTER_DIR): string[] {
  const off = new Set(skillsOff);
  const own = folders(ownDir).filter((n) => hasSkill(ownDir, n));
  const starters = folders(starterDir).filter((n) => hasSkill(starterDir, n) && !own.includes(n));
  return [...starters.map((n) => path.join(starterDir, n)), ...own.map((n) => path.join(ownDir, n))].filter((d) => !off.has(path.basename(d)));
}

/**
 * What OpenCode adds to the system prompt: the standing text, and the project's AGENTS.md, or its CLAUDE.md when
 * it has no AGENTS.md (a project written for Claude employees). With project settings off OpenCode reads neither
 * itself. Codex reads the same two the same way.
 */
export function opencodeInstructions(standingFile: string, cwd: string): string[] {
  const doc = ["AGENTS.md", "CLAUDE.md"].map((n) => path.join(cwd, n)).find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  return [standingFile, ...(doc ? [doc] : [])];
}

/** What goes into an employee's settings file beside the model. */
export interface EmployeeSettings {
  model: string;
  cwd: string;
  /** The owner's outside tool servers for this employee, in Claude Code's form, key values included. */
  servers: Record<string, Record<string, unknown>>;
  skillsOff: string[];
  /** The owner's own skills (`skills/` in the data folder). */
  ownSkills: string;
  starterSkills?: string;
}

/** How long a tool server's call may take: a call of the office's may wait for the owner (Codex's is an hour too). */
export const MCP_TIMEOUT_MS = 3_600_000;

/**
 * The employee's OpenCode settings. Everything that would go to the network or install something on its own is
 * off (docs/opencode-trial.md, "Unattended network and install work"). The level is not here: it comes as
 * OPENCODE_PERMISSION, which wins over the file.
 */
export function officeConfig(p: OpenCodePaths, s: EmployeeSettings): Record<string, unknown> {
  const m = opencodeModel(s.model);
  return {
    $schema: "https://opencode.ai/config.json",
    ...(m ? { model: m } : {}),
    autoupdate: false,
    share: "disabled",
    lsp: false,
    formatter: false,
    instructions: opencodeInstructions(p.standingFile, s.cwd),
    skills: { paths: opencodeSkills(s.skillsOff, s.ownSkills, s.starterSkills) },
    mcp: { ...opencodeServers(s.servers), office: officeServer() },
    experimental: { mcp_timeout: MCP_TIMEOUT_MS },
  };
}

/** Write a file in full (a hand change is replaced), readable by this user only. */
function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Write the employee's standing text, in full. OpenCode reads it again for every turn, so a kept server (a terminal)
 * takes a new text without a restart.
 */
export function writeStanding(p: OpenCodePaths, standing: string): void {
  writePrivate(p.standingFile, standing.endsWith("\n") || !standing ? standing : `${standing}\n`);
}

/** Write the employee's standing text and settings file, in full, on every start. */
export function writeConfig(p: OpenCodePaths, s: EmployeeSettings, standing: string): void {
  writeStanding(p, standing);
  writePrivate(p.configFile, `${JSON.stringify(officeConfig(p, s), null, 2)}\n`);
}

/**
 * A settings file with nothing of an employee's in it (no tool servers, instructions or skills), and the same
 * network and install switches off: for the short-lived server that only tells the Settings page which providers
 * the office's login has and their models.
 */
export function writeBareConfig(p: OpenCodePaths): void {
  const bare = { $schema: "https://opencode.ai/config.json", autoupdate: false, share: "disabled", lsp: false, formatter: false };
  writePrivate(p.configFile, `${JSON.stringify(bare, null, 2)}\n`);
}

/**
 * Write the office's guard into OpenCode's global plugin folder, in full (a hand change is replaced). The folder is
 * shared by every OpenCode employee, so two starts at once each write their own temporary file and rename it.
 */
export function writeGuard(p: OpenCodePaths, source = GUARD_SOURCE): void {
  const dir = path.dirname(p.guardFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = `${p.guardFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, fs.readFileSync(source), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p.guardFile);
}

/** A name as OpenCode writes it into an MCP tool's name: anything but letters, digits, _ and - made _. */
export const mcpSafe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");

/**
 * An employee's permission level as OpenCode's own rules, given as OPENCODE_PERMISSION: OpenCode merges it over every
 * other setting, and the last rule that matches a call wins. The office's guard has judged each call before these
 * are looked at; what they leave to "ask" comes to the office as permission.asked, and the office answers it.
 *   all   everything runs.
 *   auto  everything runs, except leaving the working copy (the employee's own folder is not leaving) and the same
 *         call over and over (doom_loop): those are asked. OpenCode has no checker like Claude Code's "auto".
 *   ask   what a Claude employee runs without a question at "ask" runs (reading, searching and editing files,
 *         skills, the todo list, the office's tools and the tool servers'); everything else is asked: commands,
 *         the web, subagents.
 * The question tool is off at every level: a background turn would wait on it for good. Employees ask through the
 * office's ask_owner. At every level the skills switched off for the employee are refused by name, and so is
 * OpenCode's own built-in skill; a refused skill is not offered to the model at all.
 */
export function opencodePermission(level: "ask" | "auto" | "all", ownFolders: string[], servers: string[], skillsOff: string[] = []): Record<string, unknown> {
  const skill = { "*": "allow", ...Object.fromEntries([...skillsOff, BUILTIN_SKILL].map((n) => [n, "deny"])) };
  if (level === "all") return { "*": "allow", skill, question: "deny" };
  if (level === "auto") {
    return {
      "*": "allow",
      external_directory: { "*": "ask", ...Object.fromEntries(ownFolders.map((d) => [`${d}/*`, "allow"])) },
      doom_loop: "ask",
      skill,
      question: "deny",
    };
  }
  const allow = ["read", "glob", "grep", "list", "edit", "todowrite", "todoread", "external_directory", "office_*", ...servers.map((s) => `${mcpSafe(s)}_*`)];
  return { "*": "ask", ...Object.fromEntries(allow.map((p) => [p, "allow"])), skill, question: "deny" };
}

/** How `opencode serve` is started: on this machine only, on a free port, its log on its own output. */
export const SERVE_ARGS = ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "WARN"];

/**
 * The environment an employee's server runs with: the employee's usual one (machine settings, the office's
 * commands, who it is), OpenCode's folders in opencode-home, the network and project switches, and the server's
 * password. Nothing else of the office's server (no token, no office password) is passed on.
 * The owner's own ~/.claude (its CLAUDE.md and skills), ~/.agents/skills and a project's .claude or .agents skills
 * are not read: an employee has the office's skills only, as a Claude employee does.
 */
export function serverEnv(base: Record<string, string>, p: OpenCodePaths, password: string): Record<string, string> {
  return {
    ...base,
    XDG_CONFIG_HOME: p.config, XDG_DATA_HOME: p.data, XDG_CACHE_HOME: p.cache, XDG_STATE_HOME: p.state,
    OPENCODE_DB: p.dbFile, OPENCODE_CONFIG: p.configFile,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_SERVER_PASSWORD: password,
  };
}

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

/** The plugin package is in OpenCode's config folder at the tested version, so OpenCode does not fetch it itself. */
export function pluginInstalled(pluginDir: string): boolean {
  const pkg = readJson(path.join(pluginDir, "package.json"));
  const got = readJson(path.join(pluginDir, "node_modules", ...PLUGIN_PACKAGE.split("/"), "package.json"));
  return pkg?.dependencies?.[PLUGIN_PACKAGE] === OPENCODE_TESTED && got?.version === OPENCODE_TESTED;
}

/**
 * Install the plugin package the way OpenCode does (npm, an exact version, into its config folder). OpenCode 1.19.6
 * runs this install itself, from npm, on every start that finds it missing, with no switch to turn it off; done
 * once by the office it never runs again (seen on the real 1.19.6: no connection, no file changed).
 */
export function npmInstallPlugin(dir: string, ms = 180_000): Promise<void> {
  const env: Record<string, string> = {};
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k]!;
  env.PATH = [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter); // npm sits beside node
  return new Promise((resolve, reject) => {
    const child = spawn("npm", ["install", "--save-exact", "--no-audit", "--no-fund", "--loglevel=error", `${PLUGIN_PACKAGE}@${OPENCODE_TESTED}`], { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    child.stderr!.on("data", (d) => { tail = (tail + String(d)).slice(-600); });
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`npm ${signal ? `was stopped (${signal})` : `ended with ${code}`}${tail.trim() ? `: ${tail.trim()}` : ""}`));
    });
  });
}
