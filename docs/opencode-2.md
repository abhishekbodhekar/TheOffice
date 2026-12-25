# OpenCode 2.x: what a move would take

A finding, 25 December 2026. Nothing is built. The office runs OpenCode 1.19.6 (npm `opencode-ai`), the last 1.x
version, published 17 November 2026. OpenCode now continues as 2.x (npm `@opencode/cli`, 2.6.7 when this was written).

Everything here was **read** from OpenCode's source at the tags `v1.19.6` and `v2.6.7`. OpenCode 2.x was not
installed or run, so each behaviour below still has to be seen in a trial.

## Recommendation

**Stay on 1.19.6 for now, and do not raise the version number alone: it cannot work.** 2.x has a new server
protocol, a new plugin interface and no `opencode attach`. The office's OpenCode adapter would have to be largely
rewritten.

Plan the move as its own job, starting with a trial, when one of these happens:

- a model or provider the office needs stops working on 1.19.6;
- a security problem is found in 1.19.6 (no statement was found on how long 1.x gets fixes);
- the owner wants something only 2.x has.

1.19.6 keeps working until a provider changes something under it. The risk of waiting is that such a break comes
without warning, and the OpenCode employees stop until the move is done. Claude and Codex employees are not affected.

## What breaks

| What the office uses in 1.19.6 | In 2.6.7 |
|---|---|
| `opencode serve --hostname --port 0` | Stays. The line with the address now reads `server listening on <url>`, without `opencode` in front. `--log-level WARN` is probably refused; `OPENCODE_LOG_LEVEL` sets it. |
| `opencode attach <url> --session --dir` (the Terminal tab) | Gone. The main command takes `--server <url> --session <id>`. An unknown session id starts a new session. |
| `POST /session`, `GET /session/:id` | `/api/session`, `/api/session/{id}`, with other bodies; answers are wrapped in `data`. |
| `POST /session/:id/prompt_async` | `POST /api/session/{id}/prompt`. The model is no longer sent with the prompt. |
| `POST /session/:id/abort` | `POST /api/session/{id}/interrupt`. |
| `POST /permission/:id/reply` | `POST /api/session/{id}/permission/{request}/reply`, with `decision` in the body. |
| `/config/providers`, `/provider`, `/provider/auth` | `/api/provider`, `/api/model`, `/api/integration`. |
| `PUT` and `DELETE /auth/:provider` (the key login) | `/api/integration/{id}/connect/key`, and `/api/credential/{id}` to remove. |
| Turn end: `session.idle` | Still declared, but nothing in the server's source was found to send it. Use `session.execution.succeeded`, `.failed` and `.interrupted`. |
| `message.updated`, `message.part.updated` | Gone. Separate events for text, tools and steps; tokens and cost come with `session.step.ended`. |
| `session.error`, `session.compacted`, `session.updated` | Gone, each replaced by several narrower events. |
| `question.asked` | Gone. A question is now a form (`form.created`), answered on its own route. |
| The guard plugin: `tool.execute.before`, `shell.env` | A 1.x plugin does not load. The new interface has `execute.before` (throwing still stops the call) and a hook before a shell starts. |
| Tool names and fields the boundary judges | `bash` is `shell`, `filePath` is `path`, `apply_patch` is `patch`. |
| `OPENCODE_PERMISSION` (the permission levels) | Gone, and ignored without a word. Rules go in the config or on the session. |
| `OPENCODE_DISABLE_EXTERNAL_SKILLS` | Gone. No replacement was found. |
| `auth.json` (the office's login) | Read once, into each database. Later changes to the file are not seen. |
| Conversations in the database | Moved to new tables on the first start. OpenCode's migrations go one way. |

These stay: the password on the server, `OPENCODE_CONFIG`, `OPENCODE_DB`, the 1.x config file (translated when
read), a single SQLite file, and the MIT licence.

## What needs the most care

1. **The file boundary.** The guard has to be written again and proved again, tool by tool, before any other code,
   as step 0 of `docs/opencode-plan.md` did. The office's refusal to send a turn until the guard has said hello
   must stay: with it, a guard that does not load means no turns, not turns without a guard.
2. **Code Mode.** 2.x has an `execute` tool that runs a script. With the flag `full_codemode` on, a script can write
   files, and no call to the guard for each such write was found. The flag is off in released builds. The office
   should also deny `execute` itself.
3. **Permission levels** must move from `OPENCODE_PERMISSION` to rules on the session. A test must show that a level
   takes effect, because the old way fails silently.
   Folders outside the project are also open by default in 2.x, where 1.x asked: the rules must ask for them again.
4. **The login.** `auth.json` is shared by all OpenCode employees today. In 2.x each employee's own database would
   hold the login, so logging in or out has to reach every one of them. `GET /api/credential` also gives back the
   key itself, so employees must not reach that route. Backups already empty the `credential` table.
5. **The way back.** Once 2.x has opened an employee's database, 1.19.6 may not be able to use it. The office must keep
   a copy of each database from before its first 2.x start, or start OpenCode employees on new conversations.
6. **2.x is still moving.** Event and message fields were renamed again in 2.1.0. Pin one exact version, as now.

## Size

About the size of the first OpenCode job (steps 0 to 10 in `docs/opencode-plan.md`), a little less on the office's
side, since the bridge, the Settings page, the Engines page and the tests' scenarios are there already.

| Part | Today | Work |
|---|---|---|
| `src/runtime/opencode.ts` (turns, events, terminal) | 1,139 lines | Mostly new |
| `src/runtime/opencode-server.ts`, `-home.ts`, `-info.ts` | 952 lines | About half: start, settings, login, model list |
| `src/runtime/opencode-guard.mjs` | 54 lines | New |
| `test/fake-opencode.mjs` (the stand-in server) | 815 lines | New, from recordings of the real one |
| The OpenCode tests | 2,234 lines | Scenarios stay; the details change |

Steps, each reviewed on its own:

1. **Trial, a hard gate.** Real 2.x in a throwaway folder with a stand-in model: the guard stops every kind of tool
   call, the levels hold, a turn's end is seen, the terminal joins a conversation. If the guard cannot hold, stop.
2. The stand-in server, made from the trial's recordings.
3. Server start, settings, login and guard.
4. Turns, permissions, questions and usage.
5. The Terminal tab.
6. Moving conversations and logins over, tried on copies; backups.
7. Settings, docs, and a live check, which needs the owner's OpenCode login.

The office should hold one OpenCode version at a time. Supporting 1.x and 2.x side by side would mean two adapters.

## Not known

- How 2.x behaves when run: nothing was run.
- Whether 1.19.6 can open a database that 2.x has changed.
- How long 1.x will be supported.

Sources: github.com/anomalyco/opencode at the two tags (`packages/protocol/openapi.json`,
`packages/schema/src/session-event.ts`, `packages/plugin`, `packages/core`, `packages/cli`), and OpenCode's own guide,
https://opencode.ai/docs/migrate-v1.
