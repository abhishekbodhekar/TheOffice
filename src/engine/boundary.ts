// File boundaries: where an employee's tools may reach. Checked in code before every tool call, at every
// permission level, so it holds even when the owner switched permission questions off.
//
//   its own folder and working copy     read and write
//   other employees' folders and work   read only (a shell command is asked about only when it could write there)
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
import { repoDir, treeDir, isGit } from "./projects.ts";
import { unreviewedPush } from "./review.ts";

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
/**
 * Text in a shell command that can only mean reaching for a secret. An OpenCode server's password, and the paths of
 * its settings (which hold tool servers' keys) and its database, are in its environment; its guard blanks them in
 * every command's own (opencode-guard.mjs), so naming them can only mean reaching for the server's.
 */
const SECRET_WORDS = [
  ".office-token", ".credentials.json", "CLAUDE_CODE_OAUTH_TOKEN", "OFFICE_PASSWORD", "CODEX_HOME",
  "OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG", "OPENCODE_DB",
];
/** The environment of a running process, as Linux shows it in a file (a thread's too: /proc/<pid>/task/<tid>/environ). */
const PROC_ENVIRON = /\/proc\/\S*\/environ\b/;
/**
 * A file that is a running process's environment, or a folder a search from which would read one. An OpenCode
 * server's holds its password and the key to the office's bridge, Claude Code's and Codex's what they were started
 * with: no tool may read one, by any path (/proc/self is a link to the reader's own).
 */
const procEnviron = (file: string) => /^\/proc\/(.+\/)?environ$/.test(file);
const procSweep = (dir: string) => dir === "/proc" || /^\/proc\/[^/]+(\/task(\/[^/]+)?)?$/.test(dir.replace(/\/+$/, ""));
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
  // codex-home holds the office's ChatGPT login (auth.json) and every Codex employee's conversations;
  // opencode-home holds the office's OpenCode login (data/opencode/auth.json) and its employees' settings.
  const list = [store.claudeHome(), store.codexHome(), store.opencodeHome(), store.p("auth.json"), "/etc/the-office"];
  if (process.env.OFFICE_ENV_FILE) list.push(path.resolve(process.env.OFFICE_ENV_FILE));
  list.push(path.join(os.homedir(), ".the-office"));
  return list;
}

/** Places outside the data folder that hold keys: reading them is a question to the owner. */
function sensitive(file: string): boolean {
  const home = os.homedir();
  if ([".ssh", ".aws", ".gnupg", ".claude", ".codex", ".config/gh", ".config/opencode", ".local/share/opencode", ".netrc", ".npmrc"].some((d) => inside(path.join(home, d), file))) return true;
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
        if (secrets(store).some((s) => inside(top, real(s))) || procSweep(top) || procEnviron(top)) return deny("that search would sweep over the office's login and keys. Search a narrower folder: your working copy or your own folder.");
      }
    }
    if (typeof raw !== "string" || !raw) return { kind: "pass" }; // no path: the working copy
    const file = real(path.resolve(base, raw));
    if (procEnviron(file)) return deny("that file is a running program's environment, which holds the office's keys.");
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
  // A colleague's folder or working copy named in a command: asked about only when the command could write there.
  const others = store.employees().filter((e) => e.id !== emp.id).map((e) => e.id);
  const theirs = others.length ? new RegExp(`/(employees|trees)/(${others.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(/|\\s|$|["';&|)])`) : null;
  if (theirs?.test(cmd) && colleagueWrite(cmd, theirs)) {
    return { kind: "ask", why: "a command that may change another employee's folder or working copy" };
  }
  // Work reaches a main branch only after a review accepted it, or with the owner's word.
  if (emp.project) {
    const why = unreviewedPush(store, emp, cmd, from);
    if (why) return { kind: "ask", why };
  }
  return { kind: "pass" };
}

/** Commands that change every path they are given. */
const CHANGES_ITS_PATHS = new Set([
  "rm", "rmdir", "unlink", "shred", "touch", "mkdir", "chmod", "chown", "chgrp", "truncate", "tee", "mv", "tar", "unzip", "patch", "mkfifo",
  "ed", "ex",
]);
/** Options whose value is a file or folder the command writes to (sort -o, gcc -o, --output=...). */
const OUT_FLAGS = new Set(["-o", "--output", "--output-document", "--output-file", "--output-dir", "--outdir", "--out-dir", "--out", "--directory-prefix", "--append-output", "--log-file"]);
/** The same, for options only these commands use that way. */
const OUT_FLAGS_OF: Record<string, string[]> = {
  curl: ["-D", "--dump-header", "-c", "--cookie-jar", "--trace", "--trace-ascii", "--stderr"],
  wget: ["-O", "-P", "-a"],
};
/** Where a command writes through its options: the values of output options, and dd's of=. */
function outputs(cmdWord: string, words: string[], all: string[]): string[] {
  const out: string[] = [];
  // A reader's -o means something else (grep -o, ls -o); sort is the reader that writes with it.
  const generic = !READ_ONLY.includes(cmdWord) || cmdWord === "sort";
  const extra = OUT_FLAGS_OF[cmdWord] ?? [];
  const isOut = (f: string) => (generic && OUT_FLAGS.has(f)) || extra.includes(f);
  for (let k = 1; k < words.length; k++) {
    const w = words[k]!;
    const eq = w.indexOf("=");
    if (w.startsWith("--") && eq > 0 && isOut(w.slice(0, eq))) out.push(w.slice(eq + 1));
    else if (isOut(w)) out.push(words[k + 1] ?? "");
    else if (/^-[a-zA-Z]\S/.test(w) && !w.startsWith("--") && isOut(w.slice(0, 2))) out.push(w.slice(2)); // -ofile
  }
  if (cmdWord === "dd") for (const w of all) if (w.startsWith("of=")) out.push(w.slice(3)); // of= looks like NAME=value
  return out.filter((t) => t && t !== "-" && !t.startsWith("/dev/"));
}
/** awk editing its files in place (gawk -i inplace). */
const awkInPlace = (words: string[]) =>
  words.some((w, k) => w === "-iinplace" || w === "--include=inplace" || ((w === "-i" || w === "--include") && words[k + 1] === "inplace"));
/** Commands that write only to their last path: reading a colleague's file into your own place is fine. */
const WRITES_TO_LAST = new Set(["cp", "ln", "rsync", "install", "scp"]);
/** git commands that only read. */
const GIT_READS = new Set([
  "log", "diff", "show", "status", "blame", "ls-files", "ls-tree", "rev-parse", "rev-list", "cat-file", "grep", "describe", "shortlog", "merge-base", "name-rev", "for-each-ref", "show-ref",
]);
/** branch, tag, remote and config read when given only listing flags; with a name they change things. */
const gitReads = (g: { sub: string; args: string[] }) =>
  GIT_READS.has(g.sub) ||
  (["branch", "tag", "remote"].includes(g.sub) && g.args.every((a) => /^(--show-current|-a|--all|-r|--remotes|-v+|--verbose|-l|--list|--contains|--merged|--no-merged|--sort=\S+|--format=\S+|--points-at)$/.test(a))) ||
  (g.sub === "config" && g.args.some((a) => /^(--get\S*|-l|--list)$/.test(a)));
/** Words that start a command without being one. */
const PREFIXES = /^(if|then|else|elif|do|while|until|!|time|sudo|nohup|exec|env|xargs|timeout(\s+-\S+)*\s+\d+[smh]?)\s+/;

/**
 * True when a shell line could write into the colleague's folder that `theirs` matches. Reading, running a
 * colleague's program or script, `source`, read-only git, and copying or linking FROM their folder are not writes.
 * A write is: output sent into their folder; a command that changes its paths (rm, mv, touch, sed -i...) naming
 * theirs; cp/ln/rsync whose destination is theirs; git run in their working copy that is not a read; find that
 * deletes or runs something; output options aimed there (sort -o, curl -o, wget -O/-P, dd of=); awk -i inplace;
 * and, after `cd` into their folder, anything but reading. A variable set earlier on the line to their path counts as that path.
 */
export function colleagueWrite(cmd: string, theirs: RegExp): boolean {
  const { shape, bodies } = shapeOf(cmd);
  let there = false; // the line has moved into their folder
  // Variables set earlier on the line to a path in their folder (D=/…/their-id; rm -rf $D/x): used later, they are that path.
  const vars = new Map<string, string>();
  for (const raw of shape.split(/&&|\|\||[;|\n]/)) {
    const part = vars.size ? raw.trim().replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a?: string, b?: string) => vars.get((a ?? b)!) ?? m) : raw.trim();
    for (const m of part.matchAll(/(?:^|\s)([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s"']*)/g)) {
      const value = m[2]!.replace(/^["']|["']$/g, "");
      if (theirs.test(`${value} `)) vars.set(m[1]!, value); else vars.delete(m[1]!);
    }
    // Output sent into their folder changes it, whatever the command. Inside it, so does output to a relative path.
    for (const m of part.replace(/\d?>>?\s*\/dev\/null|\d?>&\d/g, " ").matchAll(/(?<![0-9&])>>?\s*["']?([^\s"']*)/g)) {
      const to = m[1] ?? "";
      if (theirs.test(`${to} `)) return true;
      if (there && !/^[/~$]/.test(to)) return true;
    }
    let rest = part.replace(/^[({]+\s*/, "");
    while (PREFIXES.test(rest)) rest = rest.replace(PREFIXES, "");
    const words = rest.split(/\s+/).filter((w) => w && !/^\w+=/.test(w));
    const cmdWord = words[0] ?? "";
    if (!cmdWord) continue; // only NAME=value: sets a variable
    if (cmdWord === "cd" || cmdWord === "pushd") {
      const to = words[1] ?? "";
      if (theirs.test(part)) there = true;
      else if (/^[/~$]/.test(to) || to === "") there = false;
      continue;
    }
    // Code given inline (python3 -c, node -e, a heredoc): it is read, and asked about only when it writes.
    const code = INTERPRETERS.test(cmdWord) && (/^-[ce]$|^-$/.test(words[1] ?? "") || /<<H\d+/.test(part))
      ? `${part} ${[...part.matchAll(/<<H(\d+)/g)].map((m) => bodies[Number(m[1])] ?? "").join("\n")}` : null;
    const named = theirs.test(code ?? part);
    if (!named && !there) continue;
    if (code !== null) {
      // Inside their folder any write may land there; from outside, only a write on a line that names their path.
      if (there ? WRITE_CODE.test(code) : code.split("\n").some((l) => theirs.test(l) && WRITE_CODE.test(l))) return true;
      continue;
    }
    const reads = (READ_ONLY.includes(cmdWord) && cmdWord !== "find" && !(cmdWord === "awk" && awkInPlace(words))) || ["for", "done", "export", "source", ".", "set", "echo", "printf"].includes(cmdWord) ||
      (cmdWord === "sed" && !words.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place"))) ||
      (cmdWord === "find" && !words.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint\w*)$/.test(w)));
    const git = cmdWord === "git" ? gitParts(words) : null;
    // Written through an option (sort -o, curl -o, wget -O/-P, dd of=): to their path, or to a relative one once inside.
    if (outputs(cmdWord, words, rest.split(/\s+/)).some((t) => theirs.test(`${t} `) || (there && !/^[/~$]/.test(t)))) return true;
    if (there) {
      // Inside their folder every relative path is theirs: only reading is not asked about.
      if (reads) continue;
      // git -C elsewhere is judged below like any command naming their path; otherwise git runs in their copy.
      if (git && !(git.at !== null && !theirs.test(`${git.at} `))) { if (gitReads(git)) continue; return true; }
      if (!git) return true;
      if (!named) continue;
    }
    // Their path is named somewhere in this part.
    if (git) {
      // Run in their working copy (-C, --git-dir, --work-tree): only reads pass. Run in your own: only a command
      // that creates something at the path it is given (clone, worktree, init) can write into theirs.
      if (git.at !== null && theirs.test(`${git.at} `)) { if (!gitReads(git)) return true; continue; }
      if (["clone", "worktree", "init"].includes(git.sub)) return true;
      continue;
    }
    if ((cmdWord === "sed" || cmdWord === "perl") && words.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place"))) return true;
    if ((cmdWord === "awk" || cmdWord === "gawk") && awkInPlace(words)) return true;
    if (cmdWord === "find" && !reads) return true;
    if (CHANGES_ITS_PATHS.has(cmdWord)) return true;
    if (WRITES_TO_LAST.has(cmdWord)) {
      const args = words.slice(1).filter((w) => !w.startsWith("-"));
      const t = words.findIndex((w, k) => k > 0 && (w === "-t" || w.startsWith("--target-directory")));
      const dest = t > 0 ? (words[t]!.includes("=") ? words[t]!.slice(words[t]!.indexOf("=") + 1) : words[t + 1] ?? "") : args.length >= 2 ? args[args.length - 1]! : "";
      if (dest && theirs.test(`${dest} `)) return true;
      continue;
    }
    if (/^(npm|pnpm|yarn)$/.test(cmdWord) && /^(i|install|ci|add|remove|rm|uninstall|update|link)$/.test(words[1] ?? "")) return true;
    // Anything else (cat, a colleague's program or script run from your own folder) only reads their folder.
  }
  return false;
}

const INTERPRETERS = /^(python3?|node|perl|ruby)$/;
/** Inline code that writes, moves or deletes a file. */
const WRITE_CODE = /open\([^)]*,\s*["'][wax+]|\.write_(text|bytes)\(|write(File|FileSync)\(|append(File|FileSync)\(|os\.(remove|rename|replace|unlink|rmdir|makedirs|mkdir)\(|shutil\.|unlink(Sync)?\(|rmSync|renameSync|mkdirSync|\.(unlink|rmdir|mkdir|touch|rename)\(/;

/**
 * The line as the shell splits it: heredoc bodies taken out (kept in `bodies`, the line marked <<H0, <<H1...),
 * and inside quotes the characters that would split or redirect turned into spaces.
 */
function shapeOf(cmd: string): { shape: string; bodies: string[] } {
  const bodies: string[] = [];
  const lines = cmd.replace(/\\\n/g, " ").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const tags: string[] = [];
    line = line.replace(/<<-?\s*(['"]?)(\w+)\1/g, (_m, _q, tag: string) => { tags.push(tag); return `<<H${bodies.length + tags.length - 1}`; });
    kept.push(line);
    for (const tag of tags) {
      const body: string[] = [];
      while (i + 1 < lines.length && lines[i + 1]!.trim() !== tag) body.push(lines[++i]!);
      i++; // the closing tag
      bodies.push(body.join("\n"));
    }
  }
  const shape = kept.join("\n").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q.replace(/[\n;|&<>]/g, " "));
  return { shape, bodies };
}

/** The git subcommand, and the folder it runs in when the line names one (-C, --git-dir, --work-tree). */
function gitParts(words: string[]): { sub: string; args: string[]; at: string | null } {
  let k = 1, at: string | null = null;
  while (k < words.length && words[k]!.startsWith("-")) {
    const w = words[k]!;
    if (w === "-C" || w === "--git-dir" || w === "--work-tree") { at = words[k + 1] ?? ""; k += 2; continue; }
    if (w.startsWith("--git-dir=") || w.startsWith("--work-tree=")) { at = w.slice(w.indexOf("=") + 1); k++; continue; }
    if (w === "-c") { k += 2; continue; }
    k++;
  }
  return { sub: words[k] ?? "", args: words.slice(k + 1), at };
}
