// The office's guard inside an OpenCode employee's server (step 4 of docs/opencode-plan.md). The office writes this
// file to opencode-home/config/opencode/plugins/office-guard.js on every start of a server; OpenCode loads it from
// there even with project config off, and runs it under Bun. Plain JavaScript with no imports.
//   - Before every tool call (the employee's own and its subagents'), the call goes to the office, which judges it
//     as the employee whose server this is: the employee and its key come from the server's environment, never from
//     the session. Only the office's plain yes lets the call run; anything else, or no answer, refuses it
//     (fail-closed). The thrown message is what the model sees as the tool's error.
//   - Before every shell command, the server's folders, its password and the way to the office are set to "" in the
//     command's environment (setting works; deleting a key does not, docs/opencode-trial.md "shell.env").
//   - While loading it says hello, so the office knows the guard is in place before it sends a turn.
// Two rules of OpenCode 1.19.6 this file keeps: every export must be a plugin function (anything else makes OpenCode
// drop the whole file), and loading must never throw (OpenCode drops a plugin that does, hooks and all).

export const OfficeGuard = async () => {
  const base = process.env.OFFICE_BRIDGE_URL ?? "";
  const employee = process.env.OFFICE_EMPLOYEE ?? "";
  const key = process.env.OFFICE_BRIDGE_KEY ?? "";
  const blank = [
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
    "OPENCODE_CONFIG", "OPENCODE_DB", "OPENCODE_SERVER_PASSWORD", "OFFICE_BRIDGE_URL", "OFFICE_BRIDGE_KEY",
  ];
  const unreachable = "The office could not be reached to check this call, so it did not run. Wait a moment and try again.";

  /** One call to the office. Throws on anything but a 200 with JSON. `ms` 0: wait as long as the office takes (the owner may be asked). */
  const post = async (route, body, ms) => {
    const res = await fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-office-employee": employee, "x-office-key": key },
      body: JSON.stringify(body),
      ...(ms ? { signal: AbortSignal.timeout(ms) } : { timeout: false }),
    });
    if (res.status !== 200) throw new Error(`the office answered ${res.status}`);
    return await res.json();
  };

  try { await post("/hello", { guard: "office-guard" }, 5_000); } catch { /* no hello: the office sends this server no turn */ }

  return {
    "tool.execute.before": async (input, output) => {
      let answer;
      try {
        answer = await post("/hook", { tool: String(input?.tool ?? ""), args: output?.args ?? {}, callID: String(input?.callID ?? "") }, 0);
      } catch {
        throw new Error(unreachable);
      }
      if (answer && answer.allow === true) return;
      throw new Error(typeof answer?.message === "string" && answer.message ? answer.message : "The office did not allow this call.");
    },
    "shell.env": async (_input, output) => {
      if (!output.env || typeof output.env !== "object") output.env = {};
      for (const k of blank) output.env[k] = "";
    },
  };
};
