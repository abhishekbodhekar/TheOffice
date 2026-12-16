// The office's own Codex folder (CODEX_HOME, `codex-home` in the data folder): its login, its settings, its
// conversations. The settings file is the office's: it holds the office's hooks (the file boundaries) and the
// office's tool server, and it is written again on every server start.
//
// Codex runs a hook only when it is trusted. A hook given on the command line or with a thread is never trusted;
// one in CODEX_HOME's config.toml is trusted when `[hooks.state."<key>"] trusted_hash` names its hash. The office
// asks Codex for the hash of its own hooks (hooks/list), checks the command is the one it wrote, and writes the hash.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexRpc } from "./codex-rpc.ts";

/** The Codex version the office was built and tested with. Others may work; the app-server protocol still changes. */
export const CODEX_TESTED = "0.177";

/** Where the `codex` program is: OFFICE_CODEX, else the PATH, else the usual user and system folders. */
export function codexBin(): string | null {
  const own = process.env.OFFICE_CODEX;
  if (own) return fs.existsSync(own) ? own : null;
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, "codex");
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* not here */ }
  }
  return null;
}

export const isLoggedIn = (home: string) => fs.existsSync(path.join(home, "auth.json"));

/** A string in TOML: the same escapes as JSON for what the office writes (paths, commands). */
const q = (s: string) => JSON.stringify(s);

/** The commands of the office's hooks. Their text is what Codex hashes, so it must not change between runs. */
export function hookCommand(node: string, client: string): string {
  return `${shellWord(node)} ${shellWord(client)} hook wait`;
}
function shellWord(s: string): string {
  return /^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The office's part of config.toml, without the trust lines. */
export function officeConfig(node: string, client: string): string {
  return [
    "# Written by The Office on every server start: changes made here are replaced.",
    "# The hook is the office's file boundary; the tool server is the office's tools (mail, tasks and the rest).",
    "",
    "# Codex's own web search is off: an employee reaches the web through its shell and the office's tools, as a Claude one does.",
    'web_search = "disabled"',
    "# No update prompt at startup: on Enter it would run `npm install -g` from a terminal the owner is watching.",
    "check_for_update_on_startup = false",
    "",
    "[[hooks.PreToolUse]]",
    'matcher = "*"',
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    `command = ${q(hookCommand(node, client))}`,
    "timeout = 86400", // a question to the owner may wait a long time
    "",
    "[mcp_servers.office]",
    `command = ${q(node)}`,
    `args = [${q(client)}, "mcp"]`,
    'env_vars = ["OFFICE_BRIDGE_URL", "OFFICE_EMPLOYEE", "OFFICE_BRIDGE_KEY"]',
    'default_tools_approval_mode = "approve"',
    "tool_timeout_sec = 3600",
    "",
  ].join("\n");
}

interface HookInfo { key: string; command?: string; currentHash: string; trustStatus: string; sourcePath?: string }

async function listHooks(bin: string, home: string, env: Record<string, string>): Promise<HookInfo[]> {
  const child = spawn(bin, ["app-server"], { cwd: home, env: { ...env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"] });
  const rpc = new CodexRpc(child);
  try {
    await rpc.request("initialize", { clientInfo: { name: "the-office", version: "1" }, capabilities: { experimentalApi: true } }, 30_000);
    rpc.notify("initialized");
    const r = await rpc.request("hooks/list", { cwds: [home] }, 30_000);
    return (r?.data?.[0]?.hooks ?? []) as HookInfo[];
  } finally {
    child.kill();
  }
}

/**
 * Write the office's settings into Codex's folder and have Codex trust the office's hooks. Throws when Codex does
 * not take them: a Codex employee must never run without the office's file boundary.
 */
export async function prepareCodexHome(home: string, bin: string, node: string, client: string, env: Record<string, string>): Promise<void> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, "config.toml");
  const base = officeConfig(node, client);
  const want = hookCommand(node, client);
  // Trust lines written before for these same hooks are kept; anything else in the file is not.
  const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const keptTrust = old.startsWith(base) ? old.slice(base.length) : "";
  if (old !== base + keptTrust || !old) fs.writeFileSync(file, base + keptTrust, { mode: 0o600 });

  const mine = (h: HookInfo) => path.resolve(h.sourcePath ?? h.key.split(":")[0] ?? "") === path.resolve(file);
  let hooks = (await listHooks(bin, home, env)).filter(mine);
  const strange = hooks.find((h) => h.command !== undefined && h.command !== want);
  if (strange) throw new Error(`Codex reads a hook the office did not write: ${strange.command}`);
  const toTrust = hooks.filter((h) => h.trustStatus !== "trusted" && h.trustStatus !== "managed");
  if (toTrust.length) {
    const lines = toTrust.map((h) => `\n[hooks.state.${q(h.key)}]\ntrusted_hash = ${q(h.currentHash)}\n`).join("");
    fs.writeFileSync(file, base + lines, { mode: 0o600 }); // trust lines for older hooks are dropped
    hooks = (await listHooks(bin, home, env)).filter(mine);
  }
  if (!hooks.length) throw new Error("Codex did not load the office's hooks from its settings file");
  const untrusted = hooks.filter((h) => h.trustStatus !== "trusted" && h.trustStatus !== "managed");
  if (untrusted.length) throw new Error(`Codex does not trust the office's hooks (${untrusted.map((h) => h.trustStatus).join(", ")})`);
}

/**
 * What stops Codex's sandbox from working on this machine, or null. On Linux Codex needs bubblewrap: the copy it
 * carries is refused by Ubuntu's AppArmor rules, so the office wants the system's. A Codex employee never runs
 * without its sandbox, since a command it cannot sandbox becomes a request to run unsandboxed.
 */
export function sandboxProblem(platform: string = process.platform, find: (name: string) => boolean = onPath): string | null {
  if (platform !== "linux") return null;
  return find("bwrap") ? null : "Codex's sandbox needs bubblewrap, and it is not installed. The owner installs it (on Ubuntu: sudo apt install bubblewrap).";
}
function onPath(name: string): boolean {
  for (const d of [...(process.env.PATH ?? "").split(path.delimiter), "/usr/bin", "/usr/local/bin"]) {
    if (!d) continue;
    try { fs.accessSync(path.join(d, name), fs.constants.X_OK); return true; } catch { /* not here */ }
  }
  return false;
}
