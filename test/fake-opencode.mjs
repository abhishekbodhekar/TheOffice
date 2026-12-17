#!/usr/bin/env node
// A stand-in for `opencode serve`, for tests. What it prints and answers is taken from the real OpenCode 1.19.6's
// recordings in test/fixtures/opencode/: the "listening on" line (serve-stdout.txt) and the health check
// (global-health.json); every route wants the password as the real server does (user "opencode"), else 401.
// Its opencode-home is the folder above XDG_CONFIG_HOME. How it behaves is read from <home>/fake-opencode.json:
//   version     the version it reports (default: the recording's)
//   silent      never says where it listens
//   dieAtOnce   writes "boom" to its error output and ends at once
//   ignoreTerm  does not end on SIGTERM
// Each start appends one JSON line to <home>/fake-starts.log: its pid, working folder, arguments, the
// environment (the password only as its length), and whether the plugin package was in its config folder.
// It writes one WARN line naming its database to its error output, as OpenCode's log lines look.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "opencode");
const recorded = JSON.parse(fs.readFileSync(path.join(FIX, "global-health.json"), "utf8"));
const listening = fs.readFileSync(path.join(FIX, "serve-stdout.txt"), "utf8").trim();

if (process.argv[2] === "--version") { console.log(recorded.version); process.exit(0); }
if (process.argv[2] !== "serve") { console.error(`fake opencode: only serve, not ${process.argv.slice(2).join(" ")}`); process.exit(2); }

const env = process.env;
const home = path.dirname(env.XDG_CONFIG_HOME ?? ".");
let how = {};
try { how = JSON.parse(fs.readFileSync(path.join(home, "fake-opencode.json"), "utf8")); } catch { /* defaults */ }

const shown = {};
for (const [k, v] of Object.entries(env)) shown[k] = k === "OPENCODE_SERVER_PASSWORD" ? `<${v.length} chars>` : v;
const plugin = path.join(env.XDG_CONFIG_HOME ?? "", "opencode", "node_modules", "@opencode-ai", "plugin", "package.json");
fs.appendFileSync(path.join(home, "fake-starts.log"), `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), env: shown, plugin: fs.existsSync(plugin) })}\n`);
process.stderr.write(`timestamp=${new Date().toISOString()} level=WARN run=fake message="fake opencode started" db=${env.OPENCODE_DB}\n`);

if (how.dieAtOnce) { process.stderr.write("boom\n"); process.exit(3); }
process.on("SIGTERM", () => { if (!how.ignoreTerm) process.exit(0); });

const password = env.OPENCODE_SERVER_PASSWORD ?? "";
const want = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const server = http.createServer((req, res) => {
  if (!password || req.headers.authorization !== want) { res.writeHead(401, { "www-authenticate": "Basic" }); res.end("Unauthorized"); return; }
  if (req.url === "/global/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...recorded, version: how.version ?? recorded.version }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(0, "127.0.0.1", () => {
  if (how.silent) return;
  console.log(listening.replace(/:\d+$/, `:${server.address().port}`));
});
