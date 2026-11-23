// Backup and restore of the whole office: one file, with a manifest that says what is in it.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FORMAT_VERSION, Store } from "./store/store.ts";
import { readJson, writeJson, nowIso } from "./store/files.ts";
import { repairWorktrees } from "./engine/projects.ts";
import { APP_VERSION } from "./version.ts";

export { APP_VERSION };
/** Never part of a backup: other backups, and files that belong to one running server. */
const SKIP_TOP = new Set(["backups", "server.lock", "hold.json", "control", "restore-report.json", "office-manifest.json", "backup-request.json"]);
/** Build folders left out inside projects. They are rebuilt, not restored. The owner can change the list. */
export const DEFAULT_LEAVE_OUT = ["node_modules", ".venv", "venv", "dist", "build", "target", ".next", "__pycache__", ".cache"];

export interface Manifest {
  app: string;
  appVersion: string;
  formatVersion: number;
  time: string;
  counts: { employees: number; messages: number; tasks: number; sessions: number; files: number; bytes: number };
  /** Employees whose turn was cut to make this backup. Each has a recovery notice waiting in its inbox. */
  interrupted: string[];
  leftOut: string[];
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

/** Every file and link under the data folder that belongs in a backup, as paths relative to it. */
function listFiles(root: string, leaveOut: string[]): { files: string[]; skipped: string[] } {
  const files: string[] = [];
  const skipped: string[] = [];
  const out = new Set(leaveOut);
  const walk = (rel: string) => {
    for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (!rel && SKIP_TOP.has(d.name)) continue;
      if (d.name.endsWith(".tmp") && /\.\d+\.[0-9a-f]{8}\.tmp$/.test(d.name)) continue; // a half-written file from a crash
      if (d.name.includes("\n")) { skipped.push(r); continue; }
      // Of Claude Code's own folder only the transcripts are the office's: the rest is per-process and
      // per-machine (short-lived key files, caches, snapshots) and is made again on the next run.
      if (rel === "claude-home" && d.name !== "projects") continue;
      if (d.isDirectory()) {
        if (r.startsWith("projects/") && out.has(d.name)) { skipped.push(`${r}/`); continue; }
        walk(r);
      } else if (d.isFile() || d.isSymbolicLink()) files.push(r);
    }
  };
  walk("");
  return { files: files.sort(), skipped };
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
  try {
    const leaveOut = store.settings().backupLeaveOut ?? DEFAULT_LEAVE_OUT;
    const listed = listFiles(store.root, leaveOut);
    const skipped = listed.skipped;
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
      counts: counts(store, files, bytes), interrupted, leftOut: skipped, files: sums,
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
    store.log("backup", { file: path.basename(out), files: files.length, bytes, interrupted });
    say(`Backup written: ${out} (${files.length} files, ${(bytes / 1e6).toFixed(1)} MB before packing).`);
    // A backup written into the office's own folder counts toward the number kept; one written elsewhere does not.
    if (path.dirname(out) === path.resolve(store.p("backups"))) {
      const removed = pruneBackups(store);
      if (removed.length) say(`Removed ${removed.length} older backup(s); the newest ${keepCount(store)} are kept (Settings, "Backups kept").`);
    }
    return { file: out, manifest };
  } finally {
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
  for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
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
  let repaired = true;
  try { repairWorktrees(store); } catch { repaired = false; }
  // Login sessions belong to the old machine's browsers.
  const auth = readJson<{ sessions?: unknown[] } | null>(store.p("auth.json"), null);
  if (auth) writeJson(store.p("auth.json"), { ...auth, sessions: [] });

  const { files } = listFiles(root, store.settings().backupLeaveOut ?? DEFAULT_LEAVE_OUT);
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
    interruptedAtBackup: manifest.interrupted, leftOut: manifest.leftOut, worktreesRepaired: repaired,
    next: [
      "Set CLAUDE_CODE_OAUTH_TOKEN for the service (the token is never in a backup), then start it.",
      "Set up git access (an SSH key or a token) for the server's user if employees push to a remote.",
      ...(manifest.leftOut.length ? ["Build folders were left out of the backup (see leftOut). Employees rebuild them when they next need them."] : []),
      ...(manifest.interrupted.length ? ["Employees listed under interruptedAtBackup get a recovery notice on their next turn."] : []),
    ],
  };
  writeJson(store.p("restore-report.json"), report);
  store.log("restored", { from: report.from, ok: report.ok, missing: missing.length, changed: changed.length });
  return report;
}
