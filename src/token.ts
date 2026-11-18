// The Claude plan token (from `claude setup-token`), which employees that run as SDK need. It can come from the
// server's environment or be saved by the owner in the browser. A saved one is kept in the office's own Claude
// folder, which already holds the office's login and is never copied into a backup. It wins over the environment.
import fs from "node:fs";
import path from "node:path";
import type { Store } from "./store/store.ts";

const KEY = "CLAUDE_CODE_OAUTH_TOKEN";
/** What the server was started with, to fall back on when a saved token is removed. */
const fromEnv = process.env[KEY] ?? "";

function file(store: Store): string { return path.join(store.claudeHome(), ".office-token"); }

function saved(store: Store): string {
  try { return fs.readFileSync(file(store), "utf8").trim(); } catch { return ""; }
}

/** Put the token in force for this process: the saved one if there is one, else the environment's. */
export function loadToken(store: Store): void {
  const t = saved(store) || fromEnv;
  if (t) process.env[KEY] = t; else delete process.env[KEY];
}

export function hasToken(): boolean { return Boolean(process.env[KEY]); }

/** Where the token in force comes from. Never the token itself. */
export function tokenSource(store: Store): "saved" | "server" | "none" {
  return saved(store) ? "saved" : fromEnv ? "server" : "none";
}

export function saveToken(store: Store, token: string): void {
  const t = token.trim();
  if (!/^\S{20,}$/.test(t)) throw new Error("that does not look like a token: it is one long word with no spaces");
  fs.mkdirSync(store.claudeHome(), { recursive: true });
  fs.writeFileSync(file(store), `${t}\n`, { mode: 0o600 });
  fs.chmodSync(file(store), 0o600);
  loadToken(store);
}

export function clearToken(store: Store): void {
  fs.rmSync(file(store), { force: true });
  loadToken(store);
}
