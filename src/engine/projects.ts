// Projects and working copies. Each employee on a git project works in its own worktree on its own branch.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Store } from "../store/store.ts";
import type { Employee } from "../types.ts";

const NAME = /^[a-z0-9][a-z0-9._-]{0,60}$/;

/** What the office's own git calls may see of the server's environment: never its token or passwords. */
const GIT_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO"];

function git(cwd: string, args: string[], timeoutMs = 120_000, input?: string): string {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  for (const k of GIT_ENV) if (process.env[k]) env[k] = process.env[k]!;
  // An employee can write the repository's git settings. The office's own calls run no hook and no helper from them.
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env, timeout: timeoutMs, input, maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

export function tryGit(cwd: string, args: string[]): string | null {
  try { return git(cwd, args); } catch { return null; }
}

/**
 * The commits `revs` select (merges left out), each with its patch id: the same change keeps its patch id when a
 * rebase gives the commit a new id. A commit with no change has no patch id. Null when git cannot answer.
 */
export function commitsWithPatchIds(cwd: string, revs: string[]): { commit: string; patchId: string | null }[] | null {
  const list = tryGit(cwd, ["rev-list", "--no-merges", ...revs, "--"]);
  if (list === null) return null;
  const commits = list.split("\n").filter(Boolean);
  if (!commits.length) return [];
  try {
    const log = git(cwd, ["log", "-p", "--no-walk=unsorted", "--no-color", "--no-ext-diff", "--format=commit %H", ...commits, "--"], 60_000);
    const ids = new Map<string, string>();
    for (const line of git(cwd, ["patch-id", "--stable"], 60_000, log + "\n").split("\n")) {
      const [pid, c] = line.split(" ");
      if (pid && c) ids.set(c, pid);
    }
    return commits.map((commit) => ({ commit, patchId: ids.get(commit) ?? null }));
  } catch { return null; }
}

/** Commit as the office itself, without touching anyone's git settings. */
const AS_OFFICE = ["-c", "user.name=The Office", "-c", "user.email=office@localhost"];

export const repoDir = (store: Store, project: string) => store.p("projects", project, "repo");
export const treeDir = (store: Store, project: string, employeeId: string) => store.p("projects", project, "trees", employeeId);
export const branchOf = (employeeId: string) => `office/${employeeId}`;
export const isGit = (dir: string) => fs.existsSync(path.join(dir, ".git"));

export function projects(store: Store): string[] {
  try {
    return fs.readdirSync(store.p("projects"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/** Make a project: clone a remote, start an empty git repository, or a plain folder. */
export function addProject(store: Store, name: string, opts: { git?: string; plain?: boolean } = {}): string {
  if (!NAME.test(name)) throw new Error("a project name is lower-case letters, digits, dot, dash or underscore");
  const repo = repoDir(store, name);
  if (fs.existsSync(repo)) throw new Error(`project ${name} already exists`);
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  if (opts.git) {
    if (/^-/.test(opts.git)) throw new Error("that is not a git address");
    try { git(path.dirname(repo), ["clone", "--", opts.git, "repo"], 10 * 60_000); }
    catch (e) {
      // Nothing of a failed clone stays behind: an empty folder would be listed as a project.
      fs.rmSync(repo, { recursive: true, force: true });
      try { fs.rmdirSync(path.dirname(repo)); } catch { /* not empty: something else is in it */ }
      throw new Error(`the clone failed: ${String((e as { stderr?: string }).stderr ?? (e as Error).message).trim().slice(-300)}`); }
  } else {
    fs.mkdirSync(repo);
    if (!opts.plain) git(repo, ["init", "-q", "-b", "main"]);
  }
  if (isGit(repo) && tryGit(repo, ["rev-parse", "--verify", "-q", "HEAD"]) === null) {
    git(repo, [...AS_OFFICE, "commit", "-q", "--allow-empty", "-m", "Start of the project"]); // a worktree needs one commit
  }
  store.log("project-added", { project: name, git: isGit(repo), by: "owner" });
  return repo;
}

/**
 * Where a project's code can be fetched from again: the address of its `origin`, or null when it has none.
 * A name and password written into an https address are taken out: this goes into backups.
 */
export function remoteOf(store: Store, project: string): string | null {
  const repo = repoDir(store, project);
  if (!isGit(repo)) return null;
  const url = tryGit(repo, ["remote", "get-url", "origin"]);
  return url ? url.replace(/^(https?:\/\/)[^/@]+@/i, "$1") : null;
}

export interface Workspace {
  /** The folder the session works in. */
  cwd: string;
  /** Its git branch, or null when it is not a git working copy. */
  branch: string | null;
  /** The project, or null when the employee works in its own folder. */
  project: string | null;
}

/** The folder an employee works in, made on first use. */
export function ensureWorkspace(store: Store, emp: Employee): Workspace {
  if (!emp.project) return { cwd: store.employeeDir(emp.id), branch: null, project: null };
  const repo = repoDir(store, emp.project);
  if (!fs.existsSync(repo)) throw new Error(`${emp.name}'s project "${emp.project}" does not exist`);
  if (!isGit(repo)) return { cwd: repo, branch: null, project: emp.project };
  const tree = treeDir(store, emp.project, emp.id);
  const branch = branchOf(emp.id);
  if (!fs.existsSync(path.join(tree, ".git"))) {
    fs.mkdirSync(path.dirname(tree), { recursive: true });
    tryGit(repo, ["worktree", "prune"]);
    const has = tryGit(repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]) !== null;
    const rel = path.relative(repo, tree);
    // After a restore the clone is new: a branch the employee pushed before is taken up again from the remote.
    const pushed = !has && tryGit(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]) !== null;
    const args = has ? ["worktree", "add", rel, branch] : ["worktree", "add", "-b", branch, rel, ...(pushed ? [`origin/${branch}`] : [])];
    // Relative links survive a move of the data folder (git 2.48 or later). Older git: repaired after a restore.
    if (tryGit(repo, [args[0]!, args[1]!, "--relative-paths", ...args.slice(2)]) === null) git(repo, args);
    store.log("worktree-added", { project: emp.project, employee: emp.id, branch });
  }
  return { cwd: tree, branch, project: emp.project };
}

/** After a move or a restore: make git's links between a repository and its worktrees right again. */
export function repairWorktrees(store: Store): void {
  for (const p of projects(store)) {
    const repo = repoDir(store, p);
    if (!isGit(repo)) continue;
    const trees = store.p("projects", p, "trees");
    const list = fs.existsSync(trees) ? fs.readdirSync(trees).map((t) => path.join(trees, t)) : [];
    // Git keeps two links per working copy, both as full paths: the copy's `.git` file names its entry
    // inside the repository, and that entry names the copy. After a move both are wrong. `git worktree
    // repair` mends that only in newer versions (2.39 on Debian 12 leaves the copy pointing at the old
    // place), so both links are written here, and git's own repair is run after as a second pair of hands.
    const gitDir = path.join(repo, ".git");
    for (const tree of list) {
      const link = path.join(tree, ".git");
      let text: string;
      try { if (!fs.statSync(link).isFile()) continue; text = fs.readFileSync(link, "utf8"); } catch { continue; }
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
      if (!m) continue;
      const name = path.basename(m[1]!); // the entry's name inside .git/worktrees
      const entry = path.join(gitDir, "worktrees", name);
      if (!fs.existsSync(entry)) continue;
      fs.writeFileSync(link, `gitdir: ${entry}\n`);
      fs.writeFileSync(path.join(entry, "gitdir"), `${link}\n`);
    }
    tryGit(repo, ["worktree", "repair", ...list]);
  }
}

/**
 * Remove a finished employee's working copy. Anything left uncommitted is committed first.
 * Returns the branch when it holds work beyond where it started, else null (and the branch is deleted).
 * If work is left that could not be committed, nothing is removed and this throws: work is never thrown away.
 */
export function retireWorkspace(store: Store, emp: Employee): string | null {
  if (!emp.project) return null;
  const repo = repoDir(store, emp.project);
  const tree = treeDir(store, emp.project, emp.id);
  const branch = branchOf(emp.id);
  if (!isGit(repo) || !fs.existsSync(tree)) return null;
  if (tryGit(tree, ["status", "--porcelain"])) {
    tryGit(tree, ["add", "-A"]);
    // A git command killed half way leaves a lock behind; it would make the commit below fail.
    const lock = tryGit(tree, ["rev-parse", "--git-path", "index.lock"]);
    if (lock) fs.rmSync(path.resolve(tree, lock), { force: true });
    tryGit(tree, ["add", "-A"]);
    tryGit(tree, [...AS_OFFICE, "commit", "-q", "--no-verify", "-m", `Work left by ${emp.name} (committed by The Office)`]);
    const left = tryGit(tree, ["status", "--porcelain"]);
    if (left === null || left !== "") throw new Error(`work in ${tree} could not be committed, so the folder and its branch ${branch} are kept as they are`);
  }
  const base = tryGit(repo, ["rev-parse", "HEAD"]);
  const ahead = Number(tryGit(repo, ["rev-list", "--count", `${base}..${branch}`]) ?? "0");
  tryGit(repo, ["worktree", "remove", "--force", path.relative(repo, tree)]);
  if (fs.existsSync(tree)) fs.rmSync(tree, { recursive: true, force: true });
  tryGit(repo, ["worktree", "prune"]);
  if (ahead > 0) return branch;
  tryGit(repo, ["branch", "-D", branch]);
  return null;
}
