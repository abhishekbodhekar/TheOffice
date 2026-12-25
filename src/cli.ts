#!/usr/bin/env node
// The office command. Steps 1 to 5 of the build are driven from here.
import { hasToken, loadToken } from "./token.ts";
import { dropSecret, listSecrets, saveSecret } from "./secrets.ts";
import fs from "node:fs";
import path from "node:path";
import { NO_END, Store, type PlanHold } from "./store/store.ts";
import { ENGINE_FOLK, Engine } from "./engine/engine.ts";
import { ClaudeRuntime } from "./runtime/claude.ts";
import { CodexRuntime } from "./runtime/codex.ts";
import { OpenCodeRuntime } from "./runtime/opencode.ts";
import { OpenCodeInfo } from "./runtime/opencode-info.ts";
import { OpenCodeServers } from "./runtime/opencode-server.ts";
import { TerminalRuntime } from "./runtime/terminal.ts";
import { joinViews } from "./runtime/pty-view.ts";
import { RouterRuntime } from "./runtime/router.ts";
import { newId, readJson, readLines, writeJson } from "./store/files.ts";
import { pidStarted } from "./engine/proc.ts";
import { fileURLToPath } from "node:url";
import { WebServer } from "./web/server.ts";
import { askedBackup } from "./backup-asked.ts";
import { backup, restore } from "./backup.ts";
import { update, versionLine } from "./version.ts";
import { MANAGED, MANAGED_ENGINES, engineRows, installEngine, setEnginesRoot, type ManagedEngine } from "./engines.ts";
import { ownerSay, sendMessage } from "./engine/mail.ts";
import { answerAsk, approveHire, declineHire, rosterLine } from "./engine/team.ts";
import { addProject, isGit, projects, repoDir, retireWorkspace } from "./engine/projects.ts";
import { answerPermission } from "./engine/permissions.ts";
import { ENGINES, type Engine as EngineName, type RecordEvent } from "./types.ts";

const HELP = `office: run a lasting team of AI agents.

  office init                               make the data folder, with Michael the floor manager in it
  office project add NAME [--git URL | --plain]   make a project: clone, new git repository, or plain folder
  office project list
  office hire --name N --role "R" [--model M] [--reports-to ID] [--project P] [--instructions "T"] [--runtime terminal|sdk] [--engine claude|codex|opencode] [--permissions ask|auto|all]   (terminal unless you say sdk)
  office hire --request HIRE_ID [--name N] [--model M]   create the employee a hire request asked for
  office decline HIRE_ID ["reason"]         turn a hire request down
  office asks                               everything waiting on the owner
  office answer ASK_ID "text"               answer an employee's question
  office allow PERM_ID [--always]           allow a tool call an employee is waiting on
  office deny PERM_ID ["reason"]            deny it
  office delete ID                          remove an employee for good (its branch is kept when it holds work)
  office pause ["reason"] | office resume   stop handing out turns on the whole floor, and start again (resume also ends a hold at a plan's usage limit)
  office permissions [ask|auto|all]         how tool calls are checked: ask the owner, Claude Code's classifier, or no checks
  office secret list | set NAME ["what it is for"] | drop NAME   keys for the employees' work; set reads the value from its input, never from the command line
  office interrupt ID                       cut an employee's running turn
  office compact ID                         shrink its context before its next turn
  office clear ID                           end its session and start a fresh one from its handoff notes
  office schedule add ID --every MINUTES "text"   a recurring message to an employee
  office schedule list | drop SCHEDULE_ID
  office usage                              tokens and estimated cost per employee
  office engines                            the engines employees run on: tested, in use, newer on npm
  office engines install codex|opencode     install the office's own copy of the tested version
  office backup [--out FILE] [--wait SECONDS]   one backup file of the whole office (safe while the server runs)
  office restore FILE [--replace]           restore a backup into the data folder, and print the report
  office tree                               the team by reporting line, with live state
  office tasks                              the shared task list
  office list                               every employee with its state
  office say ID "text" [--attach FILE]...   give an employee work, as the owner
  office show ID [--session S] [--follow]   the employee's whole conversation
  office sessions ID                        its current and past sessions
  office feed [--to owner] [--work W]       every message between employees, oldest first
  office reply MESSAGE_ID "text" [--type inform]   answer mail an employee sent to the owner
  office set ID [--status active|paused|stopped|archived] [--reports-to ID|owner] [--role R] [--instructions T] [--model M] [--project P] [--runtime sdk|terminal] [--permissions ask|auto|all|office]
  office version                            which version this is
  office update [VERSION]                   move to the newest version (or the one named, such as v1.0.0) and run the installer again
  office serve                              run the office

The data folder is OFFICE_DATA, or --data DIR, or ./data.`;

function levelOf(v: string | undefined): "ask" | "auto" | "all" | undefined {
  if (v === undefined || v === "office") return undefined;
  if (v !== "ask" && v !== "auto" && v !== "all") fail("--permissions is one of ask, auto, all, office");
  return v;
}

function runtimeOf(v: string | undefined): "sdk" | "terminal" | undefined {
  if (v === undefined) return undefined;
  if (v !== "sdk" && v !== "terminal") fail("--runtime is sdk or terminal");
  return v;
}

function engineOf(v: string | undefined): EngineName | undefined {
  if (v === undefined) return undefined;
  if (!(ENGINES as readonly string[]).includes(v)) fail("--engine is claude, codex or opencode");
  return v as EngineName;
}

function fail(msg: string): never {
  console.error(`office: ${msg}`);
  process.exit(1);
}

function parse(argv: string[]) {
  const flags: Record<string, string[]> = {};
  const rest: string[] = [];
  const bool = new Set(["follow", "help", "always", "plain", "replace"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (bool.has(k)) (flags[k] ??= []).push("true");
      else {
        const v = argv[++i];
        if (v === undefined) fail(`--${k} needs a value`);
        (flags[k] ??= []).push(v);
      }
    } else rest.push(a);
  }
  return { flags, rest, one: (k: string) => flags[k]?.at(-1) };
}

export function showEvent(e: RecordEvent): string {
  const t = e.t.slice(11, 19);
  switch (e.type) {
    case "wake": return `\n[${t}] WAKE (${e.sources.join(", ")})\n${e.text}`;
    case "turn_started": return `[${t}] turn started · session ${e.sessionId} · ${e.model}${e.resumed ? " · resumed" : " · new"}`;
    case "text": return `[${t}] ${e.text}`;
    case "tool_use": return `[${t}] tool ${e.name} ${JSON.stringify(e.input).slice(0, 300)}`;
    case "tool_result": return `[${t}]   -> ${e.isError ? "ERROR " : ""}${e.content.slice(0, 300).replace(/\n/g, " ⏎ ")}${e.content.length > 300 || e.truncated ? " …" : ""}`;
    case "turn_ended": return `[${t}] turn ended · ${(e.durationMs / 1000).toFixed(1)} s · $${e.costUsd.toFixed(4)} · context ${e.contextTokens ?? "?"} tokens`;
    case "turn_failed": return `[${t}] TURN FAILED${e.interrupted ? " (interrupted)" : ""}: ${e.error}`;
    case "compacted": return `[${t}] context compacted · ${e.preTokens} -> ${e.postTokens ?? "?"} tokens`;
    case "guard": return `[${t}] GUARDRAIL (${e.rule}, level ${e.level}): ${e.text}`;
  }
}

/** `office engines` and `office engines install NAME`. */
async function engines(rest: string[]): Promise<void> {
  if (rest[0] === "install") {
    const name = rest[1] as ManagedEngine;
    if (!MANAGED_ENGINES.includes(name)) fail(`install which engine? ${MANAGED_ENGINES.join(" or ")}`);
    console.log(`Installing ${MANAGED[name].npm}@${MANAGED[name].version} for the office…`);
    try { console.log(`Installed: ${await installEngine(name)}`); }
    catch (e) { fail(String((e as Error)?.message ?? e)); }
    return;
  }
  if (rest[0]) fail(`unknown: office engines ${rest[0]}. Try: office engines, or office engines install codex|opencode`);
  for (const r of await engineRows()) {
    const now = r.engine === "claude" ? r.version : r.program ? `${r.version ?? "?"} (${r.from === "office" ? "the office's own copy" : r.from === "env" ? "named in the environment" : r.program})` : "not installed";
    console.log(`${r.engine.padEnd(9)} tested ${r.tested.padEnd(9)} in use: ${now}${r.newer ? `   newer on npm: ${r.newer}` : ""}${r.kept.length ? `   kept: ${r.kept.join(", ")}` : ""}`);
    if (r.note) console.log(`          ${r.note}`);
  }
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const { flags, rest, one } = parse(argv);
  if (!cmd || cmd === "help" || flags.help) return console.log(HELP);
  if (cmd === "version") return console.log(versionLine());
  if (cmd === "update") process.exit(update(rest[0], (l) => console.log(l)));
  const store = new Store(one("data") ?? process.env.OFFICE_DATA ?? "data");
  setEnginesRoot(store.p("engines"));
  if (cmd === "engines") return engines(rest);
  if (cmd === "restore") {
    if (!rest[0]) fail("restore needs a backup file");
    const report = restore(rest[0], store.root, { replace: Boolean(flags.replace), say: (l) => console.log(l) });
    console.log(JSON.stringify({ ...report, missing: report.missing.slice(0, 50), changed: report.changed.slice(0, 50) }, null, 2));
    if (report.projects.notCloned.length) console.log(`${report.projects.notCloned.length} project(s) could not be cloned: see "next" above.`);
    console.log(report.ok ? "RESTORE OK: everything in the backup is present and unchanged." : "RESTORE INCOMPLETE: read the report above.");
    process.exit(report.ok ? 0 : 2);
  }
  if (cmd === "init") {
    store.init();
    const fm = store.ensureFloorManager();
    return console.log(`Data folder ready: ${store.root}\n${fm.name}, the floor manager, is on the floor (${fm.id}, model ${fm.model}).`);
  }
  if (!store.isInitialised()) fail(`no office in ${store.root}; run "office init" first`);
  store.ensureFloorManager(); // an office made before the floor manager came with it
  const need = (id: string | undefined) => {
    if (!id) fail("give an employee id");
    const e = store.employee(id) ?? store.employees().find((x) => x.name.toLowerCase() === id.toLowerCase());
    return e ?? fail(`no such employee: ${id}`);
  };

  switch (cmd) {
    case "hire": {
      if (one("request")) {
        const e = approveHire(store, one("request")!, {
          name: one("name"), role: one("role"), model: one("model"), instructions: one("instructions"),
          reportsTo: one("reports-to") ? (one("reports-to") === "owner" ? "owner" : need(one("reports-to")).id) : undefined,
        });
        return console.log(e.id);
      }
      const name = one("name"), role = one("role");
      if (!name || !role) fail("hire needs --name and --role");
      const e = store.addEmployee({
        name, role, model: one("model"), instructions: one("instructions"),
        reportsTo: one("reports-to") ? need(one("reports-to")).id : "owner",
        project: one("project") ?? null, runtime: runtimeOf(one("runtime")), permissions: levelOf(one("permissions")),
        engine: engineOf(one("engine")),
      });
      return console.log(e.id);
    }
    case "list": {
      for (const e of store.employees()) {
        const st = store.state(e.id);
        const live = st.lock ? "running" : e.status === "active" ? "idle" : e.status;
        console.log(`${e.id}  ${e.name}  [${live}]  reports to ${e.reportsTo}  model ${e.model}  turns ${st.turns}  waiting ${store.waitingCount(e.id)}  context ${st.contextTokens ?? "-"}${st.lastError ? `  last error: ${st.lastError.slice(0, 80)}` : ""}`);
      }
      return;
    }
    case "say": {
      const e = need(rest[0]);
      const text = rest.slice(1).join(" ");
      if (!text && !flags.attach) fail("say needs text or a file");
      const id = newId("m");
      const attachments = (flags.attach ?? []).map((f) => {
        if (!fs.existsSync(f)) fail(`no such file: ${f}`);
        return store.saveUpload(e.id, id, path.resolve(f));
      });
      ownerSay(store, e.id, text || "(files attached)", attachments, id);
      return console.log(`Queued ${id} for ${e.name}.`);
    }
    case "project": {
      if (rest[0] === "add") {
        if (!rest[1]) fail("project add needs a name");
        addProject(store, rest[1], { git: one("git"), plain: Boolean(flags.plain) });
        return console.log(`Project ${rest[1]} is ready.`);
      }
      for (const p of projects(store)) {
        const on = store.employees().filter((e) => e.project === p && e.status !== "archived").map((e) => e.name);
        console.log(`${p}  ${isGit(repoDir(store, p)) ? "git" : "plain folder"}  employees: ${on.join(", ") || "-"}`);
      }
      return;
    }
    case "allow":
    case "deny": {
      if (!rest[0]) fail(`${cmd} needs a permission question id`);
      answerPermission(store, rest[0], cmd === "allow", { always: Boolean(flags.always), reason: rest.slice(1).join(" ") || undefined });
      return console.log(cmd === "allow" ? "Allowed." : "Denied.");
    }
    case "backup": {
      const wait = one("wait") ? Number(one("wait")) * 1000 : undefined;
      const r = await backup(store, { out: one("out"), waitMs: wait, pidStarted, say: (l) => console.log(l) });
      const c = r.manifest.counts;
      console.log(`${c.employees} employees, ${c.messages} messages, ${c.tasks} tasks, ${c.sessions} sessions.${r.manifest.interrupted.length ? ` Cut for the backup: ${r.manifest.interrupted.join(", ")}.` : ""}`);
      return;
    }
    case "delete": {
      const e = need(rest[0]);
      if (e.isFloorManager) fail("the floor manager cannot be deleted");
      store.updateEmployee(e.id, { status: "archived" });
      store.addControl("interrupt", e.id);
      for (let i = 0; i < 100 && store.state(e.id).lock && readJson(store.p("server.lock"), null); i++) await new Promise((r) => setTimeout(r, 300));
      const branch = retireWorkspace(store, e);
      store.dropEmployee(e.id);
      return console.log(`${e.name} (${e.id}) is deleted.${branch ? ` Its work is kept on the git branch ${branch} of project ${e.project}.` : ""}`);
    }
    case "permissions": {
      if (!rest[0]) return console.log(store.settings().permissions);
      if (!["ask", "auto", "all"].includes(rest[0])) fail("permissions is one of ask, auto, all");
      store.saveSettings({ ...store.settings(), permissions: rest[0] as "ask" | "auto" | "all" });
      store.log("settings-changed", { by: "owner", permissions: rest[0] });
      return console.log(`Permissions are now "${rest[0]}". Each employee follows it from its next turn.`);
    }
    case "secret": {
      const [what, name] = rest;
      if (what === "list" || !what) {
        const list = listSecrets(store);
        if (!list.length) return console.log("No secrets are saved.");
        for (const x of list) console.log(`${x.name}${x.set ? "" : "  (no value on this machine)"}${x.note ? `  - ${x.note}` : ""}`);
        return;
      }
      if (!name) fail(`secret ${what} needs a name`);
      if (what === "drop") {
        if (!dropSecret(store, name)) fail(`no such secret: ${name}`);
        store.log("secret-removed", { by: "owner", name });
        return console.log(`${name} is removed.`);
      }
      if (what !== "set") fail("secret is one of list, set, drop");
      // The value comes from the input (a pipe, or typed and ended with Ctrl+D), so it is not left in the shell's history.
      if (process.stdin.isTTY) console.error(`Type or paste the value of ${name}, then Enter and Ctrl+D:`);
      let value = "";
      for await (const d of process.stdin) value += d;
      try { saveSecret(store, name, value.replace(/\r?\n$/, ""), rest.slice(2).join(" ")); } catch (e) { fail((e as Error).message); }
      store.log("secret-saved", { by: "owner", name });
      return console.log(`${name} is saved. Employees use it with: office-secret run ${name} -- <command>`);
    }
    case "pause":
      store.setPause({ until: NO_END, reason: rest[0] || "paused by the owner", by: "owner" });
      store.log("floor-paused", { by: "owner" });
      return console.log("The floor is paused: running turns end, no new turn starts. `office resume` starts it again.");
    case "resume": {
      store.setPause(null);
      store.log("floor-resumed", { by: "owner" });
      // Resume starts everything, a plan held at its usage limit too; if it is still at its limit, the next turn holds it again.
      for (const [eng, hold] of Object.entries(store.planHolds()) as [EngineName, PlanHold][]) {
        store.setPlanHold(eng, null);
        store.log("plan-resumed", { engine: eng, after: hold.reason, by: "owner" });
      }
      return console.log("The floor runs again.");
    }
    case "interrupt":
    case "compact":
    case "clear": {
      const e = need(rest[0]);
      store.addControl(cmd, e.id);
      return console.log(`Sent: ${cmd} ${e.name}. The running server acts on it within a second.`);
    }
    case "schedule": {
      const list = store.schedules();
      if (rest[0] === "add") {
        const e = need(rest[1]);
        const every = Number(one("every"));
        const text = rest.slice(2).join(" ");
        if (!(every >= 1) || !text) fail("schedule add needs an employee, --every MINUTES (1 or more) and the text");
        const s = { id: newId("sch"), employee: e.id, everyMinutes: every, text, createdAt: new Date().toISOString() };
        store.saveSchedules([...list, s]);
        return console.log(`${s.id}: every ${every} min to ${e.name}.`);
      }
      if (rest[0] === "drop") {
        if (!list.some((s) => s.id === rest[1])) fail(`no such schedule: ${rest[1]}`);
        store.saveSchedules(list.filter((s) => s.id !== rest[1]));
        return console.log("Schedule dropped.");
      }
      const fired = store.scheduleState();
      for (const s of list) console.log(`${s.id}  every ${s.everyMinutes} min  to ${store.employee(s.employee)?.name ?? s.employee}  last fired ${fired[s.id] ?? "never"}\n  ${s.text}`);
      return;
    }
    case "usage": {
      const rows = readLines<{ employee: string; costUsd: number; input: number; output: number; cacheRead: number; cacheWrite: number }>(store.p("usage.jsonl"));
      const by = new Map<string, { turns: number; cost: number; input: number; output: number; cache: number }>();
      for (const r of rows) {
        const x = by.get(r.employee) ?? { turns: 0, cost: 0, input: 0, output: 0, cache: 0 };
        x.turns++; x.cost += r.costUsd ?? 0; x.input += r.input ?? 0; x.output += r.output ?? 0; x.cache += (r.cacheRead ?? 0) + (r.cacheWrite ?? 0);
        by.set(r.employee, x);
      }
      let total = 0;
      for (const [id, x] of by) {
        total += x.cost;
        console.log(`${store.employee(id)?.name ?? id}  turns ${x.turns}  input ${x.input}  output ${x.output}  cached ${x.cache}  est. ${x.cost > 0 || x.input + x.output === 0 ? `$${x.cost.toFixed(4)}` : "not reported"}`);
      }
      const pause = store.pause();
      console.log(`Total est. $${total.toFixed(4)} (an estimate at API prices; a Claude plan is not billed per token; terminal employees report tokens only).${pause ? `\nThe floor is paused until ${pause.until}: ${pause.reason}.` : ""}`);
      for (const [eng, hold] of Object.entries(store.planHolds()) as [EngineName, PlanHold][]) {
        if (Date.parse(hold.until) > Date.now()) console.log(`${ENGINE_FOLK[eng]} wait until ${hold.until}: ${hold.reason}.`);
      }
      return;
    }
    case "decline": {
      if (!rest[0]) fail("decline needs a hire request id");
      declineHire(store, rest[0], rest.slice(1).join(" "));
      return console.log("Declined; the asker was told.");
    }
    case "asks": {
      const name = (x: string) => store.employee(x)?.name ?? x;
      const hires = store.hireRequests().filter((h) => h.status === "open");
      const asks = store.askRequests().filter((a) => a.status === "open");
      for (const h of hires) console.log(`HIRE ${h.id}  from ${name(h.from)}\n  role: ${h.role}\n  reason: ${h.reason}\n  reports to: ${h.reportsTo === "owner" ? "owner" : name(h.reportsTo)}${h.name ? `\n  suggested name: ${h.name}` : ""}\n  -> office hire --request ${h.id} --name NAME   |   office decline ${h.id} "reason"\n`);
      for (const a of asks) console.log(`QUESTION ${a.id}  from ${name(a.from)}\n  ${a.question}${a.choices.length ? `\n  choices: ${a.choices.join(" | ")}` : ""}\n  -> office answer ${a.id} "text"\n`);
      const perms = store.permissionRequests().filter((p) => p.status === "open");
      for (const p of perms) console.log(`PERMISSION ${p.id}  from ${name(p.from)}\n  wants to use ${p.tool}: ${p.input.slice(0, 400)}\n  -> office allow ${p.id}   |   office allow ${p.id} --always (adds the rule ${p.rule})   |   office deny ${p.id} "reason"\n`);
      const mail = store.messages().filter((m) => m.to === "owner");
      if (mail.length) console.log(`MAIL to the owner: ${mail.length} message(s). See: office feed --to owner`);
      if (!hires.length && !asks.length && !perms.length && !mail.length) console.log("Nothing is waiting on you.");
      return;
    }
    case "answer": {
      if (!rest[0] || !rest[1]) fail("answer needs a question id and the answer");
      answerAsk(store, rest[0], rest.slice(1).join(" "));
      return console.log("Answered; the employee will be woken.");
    }
    case "tree": {
      const all = store.employees().filter((e) => e.status !== "archived");
      const walk = (boss: string, depth: number) => {
        for (const e of all.filter((x) => x.reportsTo === boss)) {
          console.log(`${"  ".repeat(depth)}${rosterLine(store, e)}${e.isFloorManager ? " · FLOOR MANAGER" : ""}`);
          walk(e.id, depth + 1);
        }
      };
      console.log("owner");
      walk("owner", 1);
      return;
    }
    case "tasks": {
      for (const t of store.tasks()) console.log(`${t.id}  ${t.status}  owner ${t.owner ? (store.employee(t.owner)?.name ?? t.owner) : "-"}  ${t.title}${t.note ? `\n    ${t.note}` : ""}`);
      return;
    }
    case "feed": {
      const name = (x: string) => (x === "owner" || x === "office" ? x : (store.employee(x)?.name ?? x));
      for (const m of store.messages()) {
        if (one("to") && m.to !== one("to") && name(m.to).toLowerCase() !== one("to")!.toLowerCase()) continue;
        if (one("work") && m.work !== one("work")) continue;
        console.log(`[${m.time.slice(0, 19)}] ${m.id}  ${name(m.from)} -> ${name(m.to)}  ${m.type}  work:${m.work}  hop ${m.hops}\n  ${m.subject}\n  ${m.body.replace(/\n/g, "\n  ")}\n`);
      }
      return;
    }
    case "reply": {
      const parent = rest[0] ? store.message(rest[0]) : undefined;
      if (!parent) fail("reply needs the id of a message sent to the owner");
      const r = sendMessage(store, "owner", {
        to: parent.from, type: one("type") ?? "inform", subject: `Re: ${parent.subject}`.slice(0, 200),
        body: rest.slice(1).join(" "), replyTo: parent.id,
      });
      if (!r.ok) fail(r.reason);
      return console.log(`Sent ${r.message.id}.`);
    }
    case "sessions": {
      const e = need(rest[0]);
      const st = store.state(e.id);
      console.log(`current: ${st.sessionId ?? "(none yet)"}`);
      for (const s of st.pastSessions) console.log(`past:    ${s}`);
      return;
    }
    case "set": {
      const e = need(rest[0]);
      const status = one("status");
      if (status && !["active", "paused", "stopped", "archived"].includes(status)) fail("--status is one of active|paused|stopped|archived");
      const change: Record<string, unknown> = {};
      if (status) change.status = status;
      if (one("reports-to")) change.reportsTo = one("reports-to") === "owner" ? "owner" : need(one("reports-to")).id;
      if (one("role")) change.role = one("role");
      if (one("instructions")) change.instructions = one("instructions");
      if (one("model")) change.model = one("model");
      if (one("runtime")) change.runtime = runtimeOf(one("runtime"));
      if (one("engine")) fail("an employee's engine is set at hire and cannot be changed");
      if (one("permissions")) change.permissions = levelOf(one("permissions"));
      if (one("project")) change.project = one("project") === "none" ? null : one("project");
      if (!Object.keys(change).length) fail("set needs something to change");
      store.updateEmployee(e.id, change as never);
      if (status === "active") store.setState(e.id, { failures: 0, retryAt: null });
      return console.log(`${e.name} updated: ${Object.keys(change).join(", ")}.`);
    }
    case "show": {
      const e = need(rest[0]);
      let session = one("session") ?? store.state(e.id).sessionId;
      let seen = 0;
      const print = () => {
        const all = store.readRecord(e.id, session);
        for (const ev of all.slice(seen)) console.log(showEvent(ev));
        seen = all.length;
      };
      print();
      if (!flags.follow) return;
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        const cur = one("session") ?? store.state(e.id).sessionId;
        if (cur !== session) { session = cur; seen = 0; }
        print();
      }
    }
    case "serve": {
      loadToken(store);
      if (!hasToken()) console.log("No Claude token is set: terminal employees use the office's own Claude login (run /login once in a terminal). Employees that run as SDK need a token; save one in Settings.");
      // One server per data folder.
      const lockFile = store.p("server.lock");
      const old = readJson<{ pid: number; started: string | null } | null>(lockFile, null);
      if (old && old.pid !== process.pid && old.started && pidStarted(old.pid) === old.started) {
        fail(`another office server (pid ${old.pid}) already runs on ${store.root}`);
      }
      writeJson(lockFile, { pid: process.pid, started: pidStarted(process.pid) });
      let web: WebServer | null = null;
      const terminals = new TerminalRuntime();
      const codex = new CodexRuntime();
      // OpenCode employees: their turns run on their own `opencode serve`, held by the office's guard and levels.
      // The Settings page asks OpenCode through the same servers, so leftovers and the shutdown cover its short-lived one.
      const opencodeServers = new OpenCodeServers();
      const opencode = new OpenCodeRuntime({ servers: opencodeServers });
      const engine = new Engine(store, new RouterRuntime(new ClaudeRuntime(), terminals, codex, opencode), {
        onEvent: (id, ev) => {
          web?.onRecord(id, ev);
          if (ev.type !== "text" && ev.type !== "tool_result") console.log(`${id} ${showEvent(ev).trim().split("\n")[0]}`);
        },
      });
      // Backups employees ask for are made here, with or without the browser pages.
      let ownBusy = false;
      setInterval(() => {
        try { void (web ? web.backupAsked() : askedBackup(store, engine, { busy: () => ownBusy, set: (b) => { ownBusy = b; } })); }
        catch (e) { store.log("backup-failed", { error: String((e as Error)?.message ?? e).slice(0, 300) }); }
      }, 15_000).unref();
      // The browser. OFFICE_PORT=0 switches it off.
      const port = Number(process.env.OFFICE_PORT ?? 4700);
      if (port > 0) {
        web = new WebServer(store, engine, {
          // Claude Code's terminals, Codex's terminal app viewing a Codex employee's own app-server, and OpenCode's
          // viewing an OpenCode employee's kept server.
          terminals: joinViews(terminals, codex, opencode),
          // A login made in Settings reaches the kept terminal servers too: each starts again once it is idle.
          opencode: new OpenCodeInfo({ servers: opencodeServers, configDir: () => store.claudeHome(), onLoginChanged: () => opencode.loginChanged() }),
          host: process.env.OFFICE_HOST ?? "127.0.0.1", port,
          staticDir: path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web", "dist"),
        });
        // The owner's name and first password come from the service's settings, once.
        if (!web.auth.isSet() && process.env.OFFICE_USER && process.env.OFFICE_PASSWORD) {
          web.auth.setOwner(process.env.OFFICE_USER, process.env.OFFICE_PASSWORD);
        }
        delete process.env.OFFICE_PASSWORD; // nothing the server starts may read it
        const at = await web.listen();
        console.log(`Browser: http://${at.host}:${at.port}${web.auth.isSet() ? "" : "  (no owner yet: start once with OFFICE_USER and OFFICE_PASSWORD set)"}`);
      }
      engine.start();
      console.log(`The Office is running. Data: ${store.root}. Run ${engine.serverRunId}.`);
      let closing = false;
      const close = async () => {
        if (closing) return;
        closing = true;
        console.log("Stopping: cutting running turns.");
        // A stop that hangs must still end: the service manager would otherwise wait and then kill hard.
        setTimeout(() => process.exit(0), 20_000).unref();
        try { await engine.stop(); await web?.close(); } catch (e) { console.error(`[office] while stopping: ${String((e as Error)?.message ?? e)}`); }
        fs.rmSync(lockFile, { force: true });
        process.exit(0);
      };
      // A fault in one request or one timer is written down and the server carries on: ending here would cut every running turn.
      process.on("unhandledRejection", (e) => { console.error(`[office] unhandled: ${String((e as Error)?.stack ?? e).slice(0, 2000)}`); try { store.log("server-fault", { error: String((e as Error)?.message ?? e).slice(0, 500) }); } catch { /* the log itself failed */ } });
      process.on("uncaughtException", (e) => { console.error(`[office] uncaught: ${String(e?.stack ?? e).slice(0, 2000)}`); try { store.log("server-fault", { error: String(e?.message ?? e).slice(0, 500) }); } catch { /* the log itself failed */ } });
      process.on("SIGINT", close);
      process.on("SIGTERM", close);
      return;
    }
    default:
      fail(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

main().catch((e) => fail(String(e?.message ?? e)));
