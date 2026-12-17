# OpenCode employees: analysis and plan

Status: steps 0 (the trial) to 8 (the pages) done, and with step 5 OpenCode is switched on in the running office;
step 9 (record, backups, docs) built. How OpenCode employees work, for the owner: `docs/opencode.md`. Owner asked 17 Dec: "start building opencode integration; plan the work, with a
detailed analysis of the OpenCode agent and how it can be integrated into the office." Michael accepted the plan
on 17 Dec with conditions (m-mxr8a9naaa9e2e), written into step 0, the known limits and steps 4 and 5 below.
**Step 0, the trial, was run on 17 Dec on the owner's install: `docs/opencode-trial.md`.** Its answers are written
in below as *(trial: …)*, and the plan changed where the trial disagreed.

Everything below was read from OpenCode **1.19.6** (latest release, 17 Nov 2026): its published SDK and plugin
packages (`@opencode-ai/sdk`, `@opencode-ai/plugin`), its source at tag `v1.19.6`
(github.com/anomalyco/opencode, formerly sst/opencode) and its docs at that tag. OpenCode is **not installed**
on this machine when this plan was written. Items that were marked *(trial)* have now been tried on 1.19.6;
each says what the trial found.

## 1. What OpenCode is

An open-source (MIT) coding agent, much like Claude Code or Codex, written in TypeScript and shipped as one
compiled binary (`opencode`, installed with `npm i -g opencode-ai` or its install script). It is not tied to one
model company: it talks to some 75 providers through the AI SDK and models.dev.

**Client and server.** Running `opencode` starts a server and a terminal UI (TUI) that is only a client of that
server. Both halves can be run apart:

| Command | What it is |
|---|---|
| `opencode serve --hostname 127.0.0.1 --port N` | Headless HTTP server. OpenAPI 3.1 spec at `/doc`. Events as a server-sent stream at `/event`. |
| `opencode attach http://127.0.0.1:N --session S --dir D` | The TUI as a viewer of a running server. Typing there makes turns on the server. |
| `opencode run [--attach URL] [--format json] "..."` | One-shot, non-interactive turn. |
| `opencode acp` | The Agent Client Protocol over stdio (JSON-RPC), for editors. |

**The API surface that matters to the office** (all over HTTP, from the SDK's generated types):
- Sessions: `POST /session` (create; takes a per-session `permission` ruleset), `POST /session/:id/prompt_async`
  (send a turn, return at once), `POST /session/:id/message` (send and wait), `POST /session/:id/abort`,
  `GET /session/:id/message` (the conversation), `GET /session/status`.
- A prompt body takes `parts` (text, files), `model {providerID, modelID}`, `agent`, `system`, `tools`, and a
  caller-chosen `messageID`.
- Questions: `GET /permission`, `POST /permission/:requestID/reply {reply: once|always|reject, message?}`.
- Logins: `GET /provider/auth` (methods), `POST /provider/:id/oauth/authorize` and `/oauth/callback`,
  `PUT /auth/:id` (an API key). Models: `GET /provider`, `GET /config/providers`.
- Health: `GET /global/health` gives `{healthy, version}`.
- The server can be locked with HTTP basic auth: `OPENCODE_SERVER_PASSWORD` (user `opencode`). Without it,
  `serve` prints "server is unsecured". It listens on TCP only: no unix socket.

**Events** (`/event`): `session.status` (busy/idle/retry), `session.idle`, `session.error`,
`message.updated` (a message, with its tokens and cost once done), `message.part.updated` (text, tool calls and
their results as they happen), `permission.asked`, `permission.replied`, `question.asked`, `session.compacted`,
`todo.updated`, and more.

**Tokens and cost.** Every finished assistant message carries `tokens {input, output, reasoning, cache {read,
write}}` and `cost` in dollars (from models.dev prices; 0 on a subscription login). That maps one-to-one onto the
office's `Usage`.

**Plugins.** JavaScript/TypeScript modules run *inside* the OpenCode process. They are loaded from the global
config folder's `plugins/`, a project's `.opencode/plugins/`, or npm. Hooks that matter here:
- `tool.execute.before (input {tool, sessionID, callID}, output {args})`. Read in `session/tools.ts`: it runs
  before **every** tool: built-in ones (bash, read, edit, write, apply_patch, glob, grep, task, skill, todowrite,
  question, webfetch, websearch), every MCP tool, MCP resource reads, and a subagent's own tools. It runs *before*
  OpenCode's own permission check. A hook that throws stops the call. *(trial: a throw blocked every one of these;
  the model sees the thrown message as the tool's error and the turn goes on. A subagent's calls carry the child
  session's id. There is no `list` tool in 1.19.6.)*
- `tool.execute.after`, `shell.env` (the environment of every shell command it runs; a plugin can set or
  override variables), `experimental.chat.system.transform` (add system text), `event` (every bus event),
  `permission.ask`.

**Permissions.** Per tool, `allow | ask | deny`, with wildcard patterns where the last match wins:
`bash: {"*": "ask", "git *": "allow"}`, `edit: {"src/**": "allow"}`. Keys: read, edit (covers write and
apply_patch), glob, grep, list, bash, task, skill, lsp, question, webfetch, websearch, `external_directory`
(any path outside the working folder), `doom_loop` (the same call three times). **Defaults are permissive**:
almost everything is `allow`; only `external_directory` and `doom_loop` ask. An `ask` becomes a
`permission.asked` event and waits for a reply on the HTTP API; the TUI shows it too, and the first answer wins.
Two details from the source (`permission/index.ts`, `session/processor.ts`):
- A **reject with a message** is fed back to the model as a correction and the turn carries on. A reject
  *without* a message stops the whole turn. So the office must always give a reason, as it does for Claude.
  *(trial: both seen. Exception: rejecting `doom_loop` ends the turn even with a message, with `session.error`
  UnknownError.)*
- One reject also rejects every other open question of the same session.

**No sandbox.** Unlike Codex, OpenCode runs commands straight on the machine, as Claude Code does. Only the
permission rules and plugins stand in the way. So for the office, an OpenCode employee is held like a Claude
employee (hook plus levels), not like a Codex one (hook plus OS sandbox).

**Config, and its order** (`config/config.ts`; later wins, objects merge deeply, arrays are joined): remote
well-known config, then the global `~/.config/opencode/opencode.json`, then `OPENCODE_CONFIG` (a file), then
the project's `opencode.json` files (walking up from the working folder), then `.opencode/` folders (global,
the project's, `OPENCODE_CONFIG_DIR`), then `OPENCODE_CONFIG_CONTENT` (inline JSON), then managed config
(`/etc/opencode`), then **`OPENCODE_PERMISSION`** (JSON merged into `permission`, last of all).
`OPENCODE_DISABLE_PROJECT_CONFIG=1` drops the project's `opencode.json` and its `.opencode/` folder, plugins
included.

**Where it keeps things** (`core/global.ts`, XDG folders):
- `$XDG_DATA_HOME/opencode/auth.json` (0600): provider logins and keys.
- `$XDG_DATA_HOME/opencode/opencode.db`: **all sessions, in SQLite** (WAL). It can be moved per process with
  `OPENCODE_DB`.
- `$XDG_CONFIG_HOME/opencode/`: global config, plugins, skills, `AGENTS.md`.
- `$XDG_CACHE_HOME/opencode/`: npm plugins, the models list.
- `$XDG_STATE_HOME/opencode/`.

So pointing the four `XDG_*` variables at a folder in the office's data folder isolates OpenCode completely
from the owner's own OpenCode, as `CODEX_HOME` does for Codex.

**Instructions and skills.**
- It reads `AGENTS.md` walking up from the working folder. If there is none, it reads `CLAUDE.md`, so a project
  written for Claude employees works. *(trial: not with `OPENCODE_DISABLE_PROJECT_CONFIG=1`; then the office lists
  them in `instructions` itself, see below.)*
- It reads the global `AGENTS.md`, or failing that `~/.claude/CLAUDE.md`, plus any files listed in config
  `instructions`.
- Skills (`SKILL.md`, the same format as Claude's) come from `~/.claude/skills`, `~/.agents/skills`, the
  project's `.claude/skills` and `.agents/skills`, the config folders' `skill(s)/`, and config `skills.paths`.
  A skill can be denied per name with the `skill` permission.
- Each is switched off with `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT` and `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`
  (`OPENCODE_DISABLE_CLAUDE_CODE` for all) *(trial: all three names are in the 1.19.6 binary; not tried)*.

**MCP.** Local (`command` array plus `environment`) and remote (`url` plus `headers`) servers. Their tools show
to the model as `<server>_<tool>`.

**Logins and models.** This decides what an OpenCode employee costs:
- **ChatGPT Plus/Pro**: built in, including a **headless device-code login**, the same kind as the office's
  Codex login.
- GitHub Copilot and GitLab Duo subscriptions.
- **OpenCode Zen** (pay as you go) and **OpenCode Go** (a low-cost subscription for open models).
- API keys for any provider: OpenRouter, DeepSeek, Moonshot, Z.ai, Groq, Bedrock, Vertex, Azure…
- Local models (Ollama, LM Studio).
- **Not the owner's Claude plan.** OpenCode dropped Claude Pro/Max login in 1.3.0 because Anthropic prohibits
  using that plan in other tools. Claude models in OpenCode need an Anthropic API key, billed per token. I will
  not wire in the third-party plugins that bring it back.

## 2. How it fits the office

The office already has two engines. **Claude** runs through the Agent SDK or a Claude Code terminal, its
boundary a PreToolUse hook. **Codex** runs through `codex app-server`, its boundary a hook plus Codex's sandbox.
The engine plumbing exists end to end: `Engine` in `src/types.ts`, `TurnRequest.engine`, `RouterRuntime`, hire
and the CLI's `--engine`, the model picker, Settings login, backups, the boundary's secret folders.

OpenCode slots in as a third engine. Its shape is closest to Codex's: one server process per employee that the
office drives over a protocol, plus an attached viewer for the terminal. Its holding is closest to Claude's:
no sandbox, so a hook plus levels.

### Recommended design

**One `opencode serve` per OpenCode employee**, started by the office:
- `--hostname 127.0.0.1 --port 0`, a fresh random `OPENCODE_SERVER_PASSWORD` per start, the employee's working
  copy as the folder *(trial: port 0 takes 4096 if free, else a random port; the "listening on" line gives the
  real one, so the office reads it from there)*.
- **Background**: started for a turn, stopped after it (as Codex's background turn).
- **Terminal**: kept running; the Terminal tab runs `opencode attach <url> --session <id> --dir <working copy>`
  in the pty, with the password in its environment, not on the command line.
- One server could in fact serve many folders, but the office's tools, keys and rules are per employee, so one
  per employee is simpler and safer.

Why the HTTP server, not the alternatives:
- `opencode run` is one process per turn: no way to put a question to the owner mid-turn, and no terminal to
  attach.
- `opencode acp` (stdio JSON-RPC) would do background turns, but gives no TUI to attach and carries less (no
  cost, no reply-with-reason). ACP is worth remembering for a later engine that only speaks ACP, such as Gemini
  CLI or Goose.
- The HTTP server gives both runtimes on one connection, full events, tokens and cost, and question replies
  with a reason.

**Its own folder: `opencode-home/` in the data folder.**
- `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and `XDG_STATE_HOME` point there, so the owner's own
  OpenCode is never touched. The login (`auth.json`) is shared by all OpenCode employees, as Codex's is.
- `OPENCODE_DB=<opencode-home>/db/<employee>.db`: one database per employee. There is no lock contention between
  employees, and an employee's conversations can be deleted or backed up on their own.
- Per employee, a config file `opencode-home/employees/<id>/opencode.json` (0600), given as `OPENCODE_CONFIG`.
  It holds the model, MCP servers (with key values), skills paths, instructions, `share: "disabled"`,
  `autoupdate: false`, and `question: deny`. It is a file, not `OPENCODE_CONFIG_CONTENT`, because every command
  the model runs inherits the server's environment and could print keys from it.
- `OPENCODE_DISABLE_PROJECT_CONFIG=1`, so a project's own `opencode.json` or `.opencode/plugins` can neither
  loosen the office's rules nor run code inside OpenCode *(trial: a project plugin and a project `bash: deny` were
  both ignored)*. Trade-off: a project's own OpenCode settings are ignored for office employees.
- **The project's `AGENTS.md` is not read with project config off** *(trial)*. The office lists the working copy's
  `AGENTS.md`, or `CLAUDE.md` when there is no `AGENTS.md`, in `instructions`, next to the standing file.
- The office's own plugin sets `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`,
  `OPENCODE_CONFIG`, `OPENCODE_DB` and `OPENCODE_SERVER_PASSWORD` to `""` in `shell.env`, so the commands the model
  runs (git, npm…) see the machine as usual and not the office's paths or password. *(trial: setting works; deleting
  a key does not, because the hook's env is laid over the server's.)*
- The boundary adds `opencode-home`, `~/.config/opencode` and `~/.local/share/opencode` to the folders no
  employee may touch, as `codex-home` and `.codex` are now. It also adds the new variable names to the words it
  refuses. **This comes in step 4, not step 9**: the config file holds keys from step 6 on, and every employee runs
  as the same user. *(Done before step 2, 17 Dec: the owner's login already sits in `opencode-home`, so the three
  folders are in the boundary now: `opencode-home` refused, the owner's own two a question, as `.codex` is. Step 4
  adds the variable names.)*
- Unattended network work is switched off *(trial, the full list is in the trial doc)*:
  - `OPENCODE_DISABLE_MODELS_FETCH=1` (the built-in models list is used);
  - `lsp: false`, `formatter: false`, `autoupdate: false`, `share: "disabled"`;
  - a title on every session the office creates, so no title model call is made.

  Two remain, each once:
  - OpenCode installs `@opencode-ai/plugin` from npm into each config folder that lacks it, with no switch. The
    office runs that install once itself, at setup.
  - grep and glob download ripgrep into the cache folder when `rg` is not on PATH. The owner can install ripgrep
    to avoid it.

**The boundary: an office plugin, `office-guard.js`**, written into `opencode-home/config/opencode/plugins/`
(the global plugin folder, which is still loaded when project config is off).
- In `tool.execute.before`, it sends the call to the office's existing bridge (the same `/hook` that Claude's
  terminal hooks and Codex's hook reach, with the employee's key). It throws on "deny", fail-closed if the
  bridge does not answer.
- It maps OpenCode's tools onto the shapes `boundary.ts` already judges:
  - `bash {command}` → Bash;
  - `read/edit/write {filePath}` → Read/Edit/Write;
  - `apply_patch {patchText}` → each file in the patch, reusing the Codex patch reading (same patch format;
    offered only to `gpt-` models);
  - `glob/grep {path}` → Read of that folder; `path` is optional and then means the working copy;
  - `webfetch`, `websearch`, `todowrite`, `skill`, `question`, `task`, `invalid` → judged by name, as Claude's;
  - `office_*` → the office's own tools.
- An "ask" from the boundary (a colleague's folder) goes to the owner as for the other engines.
- At start the plugin says hello to the bridge. The office sends no turn to a server whose plugin has not said
  hello, as a Codex turn does not start without its trusted hook.

**Permission levels**, written into `OPENCODE_PERMISSION` (merged last, so nothing can override it):

| Level | OpenCode employee |
|---|---|
| ask | Reads (read, glob, grep, list), the todo list and allowed skills: allow. Everything else (bash, edit, webfetch, `external_directory`…): `ask`. Each `permission.asked` goes through the office's `askPermission`, the same function Claude uses (boundary, everyday list, "allowed for good", then the owner). The office replies `once`, or `reject` with the owner's reason. |
| auto | OpenCode has no checker like Claude Code's. Work inside the working copy and the employee's folder runs. Leaving them (`external_directory`) and `doom_loop` are put to the owner. Close to Codex's "auto". |
| all | Everything allowed. The boundary plugin still holds. |

- The `question` tool is denied. Its use would hang a background turn. Employees ask through the office's
  `ask_owner`, as Claude employees do.
- In the terminal, a question shows both in the TUI and on the Asks page. `permission.replied` closes the
  office's copy whichever side answered first: the lesson of e22a6eb, solved here by an event.

**Office tools**: a local MCP server `office` running `node bridge-client.mjs mcp`, the existing stdio bridge
with the employee's address and key in its own `environment`. The model sees them as `office_send_message` and
so on *(trial: MCP tools are named `<server>_<tool>`)*. The owner's outside tool servers
are converted from Claude's form to OpenCode's `local`/`remote` form.

**Standing text**: written to `opencode-home/employees/<id>/standing.md` and listed in `instructions`, so it
holds for turns typed in the terminal too. A per-prompt `system` would hold only for the office's own turns.
*(trial: the file is re-read on every turn, typed turns included; no restart needed.)*

**Skills**: `skills.paths` holds the office's starter skills and the owner's skills folder. The skills switched
off for the employee are `skill: {"<name>": "deny"}`. The owner's personal `~/.claude/skills` and
`~/.agents/skills` are off.

**A turn** (the runtime, `src/runtime/opencode.ts`):
1. Make sure the server is up and healthy, and the plugin has said hello.
2. Create the session, or reuse the employee's session id. Sessions persist in the employee's database, so
   resume is just the id.
3. Open `/event`, then send `prompt_async` with an office-chosen `messageID`, so the office knows its own turns
   from ones typed in the terminal *(trial: any `msg_…` id is accepted; the office makes them in OpenCode's
   time-ordered form)*.
4. Map events to the office's `RuntimeEvent`s:
   - text parts → `text`;
   - tool parts → `tool_use`/`tool_result`;
   - each finished assistant message → `usage` and the summed `Usage`;
   - `session.compacted` → `compacted`;
   - `session.status retry` → a logged retry;
   - `session.error` → the outcome's error.
5. The turn ends on `session.idle` for its session. A cut turn sends `abort`; if the session is not idle 5 s
   later, the server is stopped, as for Codex.
6. Typed turns (terminal): a user message the office did not send becomes a `typed` loose event, and its end an
   `idle`. The office waits for a typed turn to end before starting its own, with the same 15-minute silence
   limit as Codex.

**Models**: `GET /provider` lists the connected providers' models. The employee's model is `provider/model`
(for example `openai/<model>`); the model picker shows that list for OpenCode employees. *(trial: with no model
set, OpenCode uses the model used last on that server, kept in its state folder, not the provider's default. So
the office always writes `model` into the employee's config and sends it with every prompt. When the owner leaves
the model empty, the office takes the first entry of `GET /config/providers` `default` and writes that.)*
*(Step 8, seen on the real 1.19.6: with no login at all OpenCode still offers its own provider `opencode` with its
free models (no key) and a default, `opencode/big-pickle`. So the office takes the default of a logged-in provider
first, and the free one only when there is no login; Settings says which it is.)*

**Login (Settings, OpenCode)**:
- Shows the installed version and the connected providers.
- **Connect** runs OpenCode's own login methods through a short-lived server in `opencode-home`. A device code
  (ChatGPT headless) is shown with its link, as the Codex login is. An API-key provider takes the key into
  `auth.json` through `PUT /auth/:id`. The key is never shown again and never written anywhere else.
- **Disconnect** removes it.
- *(Step 8, 17 Dec: Connect and Disconnect were left out at first, on the owner's earlier word. Step 8b, the same
  day, at the owner's ask ("configure the opencode with UI in settings… like codex"): a login by API key and a log
  out per provider, through a short-lived server (`PUT`/`DELETE /auth/:id`). OAuth and device sign-ins (ChatGPT,
  GitHub Copilot) stay on the command line.)*

**Transcript and backups**:
- The record view reads a conversation with `GET /session/:id/message`, or `opencode export <session>` when the
  server is down *(trial: both give the same shapes; export works while the server runs)*.
- A backup keeps `opencode-home/db/*.db`, copied safely (`VACUUM INTO`, not a raw copy of a live WAL database),
  and never `auth.json` or the config. *(Until then `opencode-home` is left out of every backup whole, since 17 Dec
  before step 2.)*

### Known limits, decided up front

- **No sandbox.** An OpenCode employee is held like a Claude employee. The everyday list goes by command name,
  so the "ask" limit already written in `docs/codex.md` (an everyday command writing outside the data folder)
  applies here too.
- **The server is reachable on 127.0.0.1** by anything on the machine. The password keeps others out, but every
  employee runs as the same user and could read the server's environment from `/proc/<pid>/environ`. This is the
  same class of gap as the Codex socket.
  - The office's plugin blanks the password in `shell.env`, so `env` in a command shows nothing.
  - The boundary already refuses a process's environment file under `/proc` for every employee
    (`PROC_ENVIRON` in `src/engine/boundary.ts`). A command written to get round that is put to the owner at
    "ask" only.
  - Both are tested for an OpenCode employee. They hold exactly as they do for a Claude employee: a boundary,
    **not a sandbox**.
- **Plugins run in-process.** If OpenCode changes how `tool.execute.before` works, the boundary weakens. So the
  office pins the version it supports, checks `/global/health` against it, and refuses to start an employee on
  an untested version until the owner accepts it. Before the pin moves, the trial scripts in
  `test/fixtures/opencode/trial/` are run again on the new version (Michael's condition on step 0).
- **Memory**: one OpenCode process per OpenCode employee *(trial: about 270 MB idle, 350 MB loaded, 550 MB after
  a dozen turns; ten employees take 3.5 to 5.5 GB)*.
- **Two server routes run commands without the hook** *(trial)*: `POST /session/:id/shell` (the TUI's `!command`)
  and `/pty`. They are not tools, so the model cannot call them, and both need the server password. The office
  never calls them; the owner's `!command` in the terminal is the owner's own act.

## 3. Plan

Each step is its own commit on my branch, reviewed by Michael before the next. Tests use a stand-in
(`test/fake-opencode.mjs`, a small HTTP server speaking the subset above, events included), as Codex's tests use
`fake-codex.mjs`.

0. **Trial with the real OpenCode 1.19.6**, in a scratch folder, on the owner's install and one connected
   provider. Answer in writing every *(trial)* above:
   - a throwing `tool.execute.before` blocks bash, edit, apply_patch, an MCP tool and a subagent's tool, and
     what the model sees;
   - the global plugin loads with project config off;
   - the shape of `permission.asked` for bash, edit and `external_directory`;
   - a reject-with-message keeps the turn going;
   - an office-chosen `messageID` is accepted;
   - `instructions` reach typed turns;
   - `attach --session` views the office's session, and typed turns show on `/event`;
   - `shell.env` resets `XDG_*`;
   - MCP tool names; `skills.paths` and skill deny; `export`; `--port 0`; memory per server.

   Also:
   - **Record the real traffic**: the `/event` stream of a whole turn, `permission.asked` bodies for each
     permission kind, message and part shapes, a typed turn and an abort. `test/fake-opencode.mjs` is built from
     these recordings, not from the docs.
   - **List all unattended network or install work** and switch each off, or list what remains: npm plugin
     installs, the models list fetch (`OPENCODE_DISABLE_MODELS_FETCH`), LSP and formatter downloads (`lsp:
     false`, `formatter: false`), update checks (`autoupdate: false`), sharing (`share: "disabled"`).

   **Step 0 is a hard gate.** No code for steps 1-10 until `docs/opencode-trial.md` shows, with the commands used:
   - a throwing `tool.execute.before` blocks bash, edit, write, apply_patch, an MCP tool and a subagent's tool;
   - the plugin loads with project config off.

   If any tool escapes the hook, that tool is denied through `OPENCODE_PERMISSION` for every OpenCode employee,
   not accepted as a gap.

   *Done when* `docs/opencode-trial.md` answers each point above, with the commands used and the recordings
   kept under `test/fixtures/opencode/`. **Done 17 Dec; the gate holds: no tool escaped the hook.**
1. **Engine plumbing.** `Engine` gains `"opencode"`. Changes:
   - hire, the CLI's `--engine opencode`, the router and the store;
   - the runtime answers "this office runs no OpenCode" until step 3.

   *Done when* an OpenCode employee can be hired and its turn fails with that message, under tests.
2. **The home and the server host.**
   - `opencode-home` layout and the config writer;
   - start, health and stop of `opencode serve` (port, password);
   - pid and start time written down, and a leftover server ended after a crash, as for Codex;
   - the switches from the trial: `OPENCODE_DISABLE_MODELS_FETCH=1`, `lsp`/`formatter`/`autoupdate` off, sharing
     off, and the one-time install of `@opencode-ai/plugin@1.19.6` into the config folder at setup *(checked on
     1.19.6: after the office's own `npm install --save-exact`, a server start made no connection off the machine
     and changed no file)*;
   - the server's own log: one `opencode.log` is shared by every server with the same `XDG_DATA_HOME`, so the
     office starts each server with `--print-logs --log-level WARN` and keeps its output in the employee's own log
     *(checked: `--print-logs` copies the lines to the error output, and the shared file still gets them too; at WARN
     both stay nearly empty. The office's copy is `opencode-home/logs/<id>.log`, moved aside past 1 MB)*;
   - the stand-in, built from the recordings in `test/fixtures/opencode/`.

   *Done when* tests start, check and stop a server and clean up after a killed one. **Built 17 Dec:**
   `src/runtime/opencode-home.ts`, `src/runtime/opencode-server.ts`, `test/fake-opencode.mjs`,
   `test/opencode-server.test.ts`; also run against the real 1.19.6 in a scratch folder (start, health, stop, a
   leftover ended). A version other than 1.19.6 is refused for now; the owner's way to accept one comes with
   Settings (step 8). Not yet used by a turn: the router still answers "this office runs no OpenCode" (step 3).
3. **Background turn.** Session create/resume, `prompt_async`, events to `RuntimeEvent`s, usage, cost, context,
   abort. *Done when* a woken turn reads mail and answers, its tokens reach the budget, and a cut turn stops, all
   under tests. **Built 17 Dec:** `src/runtime/opencode.ts`, `test/opencode-turn.test.ts`; the stand-in now holds
   sessions and plays turns cloned from the recordings. Notes:
   - **Not switched on yet.** The router takes an OpenCode runtime, but `src/cli.ts` gives it none, so the
     running office still answers "this office runs no OpenCode". Until the boundary plugin (step 4) and the
     levels (step 5) exist, an OpenCode turn would run unguarded with OpenCode's own permissions. Step 5 switches
     it on.
   - One server per turn, stopped after it; leftovers are ended once before the first turn.
   - The model is the employee's `provider/model`, else the first `default` of `/config/providers`. No default means
     no login, and the turn fails, naming the login command.
   - Tokens are counted from each `step-finish` (one per model call, one assistant message each, as recorded).
     Output includes reasoning; a subagent's steps count; the context is the last step's `total` in the turn's own
     session.
   - Until step 5, every `permission.asked` is rejected **with** a message (so the turn goes on), and every
     `question.asked` is dismissed.
   - The engine no longer drops an OpenCode session for lack of a transcript file (OpenCode keeps sessions in its
     database). The runtime asks OpenCode, and starts a new session, saying so in the record, when the old one is
     gone.
   - The office's `/compact` is refused plainly for now: OpenCode compacts its own sessions when they fill
     (`session.compacted` shows in the record). Whether the office should ask for it (`/session/:id/summarize`)
     is open.
   - Not done: a usage limit of the login (its shape on `/event` was not seen; needs a Go login), and logging
     `session.status retry`.
4. **Boundary plugin.** `office-guard.js`, the tool mapping, the hello check, fail-closed, `shell.env` blanking
   the password, and a test that the boundary's existing refusal of a process's environment file holds for an
   OpenCode employee. *Done when*:
   - tests show a write into a colleague's folder refused through each tool shape (bash, write, edit,
     apply_patch, an MCP tool);
   - the mutation: with the plugin removed, the same writes succeed on the stand-in;
   - the plugin judges every call as the employee whose server it runs in, never by session id: a subagent's
     call (a child session) is judged the same way (Michael's condition on step 0);
   - the server password stays out of the employee's reach, because `/session/:id/shell` and the pty routes run
     commands without the hook: tests show it blank in a command's environment, and the boundary's refusal of a
     process's environment file holding for the server's process (Michael's condition on step 0).

   **Built 17 Dec:** `src/runtime/opencode-guard.mjs` (written to `plugins/office-guard.js` on every server start),
   the bridge, the hello check and the call mapping in `src/runtime/opencode.ts`, `test/opencode-guard.test.ts`.
   Notes:
   - **Two rules of 1.19.6 the guard keeps** (read in its source): every export of a plugin file must be a plugin
     function, or OpenCode drops the whole file; and a plugin that throws while loading is dropped, hooks and all.
     So the guard never throws at load. It says hello while loading, and the office sends no turn without that
     hello. Plugins load with the first request for the folder, not when `serve` starts, so the hello comes with
     the session request.
   - The guard sends the tool, its arguments and the call id, **no session id**. The office knows the employee by
     the key of the server start (a new one for each start), so a subagent's calls are judged the same way.
   - It blanks `XDG_*`, `OPENCODE_CONFIG`, `OPENCODE_DB`, the server password and the way back to the office in
     every command's environment. The boundary now refuses commands that name the password, the settings file or
     the database variables, for every employee, as it refuses `CODEX_HOME`.
   - A boundary "ask" (a shell command that may change a colleague's folder, a write outside the data folder) goes
     to the owner from the hook, as for the other engines.
   - **MCP tools: narrower than written above.** The office's boundary reads no MCP tool's arguments, for Claude
     and Codex either, so "a write into a colleague's folder refused through an MCP tool" cannot hold for one engine
     alone. Shown instead: an MCP call reaches the office's judge as `mcp__<server>__<tool>`, and a refusal or the
     owner's no stops it before it runs. Reading MCP arguments would be a change for every engine.
   - **A step 3 bug found and fixed on the real 1.19.6:** `--port 0` gives 4096 whenever it is free, so one server
     after another has the same address. After the office had read and closed one server's event stream through
     `fetch`, the next server's stream was reset (ECONNRESET), even with `connection: close`, until about 5 s had
     passed. It was not reset through `node:http` with no agent, nor from a new process. So the office now speaks
     to its OpenCode servers through `node:http`, with a connection of its own for each call (`ocRequest`). The
     stand-in does not show the reset; the real check below does.
   - **Checked on the real 1.19.6** (a scratch office, the trial's stub model, no login, no model cost), with two
     turns back to back at 127.0.0.1:4096, through the office's own runtime, server host and boundary:
     - the guard loaded and said hello;
     - a write, a subagent's write and an `apply_patch` (a `gpt-` model) into a colleague's folder were refused with
       the office's words, and none landed;
     - a shell command into it went to the owner and was refused;
     - a command saw every one of the server's variables blank;
     - the same writes into the employee's own folder landed.

     Not run there: the refusal of `/proc/<pid>/environ` (my own shell's boundary refused the script that named it;
     it is tested with the stand-in).
   - Still to come: OpenCode's own `permission.asked` and the levels (step 5). At "ask", a shell command the hook
     already put to the owner would be asked again by OpenCode's own permission; step 5 answers that from the
     hook's answer, by call id.
5. **Permission levels.** `OPENCODE_PERMISSION` per level, `permission.asked` → `askPermission` → reply,
   `doom_loop`, `question` denied. Then `src/cli.ts` gives the router the OpenCode runtime, which step 3 left
   out. *Done when*:
   - each level's table row is a test;
   - a test shows that the office's reject always carries a message, so the turn goes on;
   - a test shows that a reject without one, such as from the terminal, ends the turn and the office records
     it as ended, not hung.

   **Built 17 Dec:** `opencodePermission` in `src/runtime/opencode-home.ts`, the answers in `src/runtime/opencode.ts`,
   `test/opencode-levels.test.ts`; `src/cli.ts` now gives the router the OpenCode runtime. Notes:
   - **"ask" now matches Claude's "ask"**, not the first table above. A Claude employee at "ask" runs Read, Write,
     Edit, Glob, Grep, Skill, the office's and the tool servers' tools without a question (`acceptEdits` and
     `allowedTools`). So OpenCode allows `read`, `glob`, `grep`, `list`, `edit`, `todowrite`, `todoread`, `skill`,
     `external_directory`, `office_*` and `<server>_*`, and asks about the rest (`"*": "ask"`): commands, the web,
     subagents. The guard still judges every file path first.
   - Each `permission.asked` gets the office's answer, as a Claude question does: `askPermission` (the boundary, the
     everyday commands, what the owner allowed for good, then the owner). OpenCode asks about every command at
     "ask", `ls` too, because it does not know the everyday list; the office answers those itself.
   - **No double question:** the guard remembers each call by its call id. When the owner already said yes to a call
     there, OpenCode's own question about it is answered "once" without asking again (Michael's note on step 4).
   - At "auto", reading outside the working copy is answered by the office (as Codex's "auto" reads anywhere); the
     employee's own folder is not "outside"; a write outside the data folder is the owner's question once.
   - Every no carries words, so the turn goes on. A question the office is still answering when OpenCode reports
     it answered (another client), or when the turn ends, is closed before the turn is recorded.
   - The turn counts as started only once OpenCode shows the office's own message (Michael's note on step 3).
   - The boundary now refuses reading a process's environment file with any tool, and a search from `/proc` or a
     process folder, for every engine (Michael's note on step 4). Before, only a shell command naming one was refused.
   - The question tool is denied at every level, so it is not offered.
   - **Checked on the real 1.19.6** (stub model, through the office's runtime, boundary and `askPermission`):
     - each level's rules were taken: no "invalid JSON" line in the log;
     - at "ask", OpenCode asked about `ls` (the office said yes) and `rm` (the owner's no, with words; the turn went on);
     - at "auto", one question, about the folder outside, answered by the office; none about the employee's own folder;
     - at "all", none;
     - `question` was offered at no level.
   - A level changed during a turn holds from the next turn (one server per turn).
6. **Tools, skills, standing text.** The office MCP server, outside tool servers, `skills.paths` and skills off,
   the standing file, restart on change. *Done when* tests show an office tool call, a skill switched off, and
   the standing text in the config. Also tried for real, as the trial could not (Michael's condition on step 0):
   apply_patch on a real `gpt-` model, and an MCP server's environment (the server password must not be in it).

   **Built 17 Dec:** `officeConfig` in `src/runtime/opencode-home.ts` writes them into the employee's settings file
   at every server start; `test/opencode-tools.test.ts`. Notes:
   - **The office's tools** are a local tool server, `office`: the bridge client (`bridge-client.mjs mcp`) run by
     the office's own node, which reaches the runtime's `/tools` and `/tool` with the server start's key (the same
     routes and code as Codex's, now shared: `toolList` and `runTool` in `src/runtime/types.ts`). The address, the
     employee and the key come from the server's environment; none is written into the file.
   - **Each tool server gets the server's whole environment, with its entry's `environment` laid over it** (1.19.6,
     read in its source and seen on the real one). So every entry blanks the password, `OPENCODE_CONFIG`,
     `OPENCODE_DB` and the `XDG_*` folders; an outside server's blanks the way back to the office too. The owner's own
     variables for a server are kept, and may set its folders.
   - **Outside tool servers** in OpenCode's form: a command is `local`, an address is `remote` with `oauth: false`
     (the office has no browser to finish an OAuth login; keys come as headers). The name `office` is the office's.
   - **A tool server's call may take an hour** (`experimental.mcp_timeout`), as Codex's office tools may: without it
     the MCP library ends any call at 60 s, which a question to the owner through `ask_owner` would pass. Seen on the
     real 1.19.6: a 65 s call ran with it, and without it failed with "MCP error -32001: Request timed out".
   - **Skills**: `skills.paths` lists each skill's own folder, once: the starters no skill of the owner's replaces,
     then the owner's own. OpenCode reads skills all at once and keeps whichever of two with one name it read last,
     so listing whole folders would let a replaced starter win by chance. The ones switched off for the employee are
     not listed and are refused by name in `OPENCODE_PERMISSION` at every level, and so is OpenCode's own
     `customize-opencode` (it teaches editing OpenCode's settings, which are the office's): a refused skill is not
     offered at all.
   - `OPENCODE_DISABLE_CLAUDE_CODE` and `OPENCODE_DISABLE_EXTERNAL_SKILLS`: the owner's `~/.claude` (its `CLAUDE.md`
     and skills), `~/.agents/skills` and a project's `.claude` or `.agents` skills are not read. An employee has the
     office's skills only, as a Claude employee does.
   - **Standing text**: `opencode-home/employees/<id>/standing.md` (0600), written in full at every start, then the
     working copy's `AGENTS.md`, or its `CLAUDE.md` when it has none, in `instructions`.
   - **Restart on change**: nothing to do while a server lives for one turn; it comes with the kept server (step 7).
   - **Checked on the real 1.19.6** (stub model, a scratch office through the office's own Engine, runtime, server
     host and boundary), at "ask":
     - `office_send_message` delivered a mail to a colleague, with no question;
     - an outside tool server answered, with the variable the owner gave it; in its environment the password, the
       settings file, the database, the `XDG_*` folders and the way back to the office were blank, while the
       employee's name was there (so the server's environment did reach it);
     - the model's request held the standing text, the house rules, `AGENTS.md` and the owner's own skill; neither
       `customize-opencode` nor the skill switched off was offered, and the skill switched off was refused;
     - the question tool was not offered; no error or warning in the server's log; both files 0600.
   - **Not checked: apply_patch on a real `gpt-` model.** It needs the owner's login in `opencode-home`, which no
     employee may reach. Moved to the live check with the owner (step 10). The stub's `gpt-` model showed
     apply_patch's files judged by the boundary in step 4.
   - **The office's own tool server's environment** was not read on the real 1.19.6; it uses the same `environment`
     mechanism the outside server showed working, and the stand-in shows both.
   - For step 9: the record names an outside tool server's call `<server>_<tool>` (Codex's record says
     `mcp__<server>__<tool>`); the office's own calls are already `mcp__office__<tool>`.
7. **Terminal.** The kept server, `opencode attach` in the pty, typed turns, questions answered in the TUI,
   restart rules. *Done when* tests with the stand-in cover a typed turn, then mail, and a question answered on
   either side.

   **Built 17 Dec:** in `src/runtime/opencode.ts` (the kept servers, their event streams and the view), the router and
   `src/cli.ts`; `test/opencode-terminal.test.ts`. Notes:
   - **One kept server** for each OpenCode employee that runs as a terminal, started by `keep` (the engine calls it every
     few seconds) and stopped when the employee is no longer one (archived, back to the background, office stop). A
     background turn stops it first, as for Codex. A server that keeps failing to start is tried again after 5 s, 10 s,
     20 s… up to 2 minutes, not every few seconds.
   - **Its session**: the employee's, or a new one made at start, which the office adopts at once (a `session` event),
     so what is typed before the first office turn is recorded under it.
   - **Typed turns**: the server's own event stream, open for its whole life, finds the owner's messages by their ids
     (any user message in the employee's session that is not the office's own) and records them and what follows as
     the owner's typing. An office turn waits for a typed turn to end; one OpenCode says nothing about for 15 minutes is
     let go and logged, as for Codex. Other sessions the owner opens in the app are not recorded.
   - **Questions on both sides**: a question in an office turn or a typed one is answered by the office as before
     (`askPermission`; the everyday commands at once). The terminal app shows it too; when it is answered there first,
     OpenCode says so (`permission.replied`) and the office's copy is closed, not left on the Asks page.
   - **Restart rules**: a new model, level, tool, tool server, skill setting or folder starts the server again once it
     is idle. A new standing text does not: its file is written again and OpenCode reads it for the next turn, typed
     ones too.
   - **A cut office turn** that OpenCode does not end in time has its server stopped (the next `keep` starts it again);
     a server that ends by itself is reported and started again.
   - **The view**: `opencode attach <url> --session <id> --dir <working copy>` in a pseudo-terminal, with the password
     in its environment, never on its command line, and the office's OpenCode folders, not the owner's. A view the
     office ends itself (a restart, another session) is not counted as one that ended at once.
   - **Checked on the real 1.19.6** (the stub model, through the office's runtime, server host and a real pty): the
     terminal app came up on the employee's session; a line typed in it was a typed turn ("typed hello from tui", then
     the model's reply); the office's next turn ran on the same server and session; its command question showed in the
     app ("Permission required") while the office's copy was open; Enter in the app answered it "once", the office's
     copy was closed as answered there, and the command ran.
   - **Scrolling** (seen in step 8): OpenCode's app turns the mouse on (any-event tracking, SGR reports) and scrolls its
     messages on the wheel, on the older wheel reports too, and on PageUp/PageDown. A browser view opened after the
     app started could not scroll: the server's copy of the screen gave it the mouse mode but not the SGR form, so the
     browser's terminal wrote the oldest form, as binary the view never sends. Fixed in step 8 (pty-view.ts).
   - **Open, for the owner's eye in step 10**: at "ask" OpenCode asks about every command, `ls` too; the office answers
     the everyday ones at once, but the app may show a dialog for a moment. Rules for the everyday commands in
     `OPENCODE_PERMISSION` would stop that; not done until it is seen to matter.
8. **Pages.** Settings, OpenCode: version, providers, connect (device code and API key), disconnect. Hire form
   engine choice and model picker. Checked in a browser (browser-check). *Built 17 Dec:*
   - **Settings, OpenCode** (`GET /api/opencode`, src/runtime/opencode-info.ts): the installed version against
     1.19.6, the providers the office's login has with their models, and OpenCode's default model (the first entry of
     `default`, as the runtime takes it), from a short-lived `opencode serve` in opencode-home with a settings file
     that has nothing of an employee's; stopped once it answers, the answer kept a minute ("Check again" asks anew).
     It shares the OpenCode runtime's servers, so leftovers and the shutdown cover it. Another version is said, and no
     server is started on it. The login and logout commands are shown; no key passes through the office.
   - **No login is not "nothing"**: OpenCode offers its own free models with no login (provider `opencode`, no key).
     Settings says "no OpenCode login: only OpenCode's free models"; the hire form notes it without refusing. A
     provider with a key (the office's login) counts as logged in, and its default model is the one taken.
   - **OpenCode's answer holds each provider's key** (`GET /config/providers`): only ids, names and models are taken
     from it. The step 0 recording had kept the owner's key in a test fixture (aa91e48); it was removed (f78b76d)
     and the owner was asked to revoke it.
   - **Hire and edit**: the engine OpenCode; the model from the login's providers, or OpenCode's default (named); in
     the background or as a terminal (OpenCode's terminal app); a warning when OpenCode is not ready. An OpenCode
     model must be provider/model (else 400), since anything else would quietly run on the default. The list tags
     OpenCode employees and shows "OpenCode's default".
   - **The Terminal tab scrolls** OpenCode's app: wheel and finger drag reach it as wheel reports (see step 7).
   - **Step 8b, the login from Settings** (owner's ask, 17 Dec): the provider list is OpenCode's own (`GET /provider`,
     324 on 1.19.6, OpenCode Go first) with its sign-in methods (`GET /provider/auth`: only 10 have any; GitHub
     Copilot has no key login). A key goes through a short-lived server into OpenCode's `auth.json` (`PUT /auth/:id`,
     which takes any id, so the office checks it against the list); `DELETE /auth/:id` logs out. A running server keeps
     the login it started with, so kept terminal servers start again when idle (a login count in their launch key).
     Seen on the real 1.19.6 with a fake key: Go logged in (34 models, default `opencode-go/gpt-5.6-luna`), the key only
     in `auth.json` (0600), never in an answer; logged out, gone.
   - **Checked**: tests through the web server with the stand-in; a browser against a stand-in API (Settings in four
     states, hire, edit, the list, phone width); the real 1.19.6 in a pty (wheel, older wheel reports, PageUp); the
     Terminal tab in a browser given the real app's screen copy (wheel up and down, finger drag).
9. **Record, backups, boundary list, docs.** Transcript view, database backups, the boundary additions,
   `docs/opencode.md` written like `docs/codex.md`. *Built 17 Dec:*
   - **The record view needs no OpenCode reading**: it shows the office's own record (`employees/<id>/events/`), which
     holds every office turn and every turn typed in the terminal app, as for Codex. An outside tool server's call is
     recorded `mcp__<server>__<tool>`, as Claude's record has it.
   - **Backups**: each employee's `opencode-home/db/<id>.db`, copied with SQLite's `VACUUM INTO` (read-only, a
     separate node, so the server never loads Node's experimental SQLite), staged in `opencode-db/` and removed after;
     a restore moves the copies back. **OpenCode's database also has sign-in tables** (`account` and `control_account`
     with access and refresh tokens, `credential`, `account_state`, `session_share` with its secret): they are emptied
     in the copy with secure delete and a vacuum. Seen on the real 1.19.6: a backup taken while the kept server held
     the database open (WAL) restored with its session, messages and parts.
   - **A cleared session's `last-session.md`** lists the office's record files for an OpenCode employee (OpenCode's
     own copy is in `opencode-home`, which employees do not open); the restore's check counts the database as the
     transcript.
   - **The boundary list** was already in force from steps 2 and 4 (`opencode-home` refused, the owner's folders a
     question, the server's variables and `/proc` environments refused) and is written down in `docs/opencode.md`.
10. **Live check with the owner.** One OpenCode employee does a real job: mail, a file edit, a skill, a refused
    write into a colleague's folder, a question at "ask", the terminal. Close every "not yet seen". Also apply_patch
    on a real `gpt-` model, if the owner's login offers one (moved here from step 6).
   - **Found on 17 Dec, fixed as step 10a:**
     - **What happened.** On the real floor, Pocode's mail turn waited 15 minutes for a typed turn that had long
       ended. The record also showed a typed turn's reply twice.
     - **The cause.** Just after `session.idle`, real 1.19.6 sends the turn's user message once more, now with its
       summary. The office took that for a new typed turn, and it never ended: no idle comes for a turn nobody runs.
       - Such a ghost held the next office turn until the 15-minute quiet limit.
       - When the next turn came first, the ghost recorded the office's turn into the loose record as well.
     - **The fix.** The kept server remembers the user messages it has already followed, the office's and the typed
       ones. A message sent again is no new typed turn.
     - **Checked.** The stand-in now sends the message again, as 1.19.6 does: the step 7 typed-turn test fails
       without the fix. A new test runs office, office, typed, office with no wait. The real 1.19.6 with a scripted
       model: before the fix, a ghost after every turn and a 14 s wait at a 20 s limit; after it, none, and 0.1 s.
   - **Results (17 Dec), with Pocode.** The owner hired it as a terminal on the free model
     `opencode/deepseek-v4.1-flash-free`, then moved it to Go's `opencode-go/gpt-5.6-luna` for part 2. The owner
     closed the check on 17 Dec with the Go part postponed.
     - **Seen working:**
       - mail in, and `done` back through `mcp__office__send_message`;
       - the office skill opened;
       - Write and Edit on its own files;
       - a Write and an Edit into my folder refused by the boundary, with no question and no file made;
       - `ls` answered at once;
       - `whoami`, and later `uname -sr` (answered 6.5 s after it was asked), asked and answered in the terminal app;
         the office's copy closed with it, and the command ran;
       - a question nobody answered expired after 10 minutes and was refused;
       - with step 10a installed, mail after a typed turn started 0.4 s later;
       - an office turn's usage recorded (cost 0 on the free model).
     - **A plan that ended.** Every turn on Go failed at once with "Your OpenCode Go subscription has ended", while
       Settings still said logged in. The key is saved, but the plan behind it is not paid. After 5 failures the office
       stopped Pocode and kept its mail. Started again on the free model, it took up both mails in one turn.
     - **The terminal app's model.** After the model was changed in Team, the app still showed the old one, and the
       owner's typed line ran on it while the office's turns used the new one.
       - When it opens a session, the app takes its model from the conversation's last user message
         (packages/tui prompt, 1.19.6), and `opencode attach` has no `--model`.
       - The office sends the model with every prompt.
       - Written in docs/opencode.md, with the switch (Ctrl+X then M, or `/models`).
     - **Typed turns' usage** is not counted. The same is true of Claude and Codex terminals: a gap for the whole
       office, left for its own step.
     - **The model's own account can be wrong.** Pocode wrote that `uname -sr` was "allowed directly", but the
       office's log shows the question asked, and answered in the terminal. The model does not see the wait.
     - **Not seen, postponed by the owner:** apply_patch on a real `gpt-` model, which needs an active Go plan.
     - **Not reported by the owner:**
       - whether the app showed a dialog for a moment at `ls`, which stays a known gap;
       - the wheel in Pocode's terminal, which scrolled the real 1.19.6 in step 8.

Out of scope for now: the OpenCode desktop/web app, `opencode web`, sharing, OpenCode's own
GitHub/GitLab agents, ACP, Claude Pro/Max through plugins, and one server for many employees.

## 4. What only the owner can decide

0. **Found in the trial (17 Dec):** the key is saved under **OpenCode (Zen, pay as you go)**, not **OpenCode
   Go**. Zen bills from a balance, which is empty, so only Zen's free models work now (the default is
   `opencode/big-pickle`). For Go, log in again and pick "OpenCode Go":
   `XDG_DATA_HOME=<data>/opencode-home/data opencode auth login`. Also: OpenCode downloads ripgrep on first use
   unless it is installed (`sudo apt install ripgrep`).
1. **Which models OpenCode employees should use, on which login**: ChatGPT Plus/Pro, OpenCode Go or Zen, an
   API key (OpenRouter, DeepSeek, Anthropic…), or local models. Step 8 builds the connect flow for whichever you
   pick first; the others come at little extra cost.
   - A ChatGPT login for OpenCode is a second login (OpenCode keeps its own), but on the **same ChatGPT
     account, so the same plan and the same usage limit** as the Codex employees.
   - That limit was hit four times between 16 Dec 16:48 and 17 Dec 07:00 UTC. OpenCode employees on it would
     share those limits, not add capacity.
2. **Installing OpenCode on the server**, pinned: `npm i -g opencode-ai@1.19.6`. Done by the owner, 17 Dec.
3. Both runtimes (background and terminal), as for Codex? The plan assumes yes.
