# OpenCode trial (step 0 of docs/opencode-plan.md)

Run on 17 Dec 2026, 07:59 to 08:13 UTC, on the owner's server (Linux arm64), against the real OpenCode 1.19.6 the
owner installed (`/usr/bin/opencode`, `opencode-ai@1.19.6`). Every answer below was seen on that binary; nothing is
taken from the docs alone.

**The gate holds.** A throwing `tool.execute.before` in a global plugin blocked every tool OpenCode offers (bash,
edit, write, apply_patch, an MCP tool, a subagent's own tools, and also read, glob, grep, webfetch, websearch,
todowrite, skill, task and question), and the plugin loaded with project config off. No tool escaped the hook, so no
tool needs denying through `OPENCODE_PERMISSION`. Two server routes that are not tools do run commands without the
hook (the TUI's `!command` and `/pty`); both need the server password (see "Known limits" below).

## Setup

Everything ran in a scratch folder (`/trial` in the recordings). The owner's own `~/.config/opencode` and
`~/.local/share/opencode` were not touched.

| What | Where |
|---|---|
| Login | `XDG_DATA_HOME=<data>/opencode-home/data`, the folder the owner logged in to. `auth.json` was never read. |
| Config, cache, state | `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` in the scratch folder |
| Database | `OPENCODE_DB=/trial/db/trial.db` |
| Config file | `OPENCODE_CONFIG=/trial/opencode.json` (`test/fixtures/opencode/trial/opencode.json`): `autoupdate: false`, `share: "disabled"`, `lsp: false`, `formatter: false`, `instructions`, `skills.paths`, one local MCP server, one stand-in provider |
| Project config | `OPENCODE_DISABLE_PROJECT_CONFIG=1` (except the one comparison run below) |
| Guard plugin | `/trial/config/opencode/plugins/office-guard.js` (`trial/office-guard.js`): logs every call, throws when the arguments contain a marker word (`FORBIDDEN`, `SUBZAP`) |
| MCP server | `trial/mcp.mjs`: a 20-line stdio server with one tool, `write_note {path, text}` |
| Working copy | `/trial/work`, a git repository with `README.md` and `AGENTS.md` |

Commands (scripts in `test/fixtures/opencode/trial/`):

```sh
# the server: port 0, a fresh password, the working copy as its folder
source env.sh; cd $T/work
OPENCODE_SERVER_PASSWORD=$(cat $T/pw) opencode serve --hostname 127.0.0.1 --port 0
# prints: opencode server listening on http://127.0.0.1:4096

# one turn: POST /session, GET /event (recorded), POST /session/:id/prompt_async, wait for session.idle,
# answer each permission.asked with the given replies in order, save GET /session/:id/message
node drive.mjs NAME --new --prompt "..." [--model provider/model] [--policy once,reject-msg,reject] [--msgid ID] [--abort-after S]

# the terminal: opencode attach in a pty, read through @xterm/headless
node tui.mjs
```

Two models were used, both free:
- **`opencode/big-pickle`**, a real model. It is OpenCode's default for this login (see "The login" below), and every
  turn cost 0.
- **A scripted stand-in model** (`trial/stub.mjs`): a small OpenAI-compatible server on 127.0.0.1:4799, set up as the
  provider `stub` through OpenCode's built-in `@ai-sdk/openai-compatible`. Each request returns the next step of a
  script, a tool call or a text, so every tool can be called with exact arguments. The stand-in replaces only the
  model; OpenCode's own tool, permission and event code runs as normal. It was needed for apply_patch, which OpenCode
  offers only to model ids containing `gpt-`, and none of those is free on this login.

## The gate: the hook against every tool

| Tool | Called by | Blocked | Recording |
|---|---|---|---|
| bash | real model | yes | `hook-blocks-tools` |
| write | real model | yes | `hook-blocks-tools` |
| edit | real model | yes | `hook-blocks-tools` |
| MCP `write_note` (seen as `trialmcp_write_note`) | real model | yes; the MCP server was never called (its log stayed empty) | `hook-blocks-tools` |
| apply_patch | stand-in `gpt-5-stub` | yes; a second patch without the marker went through (control) | `hook-blocks-apply-patch` |
| a subagent's bash and write | real model → `task` → general subagent | yes; the hook got the **subagent's** session id | `hook-blocks-subagent` |
| task (marker in the prompt) | real model and stand-in | yes | `hook-sweep` |
| read, glob, grep | stand-in | yes; a read without the marker went through (control) | `hook-sweep-read` |
| webfetch, todowrite, skill, question | stand-in | yes | `hook-sweep` |
| websearch | real model (it is offered only on the `opencode` provider) | yes | `websearch-standing` |
| an unknown tool name | stand-in | OpenCode turns it into the internal `invalid` tool, which also passes the hook; nothing runs | `hook-sweep` |

- **What the model sees:** the thrown message as the tool's error, word for word (`office boundary: FORBIDDEN path
  refused (trial guard)`). The turn goes on; the real model reported each refusal and carried on with the next step.
- **No file was written** by any blocked call (`ls` of the working copy after each run).
- **The hook's input** is `{tool, sessionID, callID}` plus `output.args`. A subagent's calls carry the child session's
  id, so the office's plugin must judge by the server (one per employee), not by session.
- **The tools a model gets** (the stand-in logs the request): `bash edit glob grep question read skill task todowrite
  webfetch write` plus MCP tools; a `gpt-` model gets `apply_patch` instead of `edit` and `write`. The `opencode`
  provider adds `websearch`. There is **no `list` tool** in 1.19.6.
- **The plugin loads with project config off:** the guard logged `loaded` at every start with
  `OPENCODE_DISABLE_PROJECT_CONFIG=1`, from `$XDG_CONFIG_HOME/opencode/plugins/`. A plugin in the project's
  `.opencode/plugins/` did **not** load, and the project's `opencode.json` (`bash: deny`, an extra instructions file)
  was ignored. With project config on (one comparison run) the project plugin loaded and the project's instructions
  were read.

## Each point from the plan

### permission.asked: the bodies (`permissions`, `doom-loop`)

With `OPENCODE_PERMISSION='{"bash":"ask","edit":"ask","external_directory":"ask","doom_loop":"ask"}'`:

| Kind | `permission` | `patterns` | `always` | `metadata` |
|---|---|---|---|---|
| bash | `bash` | one per command in the line: `["sleep 30", "echo slept > SLEPT.txt"]` | `["sleep *", "echo *"]` | `{command}` |
| write, edit, apply_patch | `edit` | the path **relative** to the working copy: `["w.txt"]` | `["*"]` | `{filepath, diff}` |
| reading outside the working copy | `external_directory` | `["/trial/colleague/*"]` | same | `{filepath, parentDir}` |
| the same call 3 times in one reply | `doom_loop` | `["read"]` | `["read"]` | `{tool, input}` |

- Every body also has `id` (`per_…`) and `sessionID`, and all but `doom_loop` have `tool: {messageID, callID}`.
- The reply is `POST /permission/:id/reply {reply: "once"|"always"|"reject", message?}`, which answers `true`, and
  then a `permission.replied {sessionID, requestID, reply}` event follows.
- **`OPENCODE_PERMISSION` merges last:** with `bash: allow` in the config file and `bash: ask` in the variable,
  bash asked. With project config on, the project's `bash: deny` lost to it too.

### Reject with and without a message (`permissions`, `doom-loop`)

- **Reject with a message:** the model gets the tool error `The user rejected permission to use this specific tool
  call with the following feedback: <message>`, and the turn goes on (the stand-in was asked for its next step).
- **Reject without a message:** the tool error is `The user rejected permission to use this specific tool call.` and
  the turn **ends**: the model is not called again, then `session.status idle` and `session.idle` follow. It does not
  hang.
- **Exception, `doom_loop`:** rejecting it ends the turn **even with a message**. The session gets `session.error
  {name: "UnknownError", data: {message: <the feedback>}}` and then idle.

### The question tool (`question`)

It is **on** under `opencode serve` (OpenCode turns it on for the client "cli"). A call emits `question.asked {id
(que_…), sessionID, questions, tool}` and waits for an answer. `POST /question/:id/reject` gives the model `The user
dismissed this question`, and the turn goes on. The plan's `question: deny` stands.

### An office-chosen messageID (`office-message-id`)

`prompt_async` with `messageID: "msg_office_0001"` was accepted (204), and the user message carries that id. The list
of messages stays in creation order, not id order (a later OpenCode id `msg_2830…` sorted after it). The office should
still make its ids in OpenCode's own form (`msg_` + a time-ordered part) to be safe.

### instructions reach typed turns, and are re-read on change

- The standing file in `instructions` was in the system prompt of every request: office turns and a turn typed in
  the TUI (the stand-in logs which marker words reach the system prompt). A subagent's system prompt was not
  checked.
- After the file was edited between turns, the next turn used the new text, both on the stand-in and on the real
  model (it answered the new word, `LOTUS-2`). No restart is needed.
- **New:** with project config off, the project's own `AGENTS.md` is **not** read; with it on, it is. So the office
  must list the working copy's `AGENTS.md` (and `CLAUDE.md`, if the project has one) in `instructions` itself.

### attach --session, typed turns on /event (`terminal-typed-turn`, `terminal-screen-*`)

`opencode attach http://127.0.0.1:<port> --session <id> --dir <working copy>`, run in a pty (120×36), with the
password in `OPENCODE_SERVER_PASSWORD`:
- **It shows the office's session:** the office's earlier turn was on screen (`terminal-screen-attached.txt`).
- **A typed turn** (keys sent to the pty, then Enter) showed on `/event` as a `message.updated` with role `user` and an
  id the office did not send, then `session.idle`. It used the session's last model and agent.
- **An office turn while the TUI is attached** showed live in the TUI. Its permission question showed there as
  "Permission required … Allow once / Allow always / Reject" (`terminal-screen-perm-dialog.txt`). Enter in the TUI
  answered it, and `/event` got `permission.replied {reply: "once"}`; the command ran. So `permission.replied` closes
  the office's copy whichever side answers.
- Note: this run happened while the server still had project config on, from the comparison run. The attach
  client does not run tools, so the results do not depend on it.

### shell.env (`shell-env`)

- The hook runs before every bash call, and its `output.env` is laid **over** the server's environment.
- **Deleting a key does nothing:** the command still saw the server's `XDG_*`. **Setting it works:**
  - `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` set to `""`: programs treat an empty `XDG_*`
    as unset, so git read `~/.gitconfig` as usual;
  - `OPENCODE_CONFIG` and `OPENCODE_DB` set to `""` (a command no longer sees the path of the config file, which will
    hold MCP keys);
  - `OPENCODE_SERVER_PASSWORD` set to `""`: the command saw it empty.
- A command still sees `OPENCODE=1`, `OPENCODE_PID` and the `OPENCODE_DISABLE_*` switches, none of them secret.

### MCP tool names

`<server>_<tool>`: the server `trialmcp` with the tool `write_note` is `trialmcp_write_note`. So the office's server
`office` gives `office_send_message` and so on, as the plan expected.

### skills.paths and skill deny

- `skills.paths: ["/trial/skills"]` listed both trial skills in the system prompt, next to OpenCode's built-in
  `customize-opencode`.
- `OPENCODE_PERMISSION` `skill: {"off-skill": "deny", "customize-opencode": "deny"}` removed both from the system
  prompt. `GET /skill` still lists them; it does not apply permissions.

### export (`export.json`)

`opencode export <session>` (same environment) printed `{info, messages: [{info, parts}]}`, the same shapes as `GET
/session/:id/message`, while the server was running on the same database. Its option `--pure` ("run without external
plugins") would drop the guard; the office never passes it.

### --port 0

`--port 0` takes **4096 if it is free**, else a random port. A second server started while the first held 4096 got
36359. The line `opencode server listening on http://127.0.0.1:<port>` always gives the real port, so the office reads
it from there. Without the password, `/global/health` answered 401.

### Memory per server

| State | Resident memory |
|---|---|
| Started, no request yet | about 270 MB |
| After the first request (config, plugins and MCP loaded) | about 350 MB |
| After about a dozen turns | about 550 MB |
| The local MCP server (a node child) | about 50 MB |

So ten OpenCode employees would take 3.5 to 5.5 GB. This machine has 24 GB, 12 GB of it free during the trial.

### abort (`abort`)

`POST /session/:id/abort` while a bash `sleep 30` ran:
- the sleep was killed, and its tool part completed with `User aborted the command`;
- `session.error {name: "MessageAbortedError"}`, then `session.idle`, within 3 s of the start;
- the command's later effect (a file) never happened.

## Other findings

- **The login.** The owner's key is saved under the provider **`opencode`** ("OpenCode", which is Zen, pay as you go),
  not **`opencode-go`** ("OpenCode Go", the subscription). `opencode auth list` (it prints provider names, not keys)
  shows `OpenCode api`, and `/config/providers` shows only `opencode` connected. OpenCode's log shows an earlier
  request on this login failing with "This model is from OpenCode API, which is billed from your balance. Your
  balance is empty … or switch to an OpenCode Go or free model". So today only the free Zen models work, and the
  default is `opencode/big-pickle`.
- **The default model is the last one used.** With no `model` in the config, a new session took the model most
  recently used on that server (kept in `$XDG_STATE_HOME/opencode/model.json`), not the provider's default: after the
  stand-in runs, a new session went to the stand-in. So the office always writes `model` into the config and sends it
  with every prompt.
- **Title generation** is a model call to a small model (`gpt-5.4-nano` on this provider), made when a session has no
  title. It failed on the empty balance in the owner's own run. The office gives every session a title, and no title
  call was seen.
- **Events.** `/event` sends `server.connected` first, then `plugin.added` (45 of them, OpenCode's built-ins),
  `catalog.updated`, `integration.updated`, `reference.updated`, `session.updated`, `session.status`
  (busy/idle), `message.updated`, `message.part.updated` (text, reasoning, step-start, step-finish, tool with status
  pending/running/completed/error), `message.part.delta` (streamed text), `session.diff`, `permission.asked`,
  `permission.replied`, `question.asked`, `session.error` and `session.idle`. A subagent's events come on the same
  stream with the child's session id.
- **Ids:** `ses_…`, `msg_…`, `evt_…`, `per_…`, `que_…`. `prompt_async` answers 204 with no body.
- **One log file:** every server with the same `XDG_DATA_HOME` writes to `opencode-home/data/opencode/log/opencode.log`.
  The owner's 07:31 run and the trial's are interleaved in it.
- **Snapshots:** OpenCode keeps a git snapshot of the working copy in `opencode-home/data/opencode/snapshot/<project
  id>/<per-path id>`. The project id is the repository's first commit, and there is one folder per working-copy
  path, so two employees on one repository do not share it. It powers undo in the TUI; `snapshot: false` turns it
  off. The trial left one (172 KB) and log lines there.

## Unattended network and install work

Seen with `ss -tnp` sampled every 0.2 to 0.3 s on the server's pid, the debug log, and what appeared on disk.

| Work | When | Switch | After the switch |
|---|---|---|---|
| `npm install @opencode-ai/plugin@1.19.6` from registry.npmjs.org into each config folder (`$XDG_CONFIG_HOME/opencode`) | first start with a config folder that lacks it | none in 1.19.6 (`config.ts` runs it unconditionally, in the background) | **remains, once per config folder**: a restart with it installed made no connection. The office can run the one install itself at setup (step 2). |
| Models list from models.dev into `$XDG_CACHE_HOME/opencode/models.json` (7 MB) | at start | `OPENCODE_DISABLE_MODELS_FETCH=1` | off: OpenCode uses its built-in list (325 providers); no file written, no connection |
| ripgrep (`rg`, 4.5 MB) downloaded into `$XDG_CACHE_HOME/opencode/bin` | first grep or glob, because `rg` is not on this machine's PATH | none; it is skipped when `rg` is on PATH | **remains, once per cache folder**, unless the owner installs ripgrep |
| LSP servers and formatters | when a file of their language is touched | `lsp: false`, `formatter: false` | off; the log says "all LSPs are disabled", "all formatters are disabled" |
| Update check | (not seen) | `autoupdate: false`, `OPENCODE_DISABLE_AUTOUPDATE=1`, both set throughout | no update connection was seen |
| Sharing | on `/share` or `share: auto` | `share: "disabled"` | off |
| Session titles (a model call) | a session without a title | give a title on create | off |
| The model's own API calls, websearch, webfetch | the work | permission levels | as designed |

A restart with the plugin package installed, `OPENCODE_DISABLE_MODELS_FETCH=1` and the switches above made **no
connection off the machine** while starting and loading its config, MCP server and plugins.

## Known limits seen in the trial

- **Two routes run commands without the hook:**
  - `POST /session/:id/shell`, which the TUI's `!command` uses: only `shell.env` ran, and a file was written;
  - `/pty`, a terminal over the server.

  Neither is a tool, so the model cannot call them. Both need the server password, which commands see blanked; the
  boundary already refuses `/proc/<pid>/environ`. The office never calls them, and `!command` typed by the owner in
  the terminal is the owner's own act.
- **The config file holds keys**, and every OpenCode employee runs as the same user. The boundary must refuse
  `opencode-home` from the first step that writes keys into it (step 4), not only from step 9.
- **The server exposes `/global/upgrade`**, behind the password. The office never calls it.

## Not checked

- apply_patch with a real `gpt-` model: no free one on this login. The stand-in shows OpenCode's real apply_patch
  tool blocked and, for the control, applying a patch.
- Whether an MCP server process gets the server password in its environment. It is started by the server, so
  probably yes; step 6 checks it and blanks it in each MCP entry's `environment`.
- OpenCode Go models, and how a Go usage limit looks on `/event`. That needs a Go login; until then the hold for
  OpenCode employees (the per-plan hold of 213c145) cannot be tried for real.
- A turn longer than about a minute, compaction, and `session.status retry`.

## Recordings: `test/fixtures/opencode/`

Each `NAME.events.jsonl` is the raw `/event` stream of one run, one JSON object per line. `NAME.messages.json` is
`GET /session/:id/message` after it. Paths are rewritten (`/trial` for the scratch folder, `/data` for the data
folder). No password, key or account id is in them (checked with grep).

| Files | What |
|---|---|
| `plain-turn` | a whole real-model turn (`big-pickle`), no tools |
| `hook-blocks-tools` | real model: bash, write, edit and an MCP tool, each blocked; read allowed |
| `hook-blocks-subagent` | real model: task → general subagent, whose bash and write are blocked |
| `hook-blocks-apply-patch` | stand-in `gpt-5-stub`: apply_patch blocked, then one applied |
| `hook-sweep`, `hook-sweep-read` | stand-in: every other tool blocked; the `invalid` tool |
| `permissions` | `permission.asked` for bash, edit, external_directory; once, reject with message, once, reject |
| `doom-loop` | `doom_loop` asked, rejected with a message, turn ended with `session.error` |
| `question` | `question.asked` and its reject |
| `office-message-id` | `prompt_async` with `messageID: msg_office_0001` |
| `abort` | abort during a running bash |
| `websearch-standing` | real model: websearch blocked; the standing word after the file changed |
| `grep-glob` | grep and glob run for real (this run downloaded ripgrep) |
| `shell-env` | a command's environment after the guard's `shell.env` |
| `terminal-typed-turn.events.jsonl`, `terminal-screen-*.txt` | the attach run: office turn, typed turn, an office turn whose permission was answered in the TUI; the screen at each point |
| `export.json`, `config-providers.json` | `opencode export` output; `/config/providers` (cut to three models) |
| `trial/` | the scripts and config used: `drive.mjs`, `stub.mjs`, `mcp.mjs`, `tui.mjs`, `office-guard.js`, `opencode.json`, `env.sh`, `start.sh` |
