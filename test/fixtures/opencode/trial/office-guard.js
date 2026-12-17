// Trial guard: log every tool call, throw when the args mention FORBIDDEN.
import { appendFileSync, readFileSync } from "node:fs";
const LOG = process.env.TRIAL_GUARD_LOG;
const log = (o) => appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n");
export const OfficeGuard = async (ctx) => {
  log({ hook: "loaded", directory: ctx.directory, worktree: ctx.worktree });
  return {
    "tool.execute.before": async (input, output) => {
      const markers = readFileSync(process.env.TRIAL_GUARD_MARKERS, "utf8").split("\n").filter(Boolean);
      const json = JSON.stringify(output.args ?? {});
      const hit = markers.some((m) => json.includes(m));
      log({ hook: "tool.execute.before", input, args: output.args, blocked: hit });
      if (hit) throw new Error("office boundary: FORBIDDEN path refused (trial guard)");
    },
    "shell.env": async (input, output) => {
      const before = { XDG_CONFIG_HOME: output.env.XDG_CONFIG_HOME, hasPw: Boolean(output.env.OPENCODE_SERVER_PASSWORD) };
      for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_CONFIG", "OPENCODE_DB"]) output.env[k] = "";
      output.env.OPENCODE_SERVER_PASSWORD = "";
      output.env.TRIAL_SHELL_ENV = "ran";
      log({ hook: "shell.env", input, before });
    },
  };
};
