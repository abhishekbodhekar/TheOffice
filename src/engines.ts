// The engines employees run on, at the versions this release of the office was built and tried with.
//   Claude    comes with the office: the Agent SDK in package.json carries its own Claude Code.
//   Codex     the office installs itself, on demand, from npm, at the tested version.
//   OpenCode  the same.
// Each installed version has a folder of its own, <data>/engines/<engine>-<version>, so nothing installed elsewhere on
// the machine (a global npm, a self-update) changes what the office runs, and an older release still finds its own.
// A newer engine version reaches the owner with a newer release of the office, after a real check, never by itself.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

export type ManagedEngine = "codex" | "opencode";
export const MANAGED_ENGINES: readonly ManagedEngine[] = ["codex", "opencode"];

export interface EngineSpec {
  /** The npm package that carries the program. */
  npm: string;
  /** The exact version this release was tried with. */
  version: string;
  /** The program's name, in the package's bin. */
  program: string;
  /** The environment variable that names another program instead (for tests and special setups). */
  envName: string;
}

export const MANAGED: Record<ManagedEngine, EngineSpec> = {
  codex: { npm: "@openai/codex", version: "0.177.4", program: "codex", envName: "OFFICE_CODEX" },
  opencode: { npm: "opencode-ai", version: "1.19.6", program: "opencode", envName: "OFFICE_OPENCODE" },
};

/** OpenCode's 2.x line is a separate package; the office is built on the 1.x line. Shown, never installed. */
export const OPENCODE_NEXT_PACKAGE = "@opencode/cli";

/** Written last into an engine's folder, once its program answered with the right version. */
const MARK = "office-engine.json";

let root: string | null = null;
/** Where the engines are kept: <data>/engines. Set by the server and the command line from the data folder. */
export function setEnginesRoot(dir: string | null): void { root = dir; }
export const enginesRoot = (): string | null => root;

export const managedDir = (engine: ManagedEngine, r: string | null = root, version = MANAGED[engine].version): string | null =>
  r ? path.join(r, `${engine}-${version}`) : null;

/** The office's own copy of an engine at the tested version, when it is installed and was checked. */
export function managedProgram(engine: ManagedEngine, r: string | null = root): string | null {
  const dir = managedDir(engine, r);
  if (!dir || !fs.existsSync(path.join(dir, MARK))) return null;
  const p = path.join(dir, "node_modules", ".bin", MANAGED[engine].program);
  try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { return null; }
}

export type ProgramSource = "env" | "office" | "path";

/**
 * The program the office runs for an engine: the one its environment variable names, else the office's own copy of
 * the tested version, else one on the PATH or in the usual user and system folders.
 */
export function findProgram(engine: ManagedEngine, r: string | null = root): { path: string; from: ProgramSource } | null {
  const spec = MANAGED[engine];
  const own = process.env[spec.envName];
  if (own) return fs.existsSync(own) ? { path: own, from: "env" } : null;
  const managed = managedProgram(engine, r);
  if (managed) return { path: managed, from: "office" };
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, spec.program);
    try { fs.accessSync(p, fs.constants.X_OK); return { path: p, from: "path" }; } catch { /* not here */ }
  }
  return null;
}

/** The environment an engine's program and npm get: the machine's basics, with node's folder first (npm and the
 * programs' node launchers need it), and none of the office's own variables. */
function toolEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["HOME", "USER", "LANG", "TMPDIR", "SHELL", "npm_config_cache", "npm_config_registry", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  env.PATH = [path.dirname(process.execPath), process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"].join(path.delimiter);
  return env;
}

/** What a program says its version is (the first N.N.N in `--version`), or null. */
export function programVersion(program: string): string | null {
  const r = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 20_000, env: toolEnv() });
  return /(\d+\.\d+\.\d+[\w.-]*)/.exec(`${r.stdout ?? ""}`)?.[1] ?? null;
}

const installing = new Map<ManagedEngine, Promise<string>>();
/** Whether an install of this engine is under way in this process. */
export const isInstalling = (engine: ManagedEngine): boolean => installing.has(engine);

/**
 * Install the tested version of an engine into its own folder, from npm, and check its program answers with that
 * version. Gives the program's path. A folder left half-made by an earlier try is removed first; one already made and
 * checked is kept. One install per engine at a time.
 */
export function installEngine(engine: ManagedEngine, opts: { root?: string | null; npm?: string; ms?: number } = {}): Promise<string> {
  const r = opts.root ?? root;
  if (!r) return Promise.reject(new Error("the office's data folder is not known, so there is nowhere to install"));
  const running = installing.get(engine);
  if (running) return running;
  const job = (async () => {
    const spec = MANAGED[engine];
    const done = managedProgram(engine, r);
    if (done) return done;
    const dir = managedDir(engine, r)!;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ private: true, description: `The office's own ${engine}` }, null, 2)}\n`);
    try {
      await runNpm(opts.npm ?? "npm", ["install", "--save-exact", "--no-audit", "--no-fund", "--loglevel=error", `${spec.npm}@${spec.version}`], dir, opts.ms ?? 600_000);
      const program = path.join(dir, "node_modules", ".bin", spec.program);
      if (!fs.existsSync(program)) throw new Error(`npm installed ${spec.npm}@${spec.version} but there is no ${spec.program} program in it`);
      const got = programVersion(program);
      if (got !== spec.version) throw new Error(`the installed ${spec.program} says it is ${got ?? "(no version)"}, not ${spec.version}`);
      fs.writeFileSync(path.join(dir, MARK), `${JSON.stringify({ engine, package: spec.npm, version: spec.version, at: new Date().toISOString() }, null, 2)}\n`);
      return program;
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  })().finally(() => installing.delete(engine));
  installing.set(engine, job);
  return job;
}

function runNpm(npm: string, args: string[], cwd: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(npm, args, { cwd, env: toolEnv(), stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    child.stderr!.on("data", (d) => { tail = (tail + String(d)).slice(-800); });
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.once("error", (e) => { clearTimeout(timer); reject(new Error(`npm could not start: ${e.message}`)); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`npm ${signal ? `was stopped (${signal})` : `ended with ${code}`}${tail.trim() ? `: ${tail.trim()}` : ""}`));
    });
  });
}

/** The engine folders kept, newest name last: the tested one and any an older release used. */
export function installedVersions(engine: ManagedEngine, r: string | null = root): string[] {
  if (!r || !fs.existsSync(r)) return [];
  return fs.readdirSync(r)
    .filter((n) => n.startsWith(`${engine}-`) && fs.existsSync(path.join(r, n, MARK)))
    .map((n) => n.slice(engine.length + 1))
    .sort();
}

// ------------------------------------------------------------------ what is published

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<any> }>;
const published = new Map<string, { at: number; version: string | null }>();
const PUBLISHED_KEEP_MS = 60 * 60_000;

/** The version npm calls latest for a package, kept for an hour; null when npm cannot be asked. */
export async function latestPublished(pkg: string, f: Fetch = fetch as unknown as Fetch, now = Date.now()): Promise<string | null> {
  const had = published.get(pkg);
  if (had && now - had.at < PUBLISHED_KEEP_MS) return had.version;
  let version: string | null = null;
  try {
    const res = await f(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/latest`, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const v = (await res.json())?.version;
      if (typeof v === "string" && /^\d+\.\d+\.\d+/.test(v)) version = v;
    }
  } catch { /* offline, or npm is slow: say nothing */ }
  published.set(pkg, { at: now, version });
  return version;
}

/** Whether version a is newer than b, by number (N.N.N; anything after is ignored). */
export function newer(a: string | null, b: string | null): boolean {
  const n = (v: string) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
  if (!a || !b) return false;
  const [x, y] = [n(a), n(b)];
  if (x.length < 3 || y.length < 3) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

// ------------------------------------------------------------------ the picture for Settings and `office engines`

export interface EngineRow {
  engine: "claude" | ManagedEngine;
  /** The version this release was tried with. */
  tested: string;
  /** What runs now: the program, where it comes from, and the version it says it is. */
  program: string | null;
  from: ProgramSource | "bundled" | null;
  version: string | null;
  /** The newest version on npm, when it is newer than the tested one. */
  newer: string | null;
  /** The office's own copy of the tested version is there. */
  installed: boolean;
  installing: boolean;
  /** Folders of other versions kept for the way back. */
  kept: string[];
  note: string | null;
}

/** The Agent SDK's version and the Claude Code version it carries. */
export function claudeBundled(): { sdk: string; claudeCode: string | null } {
  try {
    // The package does not export its package.json: find it above the file its name resolves to.
    let dir = path.dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
    for (let i = 0; i < 5; i++, dir = path.dirname(dir)) {
      const file = path.join(dir, "package.json");
      if (!fs.existsSync(file)) continue;
      const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
      if (pkg.name !== "@anthropic-ai/claude-agent-sdk") continue;
      return { sdk: String(pkg.version), claudeCode: typeof pkg.claudeCodeVersion === "string" ? pkg.claudeCodeVersion : null };
    }
  } catch { /* not installed */ }
  return { sdk: "unknown", claudeCode: null };
}

export async function engineRows(opts: { root?: string | null; fetch?: Fetch } = {}): Promise<EngineRow[]> {
  const r = opts.root ?? root;
  const f = opts.fetch;
  const claude = claudeBundled();
  const claudeNewest = await latestPublished("@anthropic-ai/claude-agent-sdk", f);
  const rows: EngineRow[] = [{
    engine: "claude", tested: claude.sdk, program: null, from: "bundled", version: claude.claudeCode ? `Claude Code ${claude.claudeCode}` : claude.sdk,
    newer: newer(claudeNewest, claude.sdk) ? claudeNewest : null, installed: true, installing: false, kept: [],
    note: "Comes with the office (Agent SDK " + claude.sdk + "). A newer one comes with a newer release: office update.",
  }];
  for (const engine of MANAGED_ENGINES) {
    const spec = MANAGED[engine];
    const found = findProgram(engine, r);
    const version = found ? (found.from === "office" ? spec.version : programVersion(found.path)) : null;
    const newest = await latestPublished(spec.npm, f);
    let note: string | null = null;
    if (!found) note = "Not installed. Install the tested version here, or with: office engines install " + engine;
    else if (found.from === "path" && version !== spec.version) note = `The one on the machine is ${version ?? "of unknown version"}; the office was tried with ${spec.version}. Install the tested version to use that instead.`;
    else if (found.from === "path") note = "The one on the machine is the tested version. Installing the office's own copy keeps it from changing under the office.";
    if (engine === "opencode") {
      const next = await latestPublished(OPENCODE_NEXT_PACKAGE, f);
      if (next && newer(next, spec.version)) note = `${note ? `${note} ` : ""}OpenCode ${next} (the 2.x line, ${OPENCODE_NEXT_PACKAGE}) is published; the office is built on 1.x and does not run 2.x yet.`;
    }
    rows.push({
      engine, tested: spec.version, program: found?.path ?? null, from: found?.from ?? null, version,
      newer: newer(newest, spec.version) ? newest : null, installed: !!managedProgram(engine, r), installing: isInstalling(engine),
      kept: installedVersions(engine, r).filter((v) => v !== spec.version), note,
    });
  }
  return rows;
}
