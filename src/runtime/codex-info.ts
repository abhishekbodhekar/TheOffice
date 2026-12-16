// What the browser shows about the office's Codex: is it installed, can its sandbox run, is the office logged in,
// and which models it offers. Each answer comes from a short `codex app-server` of its own, never from a turn.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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

/** Start a `codex app-server` on the office's codex-home, with only the environment it needs. */
async function openCodex(bin: string, home: string): Promise<{ rpc: CodexRpc; stop: () => void; child: ChildProcess }> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = { CODEX_HOME: home };
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR", "USER"]) if (process.env[k]) env[k] = process.env[k]!;
  const child = spawn(bin, ["app-server"], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const rpc = new CodexRpc(child);
  const stop = () => { try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } };
  try {
    await rpc.request("initialize", { clientInfo: { name: "the-office", version: "1" }, capabilities: { experimentalApi: true } }, 20_000);
    rpc.notify("initialized");
  } catch (e) { stop(); throw e; }
  return { rpc, stop, child };
}

/** Ask a short-lived `codex app-server` on the office's codex-home, then stop it. */
async function withCodex<T>(bin: string, home: string, ask: (rpc: CodexRpc) => Promise<T>): Promise<T> {
  const { rpc, stop } = await openCodex(bin, home);
  try { return await ask(rpc); } finally { stop(); }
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

/** Log the office out of Codex. */
export async function codexLogout(home: string, bin: string | null = codexBin()): Promise<void> {
  if (!bin) throw new Error("Codex is not installed");
  await withCodex(bin, home, (rpc) => rpc.request("account/logout", undefined, 20_000));
  cache.clear();
}

export interface CodexLoginView {
  /** waiting: the owner is to open the link and enter the code. */
  state: "idle" | "waiting" | "done" | "failed";
  url: string | null;
  code: string | null;
  /** When the code stops working. */
  until: string | null;
  error: string | null;
}

/** How long a sign-in code is kept open. OpenAI's codes last about fifteen minutes. */
const LOGIN_MS = 15 * 60_000;

/**
 * The owner's sign-in from the browser, by a one-time code: Codex gives a link and a code, the owner signs in
 * to ChatGPT on any device and enters it, and Codex saves the login in the office's codex-home. One at a time.
 */
export class CodexLogin {
  private view: CodexLoginView = { state: "idle", url: null, code: null, until: null, error: null };
  private open: { rpc: CodexRpc; stop: () => void; loginId: string; timer: NodeJS.Timeout } | null = null;
  private starting: Promise<CodexLoginView> | null = null;

  private readonly home: () => string;
  private readonly bin: () => string | null;
  private readonly ms: number;

  constructor(home: () => string, bin: () => string | null = codexBin, ms = LOGIN_MS) {
    this.home = home;
    this.bin = bin;
    this.ms = ms;
  }

  get(): CodexLoginView { return { ...this.view }; }

  /** Start a sign-in, or give the one already waiting. */
  start(): Promise<CodexLoginView> {
    if (this.view.state === "waiting") return Promise.resolve(this.get());
    this.starting ??= this.begin().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async begin(): Promise<CodexLoginView> {
    const bin = this.bin();
    if (!bin) throw new Error("Codex is not installed on the server's machine");
    const { rpc, stop, child } = await openCodex(bin, this.home());
    let r: any;
    try {
      r = await rpc.request("account/login/start", { type: "chatgptDeviceCode" }, 30_000);
    } catch (e) { stop(); throw e; }
    const url = String(r?.verificationUrl ?? "");
    if (!r?.loginId || !r?.userCode || !/^https:\/\//.test(url)) { stop(); throw new Error("Codex did not give a sign-in code"); }
    const loginId = String(r.loginId);
    const timer = setTimeout(() => void this.cancel("The code ran out before it was entered. Start again."), this.ms);
    timer.unref?.();
    this.open = { rpc, stop, loginId, timer };
    this.view = { state: "waiting", url, code: String(r.userCode), until: new Date(Date.now() + this.ms).toISOString(), error: null };
    rpc.onNotify = (method, p) => {
      if (method !== "account/login/completed" || (p?.loginId && p.loginId !== loginId)) return;
      this.finish(p?.success ? null : String(p?.error ?? "The sign-in did not complete."));
    };
    child.on("exit", () => { if (this.open?.loginId === loginId) this.finish("Codex stopped before the sign-in completed."); });
    return this.get();
  }

  /** Stop a waiting sign-in. */
  async cancel(why = "Cancelled."): Promise<CodexLoginView> {
    const o = this.open;
    if (!o) return this.get();
    try { await o.rpc.request("account/login/cancel", { loginId: o.loginId }, 10_000); } catch { /* it is stopped below anyway */ }
    this.finish(why);
    return this.get();
  }

  private finish(error: string | null): void {
    const o = this.open;
    if (!o) return;
    this.open = null;
    clearTimeout(o.timer);
    o.stop();
    cache.clear();
    this.view = { state: error ? "failed" : "done", url: null, code: null, until: null, error };
  }

  /** Stop any waiting sign-in (the server is closing). */
  close(): void { if (this.open) this.finish("The office stopped."); }
}
