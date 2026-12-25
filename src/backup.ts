// Backup and restore of the whole office: one file, with a manifest that says what is in it.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FORMAT_VERSION, Store } from "./store/store.ts";
import { readJson, writeJson, nowIso } from "./store/files.ts";
import { addProject, isGit, projects, remoteOf, repairWorktrees, repoDir } from "./engine/projects.ts";
import { APP_VERSION } from "./version.ts";

export { APP_VERSION };
/** Never part of a backup: other backups, and files that belong to one running server. */
// engines: the office's own Codex and OpenCode programs, made for this machine and installed again on demand.
const SKIP_TOP = new Set(["backups", "server.lock", "hold.json", "control", "restore-report.json", "office-manifest.json", "backup-request.json", "engines"]);

/**
 * OpenCode keeps each employee's conversations in a SQLite database (opencode-home/db/<id>.db), open while its server
 * runs, so a plain copy could be torn. A backup takes a consistent copy of each with SQLite's VACUUM INTO, staged in
 * this folder of the data folder, puts the copies in the backup and removes the folder. A restore moves them back.
 * Nothing else of opencode-home (the login, the settings with their keys, logs) is ever in a backup.
 */
export const OPENCODE_STAGE = "opencode-db";

/**
 * Tables of OpenCode 1.19.6's database that hold sign-ins rather than conversations: its own account logins (email,
 * access and refresh tokens), connector credentials and share secrets. A backup's copy has them emptied.
 */
export const OPENCODE_SECRET_TABLES = ["account", "account_state", "control_account", "credential", "session_share"];

/**
 * A consistent copy of a SQLite database another process may have open, read-only, waiting up to 10 s for a writer.
 * The tables named in `scrub` are emptied in the copy, with secure delete and a vacuum after, so nothing of them is
 * left in its free pages. Done by a separate node: Node's SQLite says it is experimental on every load, which the
 * server's log need not show.
 */
export function copySqlite(src: string, dst: string, scrub: string[] = []): void {
  const script = 'const { DatabaseSync } = require("node:sqlite"); const [src, dst, scrub] = process.argv.slice(1);'
    + ' const db = new DatabaseSync(src, { readOnly: true }); db.exec("PRAGMA busy_timeout = 10000");'
    + ' db.prepare("VACUUM INTO ?").run(dst); db.close();'
    + ' const names = JSON.parse(scrub); if (names.length) { const c = new DatabaseSync(dst); c.exec("PRAGMA secure_delete = ON");'
    + ' const has = new Set(c.prepare("SELECT name FROM sqlite_master WHERE type = \'table\'").all().map((t) => t.name));'
    + ' for (const t of names) if (has.has(t)) c.exec(\'DELETE FROM "\' + t + \'"\'); c.exec("VACUUM"); c.close(); }';
  try {
    execFileSync(process.execPath, ["--no-warnings", "-e", script, src, dst, JSON.stringify(scrub)], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
  } catch (e) {
    const err = String((e as { stderr?: Buffer }).stderr ?? "").trim().split("\n").filter(Boolean).pop() ?? String((e as Error).message);
    throw new Error(err.slice(0, 300));
  }
}

/** The employees' OpenCode databases, as paths relative to the data folder (not the Settings page's own server's). */
function opencodeDbs(store: Store): string[] {
  const dir = path.join(store.opencodeHome(), "db");
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => /^[\w-]+\.db$/.test(n) && store.employee(n.slice(0, -3))).sort().map((n) => `opencode-home/db/${n}`);
}

/**
 * A project as a backup knows it. The code of a project is never in a backup: the clone and every
 * employee's working copy are left out. A restore clones it again from `remote`. Work that was not
 * pushed there, and a project with no remote, do not come back.
 */
export interface ProjectNote { name: string; git: boolean; remote: string | null }

export interface Manifest {
  app: string;
  appVersion: string;
  formatVersion: number;
  time: string;
  counts: { employees: number; messages: number; tasks: number; sessions: number; files: number; bytes: number };
  /** Employees whose turn was cut to make this backup. Each has a recovery notice waiting in its inbox. */
  interrupted: string[];
  leftOut: string[];
  /** Left out of the employees' folders by the rules: made again by a tool, listed in Settings, or larger than the cap.
   *  Not in a backup made before these rules. */
  skipped?: Skipped[];
  /** The projects of the office, without their code. Not in a backup made before code was left out. */
  projects?: ProjectNote[];
  /** Path, relative to the data folder, to its sha256, or to "link:<target>" for a symbolic link. */
  files: Record<string, string>;
}

function sha256(file: string): string {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

/** Something left out of a backup on purpose, though it is in the data folder: it can be made again, or it is too large. */
export interface Skipped { path: string; bytes: number; why: string }

/** The rules for what a backup leaves out of the employees' folders, from the owner's Settings. */
export interface SkipRules { maxFileMb: number; patterns: string[] }
export const skipRules = (store: Store): SkipRules => {
  const s = store.settings();
  const n = Number(s.backupMaxFileMb);
  return { maxFileMb: Number.isFinite(n) && n >= 0 ? n : 100, patterns: Array.isArray(s.backupSkip) ? s.backupSkip : [] };
};
const NO_RULES: SkipRules = { maxFileMb: 0, patterns: [] };

/** Folders made again by a tool, by name: never worth a place in a backup. */
const REMADE: Record<string, string> = {
  node_modules: "remade by npm ci",
  ".cache": "a cache",
  "ms-playwright": "browsers, remade by npx playwright install",
  __pycache__: "remade by Python",
  ".next": "a build cache", ".turbo": "a build cache", ".parcel-cache": "a build cache", ".vite": "a build cache",
};
/** A browser build as Playwright installs it: chromium-1208, firefox-1497, ffmpeg-1011 and so on. */
const BROWSER_BUILD = /^(chromium|chromium_headless_shell|chromium-tip-of-tree|chromium-headless-shell|firefox|firefox-beta|webkit|ffmpeg|winldd)-\d+$/;
/** The office's own records in an employee's folder: never left out for their size. */
const OWN_RECORDS = new Set(["events", "inbox", "uploads"]);

/** Why a folder under an employee's folder can be made again, or null. Browsers are known by what the folder
 *  holds, not by its name, so a designer's folder that happens to be called "browsers" is kept. */
function remade(abs: string, name: string): string | null {
  if (REMADE[name]) return REMADE[name];
  try {
    if ((name === ".venv" || name === "venv") && fs.existsSync(path.join(abs, "pyvenv.cfg"))) return "a Python environment, remade by pip";
    const inside = fs.readdirSync(abs);
    if (inside.some((n) => BROWSER_BUILD.test(n)) && inside.every((n) => BROWSER_BUILD.test(n) || n.startsWith("."))) return "browsers, remade by npx playwright install";
  } catch { /* unreadable: kept, and tar says so */ }
  return null;
}

/** A pattern from Settings ("employees/*\/tools/pg") as a test on a path relative to the data folder.
 *  `*` is any part of one name, `**` any number of folders. */
export function skipPattern(p: string): RegExp {
  const body = p.trim().replace(/^\/+|\/+$/g, "").split(/(\*\*|\*|\?)/).map((x) =>
    x === "**" ? ".*" : x === "*" ? "[^/]*" : x === "?" ? "[^/]" : x.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(`^${body}$`);
}

/** Bytes of every file under a folder, links not followed. */
function bytesUnder(abs: string): number {
  let n = 0;
  try {
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      const p = path.join(abs, d.name);
      if (d.isDirectory()) n += bytesUnder(p);
      else if (d.isFile()) n += fs.lstatSync(p).size;
    }
  } catch { /* gone or unreadable */ }
  return n;
}

/** Every file and link under the data folder that belongs in a backup, as paths relative to it, and what was left
 *  out of the employees' folders by the rules (made again by a tool, an owner's pattern, larger than the cap). */
export function listFiles(root: string, rules: SkipRules = NO_RULES): { files: string[]; skipped: string[]; left: Skipped[] } {
  const files: string[] = [];
  const skipped: string[] = [];
  const left: Skipped[] = [];
  const mine = rules.patterns.filter((p) => p.trim()).map(skipPattern);
  const cap = rules.maxFileMb > 0 ? rules.maxFileMb * 1024 * 1024 : Infinity;
  const walk = (rel: string) => {
    for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (!rel && (SKIP_TOP.has(d.name) || d.name === "projects")) continue; // project code is never in a backup
      if (!rel && d.name === OPENCODE_STAGE) continue; // the copies a backup makes, added by the backup itself
      // OpenCode's folder holds its login (data/opencode/auth.json), the employees' settings with their keys, caches
      // and logs: none of it is listed. The employees' conversations go in as consistent copies (OPENCODE_STAGE).
      if (!rel && d.name === "opencode-home") continue;
      if (d.name.endsWith(".tmp") && /\.\d+\.[0-9a-f]{8}\.tmp$/.test(d.name)) continue; // a half-written file from a crash
      if (d.name.includes("\n")) { skipped.push(r); continue; }
      // Of Claude Code's own folder only the transcripts are the office's: the rest is per-process and
      // per-machine (short-lived key files, caches, snapshots) and is made again on the next run.
      if (rel === "claude-home" && d.name !== "projects") continue;
      // The same for Codex's folder: only its conversations. Its login (auth.json) is never in a backup.
      if (rel === "codex-home" && d.name !== "sessions") continue;
      // Inside an employee's folder (employees/<id>/...): what a tool makes again, what the owner listed, what is too large.
      const depth = r.split("/").length;
      if (r.startsWith("employees/") && depth >= 3) {
        const abs = path.join(root, r);
        if (d.isDirectory()) {
          const why = (depth === 4 && r.split("/")[2] === "review" && fs.existsSync(path.join(abs, ".git")) ? "a review checkout, made again from the project's repository" : null)
            ?? remade(abs, d.name) ?? (mine.some((m) => m.test(r)) ? "left out in Settings" : null);
          if (why) { left.push({ path: `${r}/`, bytes: bytesUnder(abs), why }); continue; }
        } else if (d.isFile()) {
          if (mine.some((m) => m.test(r))) { left.push({ path: r, bytes: fs.lstatSync(abs).size, why: "left out in Settings" }); continue; }
          // The employee's notes and the office's own records are never left out for their size.
          const own = depth === 3 || OWN_RECORDS.has(r.split("/")[2]!);
          if (!own && cap !== Infinity) {
            const size = fs.lstatSync(abs).size;
            if (size > cap) { left.push({ path: r, bytes: size, why: `larger than ${rules.maxFileMb} MB` }); continue; }
          }
        }
      }
      if (d.isDirectory()) walk(r);
      else if (d.isFile() || d.isSymbolicLink()) files.push(r);
    }
  };
  walk("");
  return { files: files.sort(), skipped, left: left.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)) };
}

const mb = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`);

/** One line naming what a backup left out by the rules: the largest few by name, then how many more. Empty if nothing. */
export function skippedLine(left: Skipped[], show = 5): string {
  if (!left.length) return "";
  const total = left.reduce((n, x) => n + x.bytes, 0);
  const named = left.slice(0, show).map((x) => `${x.path} (${mb(x.bytes)}, ${x.why})`).join("; ");
  return `Left out as remade by a tool or too large: ${left.length} item(s), ${mb(total)}: ${named}${left.length > show ? `; and ${left.length - show} more` : ""}.`;
}

/** What a backup in the office's folder left out, kept beside it for the Settings page: `<backup>.json`. */
export const summaryFile = (backupFile: string) => `${backupFile}.json`;
export interface BackupSummary { skipped: Skipped[]; skippedBytes: number }
export function readSummary(backupFile: string): BackupSummary | null {
  return readJson<BackupSummary | null>(summaryFile(backupFile), null);
}

function counts(store: Store, files: string[], bytes: number): Manifest["counts"] {
  return {
    employees: store.employees().length,
    messages: store.messages().length,
    tasks: store.tasks().length,
    sessions: files.filter((f) => /^claude-home\/projects\/[^/]+\/[^/]+\.jsonl$/.test(f)).length,
    files: files.length,
    bytes,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Is a server running on this data folder? */
function serverRuns(store: Store, pidStarted: (pid: number) => string | null): boolean {
  const lock = readJson<{ pid: number; started: string | null } | null>(store.p("server.lock"), null);
  return Boolean(lock && lock.started && pidStarted(lock.pid) === lock.started);
}

export interface BackupOptions {
  out?: string;
  /** How long to wait for running turns to end before cutting them. */
  waitMs?: number;
  pidStarted: (pid: number) => string | null;
  say?: (line: string) => void;
}

/** Make one backup file of the whole office. Safe while the server runs: turns are held, then let go. */
export async function backup(store: Store, opts: BackupOptions): Promise<{ file: string; manifest: Manifest }> {
  const say = opts.say ?? (() => {});
  const running = () => store.employees().filter((e) => store.state(e.id).lock).map((e) => e.id);
  const live = serverRuns(store, opts.pidStarted);
  const interrupted: string[] = [];
  if (live) {
    // 1. Stop handing out new turns. 2. Wait for running turns, then cut the rest.
    writeJson(store.p("hold.json"), { by: "backup", since: nowIso(), pid: process.pid });
    say("Holding new turns.");
    const end = Date.now() + (opts.waitMs ?? 120_000);
    while (running().length && Date.now() < end) await sleep(500);
    for (const id of running()) {
      interrupted.push(id);
      store.addControl("cut-for-backup", id);
    }
    if (interrupted.length) say(`Cutting ${interrupted.length} turn(s) that did not end in time.`);
    const end2 = Date.now() + 30_000;
    while (running().length && Date.now() < end2) await sleep(300);
    if (running().length) {
      fs.rmSync(store.p("hold.json"), { force: true });
      throw new Error("running turns could not be stopped; no backup was made");
    }
  }
  const stage = store.p(OPENCODE_STAGE);
  try {
    fs.rmSync(stage, { recursive: true, force: true }); // copies a crashed backup left staged
    const listed = listFiles(store.root, skipRules(store));
    // The OpenCode employees' conversations: a consistent copy of each database.
    const dbFailed: string[] = [];
    for (const rel of opencodeDbs(store)) {
      const copy = `${OPENCODE_STAGE}/${path.basename(rel)}`;
      try {
        fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
        copySqlite(path.join(store.root, rel), path.join(store.root, copy), OPENCODE_SECRET_TABLES);
        fs.chmodSync(path.join(store.root, copy), 0o600);
        listed.files.push(copy);
      } catch (e) {
        dbFailed.push(`${rel} (an OpenCode employee's conversations; it could not be copied: ${(e as Error).message})`);
      }
    }
    const notes: ProjectNote[] = projects(store).filter((p) => fs.existsSync(repoDir(store, p)))
      .map((p) => ({ name: p, git: isGit(repoDir(store, p)), remote: remoteOf(store, p) }));
    const skipped = [
      ...listed.skipped,
      ...dbFailed,
      ...listed.left.map((x) => `${x.path} (${x.why}, ${mb(x.bytes)})`),
      ...notes.map((p) => `projects/${p.name}/ (the code: ${p.remote ? `a restore clones it again from ${p.remote}; work not pushed there does not come back` : "it has no remote address, so a restore brings back an empty project"})`),
    ];
    const files: string[] = [];
    const sums: Record<string, string> = {};
    let bytes = 0;
    for (const f of listed.files) {
      const abs = path.join(store.root, f);
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) sums[f] = `link:${fs.readlinkSync(abs)}`;
        else { sums[f] = sha256(abs); bytes += st.size; }
        files.push(f);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // a file that went away since it was listed is not part of the office
      }
    }
    const manifest: Manifest = {
      app: "the-office", appVersion: APP_VERSION, formatVersion: FORMAT_VERSION, time: nowIso(),
      counts: counts(store, files, bytes), interrupted, leftOut: skipped, skipped: listed.left, projects: notes, files: sums,
    };
    const stamp = manifest.time.replace(/[:.]/g, "-");
    const out = path.resolve(opts.out ?? store.p("backups", `office-${stamp}.tar.gz`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "office-backup-"));
    const manifestFile = store.p("office-manifest.json");
    try {
      // The manifest goes in first, then exactly the listed files. Options only, no names on the command
      // line: that form is read the same way by the tar of Linux and of macOS.
      writeJson(manifestFile, manifest);
      fs.writeFileSync(path.join(work, "files.txt"), ["office-manifest.json", ...files].join("\n") + "\n");
      // COPYFILE_DISABLE: the tar of macOS otherwise adds a hidden "._name" companion for every file that has
      // extended attributes, and on Linux those unpack as real files.
      execFileSync("tar", ["-c", "-z", "-f", out, "-C", store.root, "-T", path.join(work, "files.txt")], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, COPYFILE_DISABLE: "1" } });
    } finally {
      fs.rmSync(manifestFile, { force: true });
      fs.rmSync(work, { recursive: true, force: true });
    }
    const leftBytes = listed.left.reduce((n, x) => n + x.bytes, 0);
    store.log("backup", { file: path.basename(out), files: files.length, bytes, interrupted, skipped: listed.left.length, skippedBytes: leftBytes });
    // A sudden big install in someone's folder shows in the log, not only in the backup.
    if (leftBytes > 100 * 1024 * 1024) store.log("backup-left-out", { file: path.basename(out), bytes: leftBytes, largest: listed.left.slice(0, 5) });
    if (path.dirname(out) === path.resolve(store.p("backups"))) writeJson(summaryFile(out), { skipped: listed.left, skippedBytes: leftBytes } satisfies BackupSummary);
    say(`Backup written: ${out} (${files.length} files, ${(bytes / 1e6).toFixed(1)} MB before packing).`);
    if (listed.left.length) say(skippedLine(listed.left));
    if (notes.length) {
      say(`Project code is not in a backup. ${notes.filter((p) => p.remote).length} project(s) are cloned again on a restore; push what must be kept.`);
      const bare = notes.filter((p) => !p.remote).map((p) => p.name);
      if (bare.length) say(`No remote address, so the code of these would be lost: ${bare.join(", ")}.`);
    }
    // A backup written into the office's own folder counts toward the number kept; one written elsewhere does not.
    if (path.dirname(out) === path.resolve(store.p("backups"))) {
      const removed = pruneBackups(store);
      if (removed.length) say(`Removed ${removed.length} older backup(s); the newest ${keepCount(store)} are kept (Settings, "Backups kept").`);
    }
    return { file: out, manifest };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    if (live) {
      fs.rmSync(store.p("hold.json"), { force: true }); // 5. Hand out turns again.
      say("Turns are running again.");
    }
  }
}

function keepCount(store: Store): number {
  const n = Math.floor(Number(store.settings().backupsKeep));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/**
 * Keeps the newest backups in the office's own backups folder, up to the number in Settings, and deletes the
 * older ones: every backup there, whoever made it. A backup written to another place with --out is never touched.
 */
export function pruneBackups(store: Store): string[] {
  const dir = store.p("backups");
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => /^[\w.-]+\.tar\.gz$/.test(n)); } catch { return []; }
  const byAge = names.map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((x, y) => y.t - x.t || y.n.localeCompare(x.n));
  const old = byAge.slice(keepCount(store)).map((x) => x.n);
  for (const n of old) { fs.rmSync(path.join(dir, n), { force: true }); fs.rmSync(summaryFile(path.join(dir, n)), { force: true }); }
  if (old.length) store.log("backups-pruned", { removed: old, kept: keepCount(store) });
  return old;
}

export interface RestoreReport {
  time: string;
  from: string;
  backupTime: string;
  backupAppVersion: string;
  ok: boolean;
  counts: { expected: Manifest["counts"]; found: Manifest["counts"] };
  missing: string[];
  changed: string[];
  employeesWithoutTranscript: string[];
  interruptedAtBackup: string[];
  leftOut: string[];
  worktreesRepaired: boolean;
  /** Projects made again from the backup's list: cloned from their remote, not cloned (and why), or made empty because they had no remote. */
  projects: { cloned: string[]; notCloned: { name: string; remote: string; error: string }[]; empty: string[] };
  next: string[];
}

/** Remove the "._name" files a backup made on macOS unpacks to on Linux. They are not part of the office:
 *  a file the manifest lists is never touched. */
function dropMacCompanions(root: string, listed: Set<string>): void {
  const walk = (dir: string, rel: string) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(path.join(dir, d.name), r);
      else if (d.isFile() && d.name.startsWith("._") && !listed.has(r)) fs.rmSync(path.join(dir, d.name), { force: true });
    }
  };
  walk(root, "");
}

/** Restore a backup file into an empty data folder (or replace one, keeping the old folder aside). */
export function restore(file: string, dataRoot: string, opts: { replace?: boolean; say?: (line: string) => void } = {}): RestoreReport {
  const say = opts.say ?? (() => {});
  const src = path.resolve(file);
  if (!fs.existsSync(src)) throw new Error(`no such backup file: ${src}`);
  const root = path.resolve(dataRoot);
  if (fs.existsSync(root) && fs.readdirSync(root).length) {
    if (!opts.replace) throw new Error(`${root} is not empty. Use --replace to restore over it; the old folder is kept beside it.`);
    const aside = `${root}.before-restore-${nowIso().replace(/[:.]/g, "-")}`;
    fs.renameSync(root, aside);
    say(`The old data folder was kept as ${aside}.`);
  }
  fs.mkdirSync(root, { recursive: true });
  // A backup made on macOS before this was fixed carries a "._name" companion beside every file. They are
  // skipped here, and any that still got through are dropped below.
  // (The tar of macOS would read them as file attributes; it is told not to, so both systems do the same.)
  const plain = process.platform === "darwin" ? ["--no-mac-metadata"] : [];
  execFileSync("tar", ["-x", "-z", "-f", src, "-C", root, "--exclude", "._*", ...plain], { stdio: ["ignore", "ignore", "pipe"] });
  const manifestFile = path.join(root, "office-manifest.json");
  const manifest = readJson<Manifest | null>(manifestFile, null);
  if (!manifest || manifest.app !== "the-office") throw new Error("this file is not a backup of The Office (no manifest in it)");
  fs.rmSync(manifestFile);
  dropMacCompanions(root, new Set(Object.keys(manifest.files)));
  if (manifest.formatVersion > FORMAT_VERSION) {
    throw new Error(`this backup was made by a newer version of The Office (format ${manifest.formatVersion}; this one reads up to ${FORMAT_VERSION}). Update the app, then restore.`);
  }

  // Check every file against the manifest.
  const missing: string[] = [];
  const changed: string[] = [];
  for (const [f, sum] of Object.entries(manifest.files)) {
    const abs = path.join(root, f);
    let st: fs.Stats;
    try { st = fs.lstatSync(abs); } catch { missing.push(f); continue; }
    const now = st.isSymbolicLink() ? `link:${fs.readlinkSync(abs)}` : sha256(abs);
    if (now !== sum) changed.push(f);
  }

  const store = new Store(root);
  store.init(); // makes the folders a backup leaves out, such as backups/
  // The OpenCode employees' conversations go back where OpenCode keeps them, open to the server's user only.
  const staged = path.join(root, OPENCODE_STAGE);
  if (fs.existsSync(staged)) {
    const db = path.join(store.opencodeHome(), "db");
    fs.mkdirSync(db, { recursive: true, mode: 0o700 });
    for (const d of [store.opencodeHome(), db]) fs.chmodSync(d, 0o700);
    for (const n of fs.readdirSync(staged).filter((x) => /^[\w-]+\.db$/.test(x))) {
      fs.renameSync(path.join(staged, n), path.join(db, n));
      fs.chmodSync(path.join(db, n), 0o600);
    }
    fs.rmSync(staged, { recursive: true, force: true });
  }
  // The code of the projects is not in the backup: each is cloned again from the address noted there.
  // (A backup made before code was left out holds the folders; those are kept as they are.)
  const made: RestoreReport["projects"] = { cloned: [], notCloned: [], empty: [] };
  for (const p of manifest.projects ?? []) {
    if (fs.existsSync(repoDir(store, p.name))) continue;
    if (!p.remote) { try { addProject(store, p.name, { plain: !p.git }); made.empty.push(p.name); } catch { /* an odd name: it is named nowhere else */ } continue; }
    say(`Cloning project ${p.name} from ${p.remote}.`);
    try { addProject(store, p.name, { git: p.remote }); made.cloned.push(p.name); }
    catch (e) { made.notCloned.push({ name: p.name, remote: p.remote, error: String((e as Error).message).slice(0, 300) }); }
  }
  let repaired = true;
  try { repairWorktrees(store); } catch { repaired = false; }
  // Login sessions belong to the old machine's browsers.
  const auth = readJson<{ sessions?: unknown[] } | null>(store.p("auth.json"), null);
  if (auth) writeJson(store.p("auth.json"), { ...auth, sessions: [] });

  const { files } = listFiles(root);
  const found = counts(store, files, manifest.counts.bytes);
  const noTranscript = store.employees()
    .filter((e) => { const s = store.state(e.id).sessionId; return s && !fs.existsSync(store.transcript(e.id, s)); })
    .map((e) => e.id);
  const sameCounts = (["employees", "messages", "tasks", "sessions"] as const).every((k) => found[k] === manifest.counts[k]);
  const report: RestoreReport = {
    time: nowIso(), from: path.basename(src), backupTime: manifest.time, backupAppVersion: manifest.appVersion,
    ok: !missing.length && !changed.length && !noTranscript.length && sameCounts,
    counts: { expected: manifest.counts, found },
    missing, changed, employeesWithoutTranscript: noTranscript,
    interruptedAtBackup: manifest.interrupted, leftOut: manifest.leftOut, worktreesRepaired: repaired, projects: made,
    next: [
      "Set CLAUDE_CODE_OAUTH_TOKEN for the service (the token is never in a backup), then start it.",
      "Set up git access (an SSH key or a token) for the server's user if employees push to a remote.",
      ...(made.cloned.length ? [`Project code was cloned again from its remote (${made.cloned.join(", ")}). Every employee gets a new working copy on its first turn; a branch it had pushed (office/<id>) is taken up again, work that was never pushed is gone. Tell the floor manager this is a restored office, and have each lead check its notes against what is on the remote before work goes on.`] : []),
      ...made.notCloned.map((p) => `Project ${p.name} could not be cloned (${p.error}). Set up git access, then run: office project add ${p.name} --git ${p.remote}`),
      ...(made.empty.length ? [`These projects had no remote address, so their code was not in the backup and they are empty now: ${made.empty.join(", ")}.`] : []),
      ...(manifest.skipped?.length ? [`Some folders and files were left out of the backup because a tool makes them again or they were too large (see leftOut). Make them again where they are needed: npm ci in a folder with package-lock.json, pip install -r requirements.txt for a Python environment. Browsers are shared, outside the data folder: on a new machine run npx playwright@1.58.0 install --with-deps chromium once, as the server's user (it asks for sudo for the system libraries). ${skippedLine(manifest.skipped)}`] : []),
      ...(manifest.interrupted.length ? ["Employees listed under interruptedAtBackup get a recovery notice on their next turn."] : []),
    ],
  };
  writeJson(store.p("restore-report.json"), report);
  store.log("restored", { from: report.from, ok: report.ok, missing: missing.length, changed: changed.length });
  return report;
}
