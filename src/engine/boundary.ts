// File boundaries: where an employee's tools may reach. Checked in code before every tool call, at every
// permission level, so it holds even when the owner switched permission questions off.
//
//   its own folder and working copy     read and write
//   other employees' folders and work   read only
//   the office's own files              read only (they change through the office tools)
//   the office's secrets                nothing: the Claude login, the saved token, the owner's password file
//   outside the data folder             read; a write is a question to the owner
//
// This reads the call as text. It is not an operating-system sandbox: a shell command that hides a path
// (a variable, a script it wrote earlier) is not seen.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Store } from "../store/store.ts";
import type { Employee } from "../types.ts";
import { everyday } from "./permissions.ts";
import { repoDir, treeDir, isGit } from "./projects.ts";

export type Verdict =
  | { kind: "pass" }                    // nothing to say: the usual rules decide
  | { kind: "ask"; why: string }        // the owner must decide, whatever the everyday rules say
  | { kind: "deny"; message: string };

const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Commands that only read. A shell line made of these may name a colleague's folder. */
const READ_ONLY = [
  "ls", "cat", "head", "tail", "grep", "rg", "find", "wc", "pwd", "echo", "diff", "sort", "uniq", "which", "date", "cd",
  "tr", "cut", "test", "true", "false", "basename", "dirname", "realpath", "stat", "du", "jq", "od", "xxd", "hexdump",
  "file", "nl", "tree", "cmp", "column", "seq", "sha256sum", "shasum", "md5sum", "printf", "awk",
];
/** Text in a shell command that can only mean reaching for a secret. */
const SECRET_WORDS = [".office-token", ".credentials.json", "CLAUDE_CODE_OAUTH_TOKEN", "OFFICE_PASSWORD"];
/** The environment of a running process, as Linux shows it in a file. */
const PROC_ENVIRON = /\/proc\/[^\s/]+\/environ\b/;
/** macOS disks do not tell upper from lower case, so paths are compared without it there. */
const fold = (p: string) => (process.platform === "darwin" ? p.toLowerCase() : p);

/** The path with links followed, as far as it exists: Claude Code names files by their real path. */
function real(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch { /* not there yet */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.unshift(path.basename(cur));
    cur = up;
  }
}

const inside = (dir: string, file: string) => { const d = fold(real(dir)); const f = fold(file); return f === d || f.startsWith(d + path.sep); };

function deny(what: string): Verdict {
  return { kind: "deny", message: `The office does not allow this: ${what} Do not try another way around it. If the job needs it, tell your manager.` };
}

/** Where this employee may write: its own folder and its working copy. */
export function ownDirs(store: Store, emp: Employee): string[] {
  const own = [store.employeeDir(emp.id)];
  if (emp.project) {
    const repo = repoDir(store, emp.project);
    own.push(isGit(repo) ? treeDir(store, emp.project, emp.id) : repo);
  }
  return own;
}

/** Folders and files no employee may read or write. */
function secrets(store: Store): string[] {
  const list = [store.claudeHome(), store.p("auth.json"), "/etc/the-office"];
  if (process.env.OFFICE_ENV_FILE) list.push(path.resolve(process.env.OFFICE_ENV_FILE));
  list.push(path.join(os.homedir(), ".the-office"));
  return list;
}

/** Places outside the data folder that hold keys: reading them is a question to the owner. */
function sensitive(file: string): boolean {
  const home = os.homedir();
  if ([".ssh", ".aws", ".gnupg", ".claude", ".config/gh", ".netrc", ".npmrc"].some((d) => inside(path.join(home, d), file))) return true;
  return /(^|\/)(\.env(\.[\w.-]+)?|id_(rsa|ed25519|ecdsa)|[\w.-]+\.(pem|key))$/.test(file);
}

function fileVerdict(store: Store, emp: Employee, file: string, write: boolean): Verdict {
  // Claude Code keeps a session's own long tool results and transcript in its folder there, and tells the session to read them.
  if (!write && inside(path.join(store.claudeHome(), "projects", emp.id), file)) return { kind: "pass" };
  // Skills live in Claude Code's folder, and a skill may tell the session to read a file that came with it.
  if (!write && inside(path.join(store.claudeHome(), "skills"), file)) return { kind: "pass" };
  if (secrets(store).some((s) => inside(s, file))) return deny("that path holds the office's login or keys.");
  if (ownDirs(store, emp).some((d) => inside(d, file))) return { kind: "pass" };
  if (inside(store.root, file)) {
    if (!write) return { kind: "pass" };
    return deny(inside(store.p("employees"), file) || /\/trees\//.test(file)
      ? "that is another employee's folder or working copy, which you may read but not change. Send them a message instead."
      : "the office's own files change only through the office tools (send_message, task_update and the others).");
  }
  if (write) return { kind: "ask", why: "a write outside the office's data folder" };
  return sensitive(file) ? { kind: "ask", why: "a file that usually holds keys" } : { kind: "pass" };
}

/** What the office says about one tool call, before the permission rules are looked at. */
export function boundary(store: Store, emp: Employee, tool: string, input: Record<string, unknown>, cwd?: string): Verdict {
  if (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)) {
    const raw = input.file_path ?? input.notebook_path ?? input.path;
    const base = cwd ?? ownDirs(store, emp).at(-1)!;
    // A search may be given a folder, or a pattern that starts at one: it must not sweep over the office's keys.
    if (tool === "Grep" || tool === "Glob") {
      const pattern = tool === "Glob" && typeof input.pattern === "string" && path.isAbsolute(input.pattern) ? input.pattern.split(/[*?[{]/)[0]! : null;
      for (const start of [typeof raw === "string" && raw ? raw : null, pattern]) {
        if (!start) continue;
        const top = real(path.resolve(base, start));
        if (secrets(store).some((s) => inside(top, real(s)))) return deny("that search would sweep over the office's login and keys. Search a narrower folder: your working copy or your own folder.");
      }
    }
    if (typeof raw !== "string" || !raw) return { kind: "pass" }; // no path: the working copy
    const file = real(path.resolve(base, raw));
    return fileVerdict(store, emp, file, WRITE_TOOLS.has(tool));
  }
  if (tool !== "Bash" || typeof input.command !== "string") return { kind: "pass" };
  const cmd = input.command;
  if (SECRET_WORDS.some((w) => cmd.includes(w)) || PROC_ENVIRON.test(cmd) || secrets(store).some((s) => fold(cmd).includes(fold(s)) || fold(cmd).includes(fold(real(s))))) {
    return deny("that command reaches for the office's login or keys.");
  }
  // A path written relative to the working copy (../../auth.json) is judged by where it lands.
  const from = cwd ?? ownDirs(store, emp).at(-1)!;
  for (const word of cmd.split(/[\s'"=;|&<>()`]+/)) {
    if (!word.includes("..") || word.length > 1000) continue;
    const lands = real(path.resolve(from, word));
    if (secrets(store).some((s) => inside(s, lands))) return deny("that command reaches for the office's login or keys.");
  }
  // `env` or `printenv` with nothing to run prints every variable of the session.
  if (/(^|[;&|\n(]\s*)(env|printenv)\s*($|[;&|\n)>])/.test(cmd)) return { kind: "ask", why: "printing every environment variable" };
  // A colleague's folder or working copy, named in a command that does more than read. Each part of the line is
  // judged alone: reading a colleague's file beside other work is fine; a part that could change it is asked about.
  const others = store.employees().filter((e) => e.id !== emp.id).map((e) => e.id);
  const theirs = others.length ? new RegExp(`/(employees|trees)/(${others.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(/|\\s|$|["'])`) : null;
  if (theirs?.test(cmd)) {
    const ask: Verdict = { kind: "ask", why: "a command that may change another employee's folder or working copy" };
    for (const part of cmd.split(/&&|\|\||[;|\n]/)) {
      if (!theirs.test(part)) continue;
      const words = part.trim().split(/\s+/).filter((w) => !/^\w+=/.test(w));
      const first = words[0] ?? "";
      // Output sent into their folder changes it, whatever the command.
      if (new RegExp(`>>?\\s*["']?[^\\s"']*${theirs.source}`).test(part)) return ask;
      // Moving into their folder makes every later path theirs: then the whole line must only read.
      if (first === "cd") { if (!everyday(cmd, READ_ONLY) || /(?<![0-9&])>(?!&)/.test(cmd.replace(/[0-9]?>\s*\/dev\/null/g, ""))) return ask; continue; }
      const reads = READ_ONLY.includes(first) || (first === "sed" && !words.some((w) => /^-[a-zA-Z]*i/.test(w) || w === "--in-place")) || (first === "git" && /^(log|diff|show|status|blame|ls-files|rev-parse)$/.test(words[1] === "-C" ? (words[3] ?? "") : (words[1] ?? "")));
      if (!reads) return ask;
    }
  }
  return { kind: "pass" };
}
