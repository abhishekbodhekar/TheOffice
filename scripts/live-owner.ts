// A stand-in owner for the live checks: allows every permission question except those a check wants to answer itself.
import type { Store } from "../src/store/store.ts";
import { answerPermission } from "../src/engine/permissions.ts";

export function standInOwner(store: Store, except: RegExp | null = null): string[] {
  const allowed: string[] = [];
  setInterval(() => {
    for (const p of store.permissionRequests()) {
      if (p.status !== "open" || (except && except.test(p.input))) continue;
      try { answerPermission(store, p.id, true); allowed.push(`${p.tool} ${p.rule}`); } catch { /* answered meanwhile */ }
    }
  }, 500).unref();
  return allowed;
}
