// Tools that let an employee ask for a backup of the office. A backup holds the floor while it is made, so an
// employee cannot make one inside its own turn: the tool leaves a request, and the server makes the backup when
// the asker's turn is over and the floor is quiet, then tells the asker. Restoring stays with the owner.
import fs from "node:fs";
import { nowIso, readJson, writeJson } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Employee } from "../types.ts";
import type { OfficeTool } from "../runtime/types.ts";

/** The least time between two backups asked for with the tool. */
export const BACKUP_GAP_MS = 30 * 60_000;
/** How long a request waits for a quiet floor before the backup is made anyway. */
export const BACKUP_WAIT_MS = 15 * 60_000;

export interface BackupRequest { by?: string; at?: string; reason?: string; lastAt?: string }
export const backupRequestFile = (store: Store) => store.p("backup-request.json");
export const backupRequest = (store: Store) => readJson<BackupRequest>(backupRequestFile(store), {});

const size = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

export function backupTools(store: Store, emp: Employee): OfficeTool[] {
  if (emp.kind === "temp") return [];
  return [
    {
      name: "backup_request",
      description:
        "Ask the office for a backup: one file holding the whole office (every employee's notes, sessions, messages, tasks and projects; never the Claude login or token). " +
        "Use it when the owner asks for a backup, or before a risky change. The backup is made after your turn ends, when the floor is quiet, and the office then tells you its file name: " +
        "do not wait for it in this turn. For backups at regular times the owner sets scheduled backups in Settings. Restoring a backup is the owner's job.",
      params: { reason: { type: "string", optional: true, description: "Why, in one line. It goes in the office log." } },
      async run(args) {
        const r = backupRequest(store);
        if (r.at) return { text: `A backup is already asked for (by ${store.employee(r.by ?? "")?.name ?? "someone"}, ${r.at}). It is made when the floor is quiet.` };
        const since = Date.now() - (Date.parse(r.lastAt ?? "") || 0);
        if (since < BACKUP_GAP_MS) return { text: `Not asked. The last backup asked for with this tool was ${Math.round(since / 60_000)} minutes ago; the next can be asked for in ${Math.ceil((BACKUP_GAP_MS - since) / 60_000)} minutes. See it with backup_list.`, isError: true };
        const reason = String(args.reason ?? "").trim().slice(0, 300);
        writeJson(backupRequestFile(store), { ...r, by: emp.id, at: nowIso(), reason });
        store.log("backup-requested", { by: emp.id, reason });
        return { text: "Asked. The office makes the backup once your turn has ended and the floor is quiet (at the latest in about fifteen minutes) and then tells you the file name. End your turn; do not wait." };
      },
    },
    {
      name: "backup_list",
      description: "List the backup files the office holds, newest first, with size and time.",
      params: {},
      async run() {
        const dir = store.p("backups");
        let rows: { n: string; bytes: number; t: number }[] = [];
        try { rows = fs.readdirSync(dir).filter((n) => n.endsWith(".tar.gz")).map((n) => { const st = fs.statSync(`${dir}/${n}`); return { n, bytes: st.size, t: st.mtimeMs }; }); } catch { /* none yet */ }
        rows.sort((a, b) => b.t - a.t);
        const pending = backupRequest(store).at ? "\nOne backup is asked for and not made yet." : "";
        if (!rows.length) return { text: `No backups yet.${pending}` };
        return { text: `Backups are in ${dir}:\n${rows.slice(0, 30).map((r) => `${r.n}  ${size(r.bytes)}  ${new Date(r.t).toISOString()}`).join("\n")}${pending}` };
      },
    },
  ];
}
