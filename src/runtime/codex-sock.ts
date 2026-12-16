// Where a Codex employee's app-server listens, and whether that place can be trusted.
//
// `codex app-server --listen unix://<path>` never listens at <path> itself: it makes <path> a link to
// /tmp/codex-daemon-<uid>/<sha256 of the path>, in a folder only this user can open (0700), with the socket 0600
// and a .lock file beside it. The office gives it a path in codex-home/run (no employee may read codex-home) and,
// before connecting or handing the path to a terminal, checks the real place: the folder and the socket are this
// user's, with those modes. After a crash it removes the link, and the socket and lock only inside such a folder.
import fs from "node:fs";
import path from "node:path";

/** The office's folder for its Codex sockets' links and process ids. */
export const runDir = (home: string) => path.join(home, "run");
export const linkOf = (home: string, employeeId: string) => path.join(runDir(home), `${employeeId}.sock`);
export const pidFileOf = (home: string, employeeId: string) => path.join(runDir(home), `${employeeId}.pid`);

/** Make the run folder, open to this user only. */
export function makeRunDir(home: string): void {
  const dir = runDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

const uidNow = () => process.getuid?.() ?? -1;
const mode = (st: fs.Stats) => st.mode & 0o777;
const lst = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };

/** The place a link points to, or the path itself when it is not a link. Null when nothing is there. */
function realPlace(link: string): string | null {
  const st = lst(link);
  if (!st) return null;
  if (!st.isSymbolicLink()) return link;
  return path.resolve(path.dirname(link), fs.readlinkSync(link));
}

/** Why the folder a socket is in cannot be trusted, or null. Codex's own: named codex-daemon-<uid>, this user's, 0700. */
function folderProblem(dir: string, uid: number): string | null {
  const st = lst(dir);
  if (!st) return `${dir} is not there`;
  if (!st.isDirectory()) return `${dir} is not a plain folder`;
  if (st.uid !== uid) return `${dir} belongs to another user`;
  if (mode(st) !== 0o700) return `${dir} is open to others (mode ${mode(st).toString(8)})`;
  return null;
}

/** The socket to connect to, after checking it; or why it must not be used. */
export function checkSocket(link: string, uid = uidNow()): { target: string } | { problem: string } {
  const target = realPlace(link);
  if (!target) return { problem: `no socket at ${link}` };
  const dirProblem = folderProblem(path.dirname(target), uid);
  if (dirProblem) return { problem: `Codex's socket folder cannot be trusted: ${dirProblem}` };
  const st = lst(target);
  if (!st) return { problem: `no socket at ${target}` };
  if (!st.isSocket()) return { problem: `${target} is not a socket` };
  if (st.uid !== uid) return { problem: `${target} belongs to another user` };
  if (mode(st) !== 0o600) return { problem: `${target} is open to others (mode ${mode(st).toString(8)})` };
  return { target };
}

/**
 * Remove what an app-server left at `link`: the link itself (it is in the office's own run folder), and the socket
 * and its lock only when they are where Codex puts them: a file named by a sha256, this user's socket, in a folder
 * named codex-daemon-<uid> that is this user's and 0700. Nothing else is ever removed.
 */
export function cleanSocket(link: string, uid = uidNow()): void {
  const st = lst(link);
  if (!st) return;
  if (st.isSymbolicLink()) {
    const target = realPlace(link)!;
    const dir = path.dirname(target);
    const codexs = path.basename(dir) === `codex-daemon-${uid}` && /^[0-9a-f]{64}$/.test(path.basename(target));
    if (codexs && !folderProblem(dir, uid)) {
      const sock = lst(target);
      if (sock?.isSocket() && sock.uid === uid) fs.rmSync(target, { force: true });
      const lock = lst(`${target}.lock`);
      if (lock?.isFile() && lock.uid === uid) fs.rmSync(`${target}.lock`, { force: true });
    }
    fs.rmSync(link, { force: true });
  } else if (st.isSocket() && st.uid === uid) {
    fs.rmSync(link, { force: true });
  }
}
