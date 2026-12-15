// What the browser shows about the office's Codex: is it installed, can its sandbox run, is the office logged in,
// and which models it offers. Each answer comes from a short `codex app-server` of its own, never from a turn.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { CodexRpc } from "./codex-rpc.ts";
import { CODEX_TESTED, codexBin, sandboxProblem } from "./codex-home.ts";

export interface CodexStatus {
  installed: boolean;
  version: string | null;
  /** The version the office was tested with. */
  tested: string;
  /** Why Codex's sandbox cannot run here, or null. */
  sandbox: string | null;
  loggedIn: boolean;
  /** The ChatGPT plan, when logged in with ChatGPT. The login's email is never shown. */
  plan: string | null;
  /** What the owner runs once to log the office in. */
  loginCommand: string;
  /** Codex could not be asked. */
  problem: string | null;
}

export interface CodexModel { model: string; name: string; description: string; isDefault: boolean }

/** Ask a short-lived `codex app-server` on the office's codex-home, then stop it. */
async function withCodex<T>(bin: string, home: string, ask: (rpc: CodexRpc) => Promise<T>): Promise<T> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = { CODEX_HOME: home };
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR", "USER"]) if (process.env[k]) env[k] = process.env[k]!;
  const child = spawn(bin, ["app-server"], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const rpc = new CodexRpc(child);
  try {
    await rpc.request("initialize", { clientInfo: { name: "the-office", version: "1" }, capabilities: { experimentalApi: true } }, 20_000);
    rpc.notify("initialized");
    return await ask(rpc);
  } finally {
    try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
  }
}

export async function codexStatus(home: string, bin: string | null = codexBin(), sandbox: () => string | null = () => sandboxProblem()): Promise<CodexStatus> {
  const loginCommand = `CODEX_HOME=${home} ${bin ?? "codex"} login --device-auth`;
  const out: CodexStatus = { installed: !!bin, version: null, tested: CODEX_TESTED, sandbox: null, loggedIn: false, plan: null, loginCommand, problem: null };
  if (!bin) return out;
  const v = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 });
  out.version = /(\d+\.\d+[\w.-]*)/.exec(v.stdout ?? "")?.[1] ?? null;
  out.sandbox = sandbox();
  try {
    const r = await withCodex(bin, home, (rpc) => rpc.request("account/read", {}, 20_000));
    out.loggedIn = !!r?.account;
    out.plan = r?.account?.type === "chatgpt" ? String(r.account.planType ?? "") || null : null;
  } catch (e) {
    out.problem = String((e as Error)?.message ?? e).slice(0, 300);
  }
  return out;
}

const cache = new Map<string, { at: number; models: CodexModel[] }>();
const KEEP_MS = 10 * 60_000;

/** The models Codex offers for the picker, its default first. Kept for ten minutes. */
export async function codexModels(home: string, bin: string | null = codexBin(), now = Date.now()): Promise<CodexModel[]> {
  if (!bin) return [];
  const had = cache.get(`${bin}\n${home}`);
  if (had && now - had.at < KEEP_MS) return had.models;
  const r = await withCodex(bin, home, (rpc) => rpc.request("model/list", {}, 20_000));
  const models: CodexModel[] = (Array.isArray(r?.data) ? r.data : [])
    .filter((m: any) => !m?.hidden && typeof m?.model === "string")
    .map((m: any) => ({ model: m.model, name: String(m.displayName || m.model), description: String(m.description ?? ""), isDefault: !!m.isDefault }))
    .sort((a: CodexModel, b: CodexModel) => Number(b.isDefault) - Number(a.isDefault));
  cache.set(`${bin}\n${home}`, { at: now, models });
  return models;
}
