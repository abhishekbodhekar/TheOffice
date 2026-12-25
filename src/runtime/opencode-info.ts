// What the Settings page and the hire form show about the office's OpenCode (step 8 of docs/opencode-plan.md):
// whether it is installed at the version the office was tried with, which providers the office's login has, their
// models, and the model OpenCode takes when an employee names none. The owner logs in on the server's command line
// (the commands are given here); the office never handles a key.
// Providers and models come from OpenCode itself: a short-lived `opencode serve` in opencode-home, with a settings
// file that has nothing of an employee's, asked GET /config/providers and stopped at once. That answer carries each
// provider's key too, so only ids, names and models are taken from it, and it is never written down or logged.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { OPENCODE_TESTED, makeHome, opencodeHomeOf, opencodePaths, type OpenCodePaths } from "./opencode-home.ts";
import { OpenCodeServers, authHeader, bodyText, ocRequest } from "./opencode-server.ts";

/** The server the Settings page asks runs under this name; no employee id can be it (ids are made of letters, digits and "-"). */
export const INFO_ID = "_settings";

export interface OpenCodeModel { model: string; name: string }
export interface OpenCodeProvider {
  id: string; name: string; models: OpenCodeModel[];
  /** OpenCode's own free models, which it offers with no login at all (provider "opencode" with no key; seen on 1.19.6). */
  free: boolean;
}

export interface OpenCodeStatus {
  installed: boolean;
  /** What `opencode --version` says; null when it is not installed or did not say. */
  version: string | null;
  /** The version the office was built and tried with; any other is refused. */
  tested: string;
  /** A provider other than OpenCode's own free offer is connected: the office's login (or a key OpenCode found). */
  loggedIn: boolean;
  providers: OpenCodeProvider[];
  /** provider/model, as an employee's model is written; null with no login. */
  defaultModel: string | null;
  loginCommand: string;
  logoutCommand: string;
  problem: string | null;
}

/**
 * The providers and the default model in OpenCode's GET /config/providers answer: ids, names and models only (the
 * answer also holds each provider's key, which is only looked at to tell OpenCode's free offer from a login). The
 * default is the first entry of `default` from a logged-in provider, else the first entry: with a login (OpenCode Go,
 * say) an employee left on the default runs on it, not on the free models OpenCode offers beside it. The OpenCode
 * runtime takes the default from here too.
 */
export function providersOf(body: unknown): { providers: OpenCodeProvider[]; defaultModel: string | null; loggedIn: boolean } {
  const b = (body && typeof body === "object" ? body : {}) as { providers?: unknown; default?: unknown };
  const list = Array.isArray(b.providers) ? b.providers : [];
  const providers: OpenCodeProvider[] = [];
  for (const p of list as { id?: unknown; name?: unknown; models?: unknown; key?: unknown }[]) {
    if (typeof p?.id !== "string" || !p.id) continue;
    const models = p.models && typeof p.models === "object" ? Object.entries(p.models as Record<string, { name?: unknown }>) : [];
    providers.push({
      id: p.id,
      name: typeof p.name === "string" && p.name ? p.name : p.id,
      models: models
        .map(([id, m]) => ({ model: `${p.id}/${id}`, name: typeof m?.name === "string" && m.name ? m.name : id }))
        .sort((x, y) => x.name.localeCompare(y.name)),
      free: p.id === "opencode" && !p.key,
    });
  }
  const free = (id: string) => providers.find((p) => p.id === id)?.free === true;
  const defaults = (b.default && typeof b.default === "object" ? Object.entries(b.default as Record<string, unknown>) : [])
    .filter((d): d is [string, string] => !!d[0] && typeof d[1] === "string" && !!d[1]);
  const def = defaults.find(([id]) => !free(id)) ?? defaults[0];
  return { providers, defaultModel: def ? `${def[0]}/${def[1]}` : null, loggedIn: providers.some((p) => !p.free) };
}

/** OpenCode's folders in opencode-home and nothing of the office's server: the environment for `opencode --version`. */
function versionEnv(p: OpenCodePaths): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "USER"]) if (process.env[k]) env[k] = process.env[k]!;
  return {
    ...env,
    XDG_CONFIG_HOME: p.config, XDG_DATA_HOME: p.data, XDG_CACHE_HOME: p.cache, XDG_STATE_HOME: p.state,
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
  };
}

/** What `opencode --version` prints. Throws when it fails or says nothing like a version. */
function versionOf(bin: string, env: Record<string, string>, ms = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["--version"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (d) => { out = (out + String(d)).slice(-2000); });
    child.stderr!.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      const v = /\d+\.\d+\.\d+\S*/.exec(out)?.[0];
      if (code === 0 && v) resolve(v);
      else reject(new Error(`\`opencode --version\` ${code === 0 ? "printed no version" : `ended with ${code ?? "a signal"}`}`));
    });
  });
}

/** A provider the office can be logged in to, as Settings lists them. */
export interface OpenCodeChoice {
  id: string;
  name: string;
  /** Takes an API key, so the page can log the office in to it. */
  apiKey: boolean;
  /** Other ways OpenCode signs in to it (ChatGPT, GitHub…), which are on the command line only. */
  other: string[];
}

/** A login the page asked for is not one OpenCode can take: said to the owner as it is. */
export class OpenCodeInputError extends Error {}

/** OpenCode's providers and their sign-in methods (GET /provider and /provider/auth), OpenCode Go and OpenCode first. */
export function choicesOf(all: unknown, methods: unknown): OpenCodeChoice[] {
  const list = (Array.isArray((all as { all?: unknown })?.all) ? (all as { all: unknown[] }).all : []) as { id?: unknown; name?: unknown }[];
  const ways = (methods && typeof methods === "object" ? methods : {}) as Record<string, { type?: unknown; label?: unknown }[]>;
  const first = ["opencode-go", "opencode"];
  return list
    .filter((p): p is { id: string; name?: unknown } => typeof p?.id === "string" && /^[\w.-]+$/.test(p.id))
    .map((p) => {
      const m = Array.isArray(ways[p.id]) ? ways[p.id]! : null;
      return {
        id: p.id, name: typeof p.name === "string" && p.name ? p.name : p.id,
        apiKey: !m || m.some((x) => x?.type === "api"),
        other: (m ?? []).filter((x) => x?.type !== "api").map((x) => String(x?.label ?? "")).filter(Boolean),
      };
    })
    .sort((a, b) => {
      const ia = first.indexOf(a.id), ib = first.indexOf(b.id);
      if (ia !== ib) return (ia < 0 ? first.length : ia) - (ib < 0 ? first.length : ib);
      return a.name.localeCompare(b.name);
    });
}

export interface InfoOptions {
  servers: OpenCodeServers;
  /** The office's claude-home; opencode-home is beside it. */
  configDir: () => string;
  /** How long an answer is kept before OpenCode is asked again. Default: one minute. */
  keepMs?: number;
  /** The office's login changed (a provider logged in or out): servers already running still have the old one. */
  onLoginChanged?: () => void;
}

type Api = (method: string, route: string, body?: unknown) => Promise<{ status: number; json: unknown }>;

export class OpenCodeInfo {
  private last: { at: number; status: OpenCodeStatus } | null = null;
  private asking: Promise<OpenCodeStatus> | null = null;
  private choices: { at: number; list: OpenCodeChoice[] } | null = null;
  /** Every ask, login and logout runs on the one short-lived server, so one at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly keepMs: number;
  private readonly o: InfoOptions;

  constructor(o: InfoOptions) {
    this.o = o;
    this.keepMs = o.keepMs ?? 60_000;
  }

  /** The status: the one kept from the last minute unless `fresh`; one ask at a time, shared by every caller. */
  status(fresh = false): Promise<OpenCodeStatus> {
    if (this.asking) return this.asking;
    if (!fresh && this.last && Date.now() - this.last.at < this.keepMs) return Promise.resolve(this.last.status);
    const p = this.serial(() => this.ask())
      .then((s) => { this.last = { at: Date.now(), status: s }; return s; })
      .finally(() => { if (this.asking === p) this.asking = null; });
    this.asking = p;
    return p;
  }

  /** The providers the office can be logged in to, kept ten minutes. Throws when OpenCode cannot be asked. */
  providers(): Promise<OpenCodeChoice[]> {
    return this.serial(() => this.catalogue());
  }

  /**
   * Log the office in to a provider with an API key, through OpenCode itself (its auth.json in opencode-home). The key
   * goes from here to OpenCode only: it is never logged, kept or sent back. Returns the status asked afresh.
   */
  login(provider: string, key: string): Promise<OpenCodeStatus> {
    if (typeof key !== "string" || !/^\S{1,4096}$/.test(key)) return Promise.reject(new OpenCodeInputError("the key is empty, too long, or has spaces in it"));
    return this.serial(async () => {
      const list = await this.catalogue();
      const p = list.find((x) => x.id === provider);
      if (!p) throw new OpenCodeInputError(`OpenCode has no provider named "${String(provider).slice(0, 80)}"`);
      if (!p.apiKey) throw new OpenCodeInputError(`${p.name} signs in another way (${p.other.join(", ")}): use the command line`);
      await this.open(async (api) => {
        // OpenCode's answer is not passed on: only whether it took the login.
        const r = await api("PUT", `/auth/${encodeURIComponent(p.id)}`, { type: "api", key });
        if (r.status !== 200 || r.json !== true) throw new Error(`OpenCode did not take the login (it answered ${r.status})`);
      });
      return this.changed();
    });
  }

  /** Log the office out of a provider. Returns the status asked afresh. */
  logout(provider: string): Promise<OpenCodeStatus> {
    if (typeof provider !== "string" || !/^[\w.-]{1,100}$/.test(provider)) return Promise.reject(new OpenCodeInputError("no such provider"));
    return this.serial(async () => {
      await this.open(async (api) => {
        const r = await api("DELETE", `/auth/${encodeURIComponent(provider)}`);
        if (r.status !== 200) throw new Error(`OpenCode did not log it out (it answered ${r.status})`);
      });
      return this.changed();
    });
  }

  /** Wait for an ask under way, and make sure its server is gone. */
  async close(): Promise<void> {
    await this.chain.catch(() => {});
    await this.o.servers.stop(INFO_ID);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  /** After a login or logout: running servers are told, and the status is asked afresh. */
  private async changed(): Promise<OpenCodeStatus> {
    this.o.onLoginChanged?.();
    const st = await this.ask();
    this.last = { at: Date.now(), status: st };
    return st;
  }

  private async catalogue(): Promise<OpenCodeChoice[]> {
    if (this.choices && Date.now() - this.choices.at < 10 * 60_000) return this.choices.list;
    const list = await this.open(async (api) => {
      const all = await api("GET", "/provider");
      const methods = await api("GET", "/provider/auth");
      if (all.status !== 200) throw new Error(`OpenCode's server answered ${all.status}`);
      return choicesOf(all.json, methods.status === 200 ? methods.json : {});
    });
    this.choices = { at: Date.now(), list };
    return list;
  }

  /** Where OpenCode is, and whether it is the version the office starts: null when it may be started. */
  private async check(): Promise<{ status: OpenCodeStatus; bin: string | null; problem: string | null }> {
    const configDir = this.o.configDir();
    const home = opencodeHomeOf(configDir);
    const bin = this.o.servers.bin();
    const shown = bin ?? "opencode";
    const status: OpenCodeStatus = {
      installed: !!bin, version: null, tested: OPENCODE_TESTED, loggedIn: false, providers: [], defaultModel: null,
      loginCommand: `XDG_DATA_HOME=${path.join(home, "data")} ${shown} auth login`,
      logoutCommand: `XDG_DATA_HOME=${path.join(home, "data")} ${shown} auth logout`,
      problem: null,
    };
    if (!bin) return { status, bin, problem: "OpenCode is not installed on the server's machine" };
    const p = opencodePaths(home, INFO_ID);
    try {
      makeHome(p);
      status.version = await versionOf(bin, versionEnv(p));
    } catch (e) {
      const problem = `OpenCode did not say its version: ${msg(e)}`;
      return { status: { ...status, problem }, bin, problem };
    }
    if (status.version !== OPENCODE_TESTED) {
      const problem = `OpenCode ${status.version} is installed; the office was built and tried with ${OPENCODE_TESTED} only, and starts no other. Install that one: Settings, Engines, or office engines install opencode.`;
      return { status: { ...status, problem }, bin, problem };
    }
    return { status, bin, problem: null };
  }

  /** A short-lived OpenCode server in opencode-home, for `fn`'s calls, stopped after. Throws when it cannot be had. */
  private async open<T>(fn: (api: Api) => Promise<T>): Promise<T> {
    const c = await this.check();
    if (c.problem) throw new Error(c.problem);
    const configDir = this.o.configDir();
    const p = opencodePaths(opencodeHomeOf(configDir), INFO_ID);
    const cwd = path.join(p.employeeDir, "work");
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const server = await this.o.servers.start({ employeeId: INFO_ID, cwd, configDir, model: "", bare: true });
    const api: Api = async (method, route, body) => {
      const res = await ocRequest(`${server.url}${route}`, {
        method, headers: { authorization: authHeader(server.password), "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      });
      const text = await bodyText(res);
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: res.statusCode ?? 0, json };
    };
    try {
      return await fn(api);
    } finally {
      await this.o.servers.stop(INFO_ID);
    }
  }

  private async ask(): Promise<OpenCodeStatus> {
    const c = await this.check();
    if (!c.bin) return c.status;
    if (c.problem) return c.status;
    try {
      return await this.open(async (api) => {
        const r = await api("GET", "/config/providers");
        if (r.status !== 200) throw new Error(`its server answered ${r.status}`);
        return { ...c.status, ...providersOf(r.json) };
      });
    } catch (e) {
      return { ...c.status, problem: `OpenCode could not be asked for its providers: ${msg(e)}` };
    }
  }
}

const msg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);
