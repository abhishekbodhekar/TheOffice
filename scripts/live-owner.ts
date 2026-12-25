// A stand-in owner for the live checks: allows every permission question except those a check wants to answer itself.
import type { Store } from "../src/store/store.ts";
import { answerPermission } from "../src/engine/permissions.ts";

// The live checks' token. An office secret cannot be named CLAUDE_CODE_OAUTH_TOKEN (the office keeps that name for
// itself), so a check run from inside an office takes it as LIVE_CLAUDE_TOKEN and hands it on under the name Claude
// reads. Every live script imports this file, so this runs before any of them starts a server.
if (process.env.LIVE_CLAUDE_TOKEN) process.env.CLAUDE_CODE_OAUTH_TOKEN = process.env.LIVE_CLAUDE_TOKEN;
// The checks' throwaway offices have no Claude login of their own, only the token. So, unless the run says
// otherwise: a hire runs as SDK (as when these checks were written; a script that wants a terminal says so), and an
// employee set to run as a terminal is given the token too.
process.env.OFFICE_DEFAULT_RUNTIME ??= "sdk";
process.env.OFFICE_TERMINAL_TOKEN ??= "1";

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
