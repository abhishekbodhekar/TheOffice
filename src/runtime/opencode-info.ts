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

export interface InfoOptions {
  servers: OpenCodeServers;
  /** The office's claude-home; opencode-home is beside it. */
  configDir: () => string;
  /** How long an answer is kept before OpenCode is asked again. Default: one minute. */
  keepMs?: number;
}

export class OpenCodeInfo {
  private last: { at: number; status: OpenCodeStatus } | null = null;
  private asking: Promise<OpenCodeStatus> | null = null;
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
    const p = this.ask()
      .then((s) => { this.last = { at: Date.now(), status: s }; return s; })
      .finally(() => { if (this.asking === p) this.asking = null; });
    this.asking = p;
    return p;
  }

  /** Wait for an ask under way, and make sure its server is gone. */
  async close(): Promise<void> {
    await this.asking?.catch(() => {});
    await this.o.servers.stop(INFO_ID);
  }

  private async ask(): Promise<OpenCodeStatus> {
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
    if (!bin) return status;
    const p = opencodePaths(home, INFO_ID);
    try {
      makeHome(p);
      status.version = await versionOf(bin, versionEnv(p));
    } catch (e) {
      return { ...status, problem: `OpenCode did not say its version: ${msg(e)}` };
    }
    if (status.version !== OPENCODE_TESTED) {
      return { ...status, problem: `OpenCode ${status.version} is installed; the office was built and tried with ${OPENCODE_TESTED} only, and starts no other. Install that one: npm i -g opencode-ai@${OPENCODE_TESTED}` };
    }
    try {
      const cwd = path.join(p.employeeDir, "work");
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const server = await this.o.servers.start({ employeeId: INFO_ID, cwd, configDir, model: "", bare: true });
      try {
        const res = await ocRequest(`${server.url}/config/providers`, { headers: { authorization: authHeader(server.password) }, signal: AbortSignal.timeout(30_000) });
        const text = await bodyText(res);
        if (res.statusCode !== 200) throw new Error(`its server answered ${res.statusCode}`);
        return { ...status, ...providersOf(JSON.parse(text)) };
      } finally {
        await this.o.servers.stop(INFO_ID);
      }
    } catch (e) {
      return { ...status, problem: `OpenCode could not be asked for its providers: ${msg(e)}` };
    }
  }
}

const msg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);
