// Process helpers for the lock: identify a child for certain, and stop its whole group.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

/** Start time of a process as the system prints it, or null when it is gone or cannot be read. */
export function pidStarted(pid: number): string | null {
  if (process.platform === "linux") {
    // Field 22 of /proc/<pid>/stat is the start time in clock ticks since boot. No outside program needed.
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return after[19] ? `${boot}:${after[19]}` : null;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Kill the process group led by `pid`. True when a signal was sent. */
export function killGroup(pid: number): boolean {
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    try { process.kill(pid, "SIGKILL"); return true; } catch { return false; }
  }
}

export interface Procs {
  pidStarted(pid: number): string | null;
  killGroup(pid: number): boolean;
}

export const realProcs: Procs = { pidStarted, killGroup };
