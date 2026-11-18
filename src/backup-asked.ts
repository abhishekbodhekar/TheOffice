// The backup an employee asked for with the backup_request tool. Made by the server when the asker's turn is over
// and the floor is quiet, or after a wait when it never is. It counts as one of the office's own backups, so it is
// pruned with the scheduled ones. It runs whether or not the browser pages are switched on.
import fs from "node:fs";
import path from "node:path";
import { backup } from "./backup.ts";
import { BACKUP_WAIT_MS, backupRequest, backupRequestFile } from "./engine/backup-tools.ts";
import { pidStarted } from "./engine/proc.ts";
import { writeJson } from "./store/files.ts";
import type { Store } from "./store/store.ts";

/** One backup at a time: the gate is shared with the backups the owner starts from the browser. */
export interface Gate { busy(): boolean; set(b: boolean): void }

export function askedBackup(store: Store, engine: { runningIds(): string[]; tick(): void }, gate: Gate, now = Date.now()): Promise<void> | void {
  const req = backupRequest(store);
  if (!req.at || gate.busy()) return;
  const waited = now - (Date.parse(req.at) || 0);
  const running = engine.runningIds();
  // The asker's own turn must be over, or the backup would cut it. A busy floor is waited for, up to a limit.
  if (running.length > 0 && waited < BACKUP_WAIT_MS) return;
  gate.set(true);
  const dir = store.p("backups");
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
  const tell = (text: string) => { if (req.by && store.employee(req.by)?.status === "active") store.enqueue(req.by, { source: "office", from: "backup", text }); };
  return backup(store, { pidStarted, out: path.join(dir, `office-auto-${stamp}.tar.gz`) })
    .then((r) => {
      store.log("backup-asked-made", { file: path.basename(r.file), by: req.by });
      // The office's own backups (scheduled, or asked for with the tool) are kept up to the number in Settings.
      const mine = fs.readdirSync(dir).filter((n) => /^office-auto-[\w.-]+\.tar\.gz$/.test(n)).map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((x, y) => y.t - x.t);
      for (const old of mine.slice(Math.max(1, store.settings().backupsKeep))) fs.rmSync(path.join(dir, old.n), { force: true });
      const c = r.manifest.counts;
      tell(`The backup you asked for is made: ${r.file} (${Math.max(1, Math.round(fs.statSync(r.file).size / 1024))} KB; ${c.employees} employees, ${c.messages} messages, ${c.tasks} tasks, ${c.files} files).` +
        `${r.manifest.interrupted.length ? ` ${r.manifest.interrupted.length} running turn(s) were cut for it and carry on by themselves.` : ""} Tell whoever asked you for it. The owner can download it in Settings.`);
    })
    .catch((e) => {
      const error = String(e?.message ?? e).slice(0, 300);
      store.log("backup-failed", { error, by: req.by });
      tell(`The backup you asked for could not be made: ${error}. Tell the owner.`);
    })
    .finally(() => {
      gate.set(false);
      writeJson(backupRequestFile(store), { lastAt: new Date().toISOString() });
      engine.tick();
    });
}
