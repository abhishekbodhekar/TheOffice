// The only file that calls the Claude Agent SDK.
import { spawn } from "node:child_process";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OfficeTool, Runtime, RuntimeEvent, TurnOutcome, TurnRequest } from "./types.ts";

/** True when the office runs as root (a server set up without its own user). */
const AS_ROOT = process.getuid?.() === 0;

/** Turn the office's own tool descriptions into an in-process tool server for the SDK. */
function toolServer(tools: OfficeTool[]) {
  return createSdkMcpServer({
    name: "office",
    version: "1",
    alwaysLoad: true,
    tools: tools.map((t) => {
      const shape: Record<string, z.ZodType> = {};
      for (const [k, p] of Object.entries(t.params)) {
        let f: z.ZodType = p.enum ? z.enum(p.enum as [string, ...string[]]) : p.type === "number" ? z.number() : p.type === "boolean" ? z.boolean() : z.string();
        f = f.describe(p.description);
        shape[k] = p.optional ? f.optional() : f;
      }
      return tool(t.name, t.description, shape, async (args) => {
        try {
          const r = await t.run(args as Record<string, unknown>);
          return { content: [{ type: "text" as const, text: r.text }], isError: Boolean(r.isError) };
        } catch (e) {
          return { content: [{ type: "text" as const, text: `The office tool failed: ${String((e as Error)?.message ?? e)}` }], isError: true };
        }
      });
    }),
  });
}

/** Variables from the server's own shell that a session may see. Nothing else is passed on. */
export const PASS_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ", "SSH_AUTH_SOCK",
  // Network settings of the machine: without these a server behind a proxy cannot reach Claude.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];

/** The office's own commands for employees (office-secret), found on a session's PATH. */
const BIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");

/** What a session's environment starts as: the few passed-on variables, and what the office's own commands need. */
export function sessionEnv(employeeId: string, configDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k]!;
  env.PATH = [BIN_DIR, env.PATH].filter(Boolean).join(path.delimiter);
  env.OFFICE_DATA = path.dirname(configDir); // Claude Code's folder is inside the data folder
  env.OFFICE_EMPLOYEE = employeeId;
  return env;
}

export function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((b: any) => {
      if (b?.type === "text") return b.text as string;
      if (b?.type === "image") return "[image]";
      if (b?.type === "document") return "[document]";
      return `[${b?.type ?? "block"}]`;
    })
    .join("\n");
}

export class ClaudeRuntime implements Runtime {
  async runTurn(req: TurnRequest, emit: (e: RuntimeEvent) => void): Promise<TurnOutcome> {
    const out: TurnOutcome = {
      ok: false, sessionId: req.resume, result: "", error: null, costUsd: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: null,
    };
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) {
      out.error = "The Claude login token is not set (CLAUDE_CODE_OAUTH_TOKEN).";
      return out;
    }
    const env = sessionEnv(req.employeeId, req.configDir);
    env.CLAUDE_CODE_OAUTH_TOKEN = token;
    env.CLAUDE_CONFIG_DIR = req.configDir;
    env.CLAUDE_CODE_PROJECT_DIR_NAME = req.employeeId; // fixed transcript folder, not made from the path
    env.CLAUDE_AGENT_SDK_CLIENT_APP = "the-office/0.1";

    const abort = new AbortController();
    const onAbort = () => abort.abort();
    if (req.signal.aborted) abort.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    let stderrTail = "";
    const counted = new Set<string>();

    try {
      const stream = query({
        prompt: req.prompt,
        options: {
          cwd: req.cwd,
          env,
          model: req.model,
          // The owner chooses the level in Settings. "all" is Claude Code's bypass mode: nothing is asked.
          // Claude Code refuses that mode when run by root: there the office answers every question itself, with yes.
          ...(req.permissions === "all" && !AS_ROOT ? { permissionMode: "bypassPermissions" as const, allowDangerouslySkipPermissions: true }
            : { permissionMode: req.permissions === "auto" ? "auto" as const : "acceptEdits" as const }),
          allowedTools: req.allowedTools,
          // "user" is the office's own Claude Code folder, where its skills are. The project's own settings are not read.
          settingSources: ["user"],
          disallowedTools: req.skillsOff.map((n) => `Skill(${n})`),
          systemPrompt: { type: "preset", preset: "claude_code", append: req.standing },
          abortController: abort,
          stderr: (d: string) => { stderrTail = (stderrTail + d).slice(-2000); },
          ...(req.resume ? { resume: req.resume } : {}),
          ...(req.tools.length || Object.keys(req.servers).length
            ? { mcpServers: { ...(req.servers as Record<string, any>), ...(req.tools.length ? { office: toolServer(req.tools) } : {}) } } : {}),
          additionalDirectories: req.extraDirs,
          // The office's file boundaries, before every call and at every permission level.
          hooks: {
            PreToolUse: [{
              hooks: [async (input: any) => {
                const v = req.checkTool?.(String(input?.tool_name ?? ""), (input?.tool_input ?? {}) as Record<string, unknown>);
                return v ? { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: v.decision, permissionDecisionReason: v.reason } } : {};
              }],
            }],
          },
          // What the rules (or, in "auto", the classifier) do not settle goes to the owner.
          canUseTool: async (toolName, input, o) => {
            const d = await req.askPermission(toolName, input, o.signal);
            return d.allow ? { behavior: "allow" as const, updatedInput: input, ...(d.mode ? { updatedPermissions: [{ type: "setMode" as const, mode: d.mode, destination: "session" as const }] } : {}) } : { behavior: "deny" as const, message: d.message };
          },
          // Own process group, so a later server run can stop a leftover child and all it started.
          spawnClaudeCodeProcess: (o) => {
            const child = spawn(o.command, o.args, {
              cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal,
              stdio: ["pipe", "pipe", "pipe"], detached: true,
            });
            child.stderr?.on("data", (d) => { stderrTail = (stderrTail + String(d)).slice(-2000); });
            if (child.pid) emit({ type: "spawned", pid: child.pid });
            return child as any;
          },
        },
      });

      for await (const m of stream as AsyncIterable<any>) {
        if (m.type === "system" && m.subtype === "init") {
          out.sessionId = m.session_id;
          emit({ type: "session", sessionId: m.session_id, model: m.model, login: m.apiKeySource ?? "unknown" });
        } else if (m.type === "assistant" && m.parent_tool_use_id == null) {
          const u = m.message?.usage;
          if (u) {
            out.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
            if (u.output_tokens) emit({ type: "usage", outputTokens: u.output_tokens });
            // Kept as a running sum, so a turn that is cut still counts; the final result replaces it.
            const mid = String(m.message?.id ?? "");
            if (!counted.has(mid)) {
              counted.add(mid);
              out.usage.input += u.input_tokens ?? 0; out.usage.output += u.output_tokens ?? 0;
              out.usage.cacheRead += u.cache_read_input_tokens ?? 0; out.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
            }
          }
          if (m.error === "rate_limit") out.limited ??= { resetsAt: null };
          for (const b of m.message?.content ?? []) {
            if (b.type === "text" && b.text) emit({ type: "text", text: b.text });
            else if (b.type === "tool_use") emit({ type: "tool_use", id: b.id, name: b.name, input: b.input });
          }
          if (m.error) out.error = `model error: ${m.error}`;
        } else if (m.type === "user" && m.parent_tool_use_id == null && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b.type === "tool_result") {
              emit({ type: "tool_result", id: b.tool_use_id, content: blockText(b.content), isError: Boolean(b.is_error) });
            }
          }
        } else if (m.type === "rate_limit_event") {
          const info = m.rate_limit_info ?? {};
          // With extra usage switched on, "rejected" arrives while turns still complete: that is not a reached limit.
          const reached = info.status === "rejected" && !info.isUsingOverage;
          // The SDK gives the reset time in seconds since 1970.
          const resetsAt = typeof info.resetsAt === "number" ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt) : null;
          if (reached) out.limited = { resetsAt };
          if (reached || info.status === "allowed_warning") emit({ type: "limit", reached, resetsAt, kind: info.rateLimitType ?? null });
        } else if (m.type === "system" && m.subtype === "compact_boundary") {
          const c = m.compact_metadata ?? {};
          if (typeof c.post_tokens === "number") out.contextTokens = c.post_tokens;
          emit({ type: "compacted", preTokens: c.pre_tokens ?? 0, postTokens: c.post_tokens ?? null });
        } else if (m.type === "result") {
          out.sessionId = m.session_id ?? out.sessionId;
          out.costUsd = m.total_cost_usd ?? 0;
          const u = m.usage ?? {};
          out.usage = {
            input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
            cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
          };
          if (m.subtype === "success" && !m.is_error) {
            out.ok = true;
            delete out.limited; // the turn finished, so no limit stopped it
            out.result = m.result ?? "";
            out.error = null;
          } else {
            out.error = out.error ?? `turn ended with ${m.subtype}${m.result ? `: ${m.result}` : ""}`;
          }
        }
      }
      if (!out.ok && !out.error) out.error = "the session ended without a result";
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 600);
      out.ok = false;
      out.error = stderrTail ? `${msg}\n${stderrTail.slice(-600)}` : msg;
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
    return out;
  }
}
