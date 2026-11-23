// The version of the app, and moving an installed office to another version.
// A version is a git tag such as v1.0.0; package.json carries the same number.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The folder the code runs from. */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const APP_VERSION: string = (() => {
  try { return String(JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8")).version ?? "0.0.0"); } catch { return "0.0.0"; }
})();

const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The newest of the version tags in a list; null when there is none. Anything that is not vN.N.N is ignored. */
export function newestTag(tags: string[]): string | null {
  const rows = tags.flatMap((t) => { const m = TAG.exec(t.trim()); return m ? [{ t: t.trim(), n: [Number(m[1]), Number(m[2]), Number(m[3])] }] : []; });
  rows.sort((a, b) => b.n[0]! - a.n[0]! || b.n[1]! - a.n[1]! || b.n[2]! - a.n[2]!);
  return rows[0]?.t ?? null;
}

/** "1.0.0" or "v1.0.0" as a tag name; null when it is not a version. */
export function tagOf(version: string): string | null {
  const t = version.startsWith("v") ? version : `v${version}`;
  return TAG.test(t) ? t : null;
}

const git = (...args: string[]) => execFileSync("git", ["-C", APP_DIR, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** What `office version` prints: the number, and the exact commit when the code is a git clone. */
export function versionLine(): string {
  let at = "";
  try { at = git("describe", "--tags", "--always", "--dirty"); } catch { /* not a clone */ }
  return `The Office ${APP_VERSION}${at && at !== `v${APP_VERSION}` ? ` (${at})` : ""}`;
}

/** Move this install to a version (the newest when none is named), then run the installer again. */
export function update(want: string | undefined, say: (line: string) => void): number {
  if (!fs.existsSync(path.join(APP_DIR, ".git"))) {
    throw new Error(`${APP_DIR} is not a git clone, so it cannot update itself. In the clone you installed from: git fetch --tags, git checkout the version, then ./install.sh again.`);
  }
  if (git("status", "--porcelain", "--untracked-files=no")) throw new Error(`files in ${APP_DIR} were changed by hand. Put them back (git stash, or git checkout), then update.`);
  say("Looking for versions…");
  execFileSync("git", ["-C", APP_DIR, "fetch", "--tags", "--quiet", "origin"], { stdio: "inherit" });
  const tags = git("tag", "--list", "v*").split("\n");
  const target = want ? tagOf(want) : newestTag(tags);
  if (want && !target) throw new Error(`"${want}" is not a version. A version looks like v1.0.0.`);
  if (!target) throw new Error("this repository has no version tags yet.");
  if (!tags.includes(target)) throw new Error(`there is no version ${target}. The newest is ${newestTag(tags) ?? "none"}.`);
  const here = git("rev-parse", "HEAD");
  const there = git("rev-parse", `${target}^{commit}`);
  if (here === there) { say(`Already on ${target}.`); return 0; }
  say(`Moving from ${APP_VERSION} to ${target}.`);
  git("checkout", "--quiet", target);
  say("Running the installer (it builds, and restarts the service if there is one).");
  const r = spawnSync(path.join(APP_DIR, "install.sh"), [], { stdio: "inherit", cwd: APP_DIR });
  if (r.status !== 0) say(`The installer did not finish. To go back: git -C "${APP_DIR}" checkout ${here}, then ./install.sh.`);
  return r.status ?? 1;
}
