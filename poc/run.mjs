// Proof-of-concept runner: one turn against a workspace, new or resumed.
// usage: node run.mjs <dataRoot> <workspaceName> "<prompt>" [sessionId]
import { query } from "@anthropic-ai/claude-agent-sdk";
import path from "node:path";
import fs from "node:fs";

const [dataRoot, wsName, prompt, resume] = process.argv.slice(2);
const root = path.resolve(dataRoot);
const cwd = path.join(root, "workspaces", wsName);
fs.mkdirSync(cwd, { recursive: true });

// Keep only a clean environment: drop the parent Claude Code session's variables.
const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (k !== "CLAUDE_CODE_OAUTH_TOKEN" && /^(CLAUDE|ANTHROPIC|MD_|HIVE_|AGENT_)/.test(k)) continue;
  env[k] = v;
}
if (process.env.POC_CONFIG_DIR !== "default") {
  env.CLAUDE_CONFIG_DIR = path.join(root, "claude-home");
  env.CLAUDE_CODE_PROJECT_DIR_NAME = wsName; // stable transcript folder name, not path-derived
}

const out = { sessionId: null, apiKeySource: null, model: null, result: null, cost: null, error: null };
try {
  for await (const m of query({
    prompt,
    options: {
      cwd,
      env,
      model: "haiku",
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Write", "Edit"],
      settingSources: [],
      ...(resume ? { resume } : {}),
    },
  })) {
    if (m.type === "system" && m.subtype === "init") {
      out.sessionId = m.session_id;
      out.apiKeySource = m.apiKeySource;
      out.model = m.model;
    }
    if (m.type === "result") {
      out.sessionId = m.session_id;
      out.result = m.subtype === "success" ? m.result : m.subtype;
      out.cost = m.total_cost_usd;
    }
  }
} catch (e) {
  out.error = String(e?.message ?? e).slice(0, 600);
}
console.log(JSON.stringify(out, null, 2));
