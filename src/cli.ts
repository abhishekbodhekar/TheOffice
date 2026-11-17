#!/usr/bin/env node
// The office command. Steps 1 to 5 of the build are driven from here.
import fs from "node:fs";
import path from "node:path";
import { Store } from "./store/store.ts";
import { Engine } from "./engine/engine.ts";
import { ClaudeRuntime } from "./runtime/claude.ts";
import { newId, readJson, writeJson } from "./store/files.ts";
import { pidStarted } from "./engine/proc.ts";
import { ownerSay, sendMessage } from "./engine/mail.ts";
import { answerAsk, approveHire, declineHire, rosterLine } from "./engine/team.ts";
import { addProject, isGit, projects, repoDir } from "./engine/projects.ts";
import { answerPermission } from "./engine/permissions.ts";
import type { RecordEvent } from "./types.ts";

const HELP = `office: run a lasting team of AI agents.

  office init                               make the data folder
  office project add NAME [--git URL | --plain]   make a project: clone, new git repository, or plain folder
  office project list
  office hire --name N --role "R" [--model M] [--reports-to ID] [--project P] [--instructions "T"] [--floor-manager]
  office hire --request HIRE_ID [--name N] [--model M]   create the employee a hire request asked for
  office decline HIRE_ID ["reason"]         turn a hire request down
  office asks                               everything waiting on the owner
  office answer ASK_ID "text"               answer an employee's question
  office allow PERM_ID [--always]           allow a tool call an employee is waiting on
  office deny PERM_ID ["reason"]            deny it
  office tree                               the team by reporting line, with live state
  office tasks                              the shared task list
  office list                               every employee with its state
  office say ID "text" [--attach FILE]...   give an employee work, as the owner
  office show ID [--session S] [--follow]   the employee's whole conversation
  office sessions ID                        its current and past sessions
  office feed [--to owner] [--work W]       every message between employees, oldest first
  office reply MESSAGE_ID "text" [--type inform]   answer mail an employee sent to the owner
  office set ID [--status active|paused|stopped|archived] [--reports-to ID|owner] [--role R] [--instructions T] [--model M] [--project P]
  office serve                              run the office (needs CLAUDE_CODE_OAUTH_TOKEN)

The data folder is OFFICE_DATA, or --data DIR, or ./data.`;

function fail(msg: string): never {
  console.error(`office: ${msg}`);
  process.exit(1);
}

function parse(argv: string[]) {
  const flags: Record<string, string[]> = {};
  const rest: string[] = [];
  const bool = new Set(["follow", "floor-manager", "help", "always", "plain"]);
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
  }
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const { flags, rest, one } = parse(argv);
  if (!cmd || cmd === "help" || flags.help) return console.log(HELP);
  const store = new Store(one("data") ?? process.env.OFFICE_DATA ?? "data");
  if (cmd === "init") {
    store.init();
    return console.log(`Data folder ready: ${store.root}`);
  }
  if (!store.isInitialised()) fail(`no office in ${store.root}; run "office init" first`);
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
        isFloorManager: Boolean(flags["floor-manager"]), project: one("project") ?? null,
      });
      return console.log(e.id);
    }
    case "list": {
      for (const e of store.employees()) {
        const st = store.state(e.id);
        const live = st.lock ? "running" : e.status === "active" ? "idle" : e.status;
        console.log(`${e.id}  ${e.name}  [${live}]  reports to ${e.reportsTo}  model ${e.model}  turns ${st.turns}  waiting ${store.queue(e.id).length}  context ${st.contextTokens ?? "-"}${st.lastError ? `  last error: ${st.lastError.slice(0, 80)}` : ""}`);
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
      if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) fail("CLAUDE_CODE_OAUTH_TOKEN is not set");
      // One server per data folder.
      const lockFile = store.p("server.lock");
      const old = readJson<{ pid: number; started: string | null } | null>(lockFile, null);
      if (old && old.pid !== process.pid && old.started && pidStarted(old.pid) === old.started) {
        fail(`another office server (pid ${old.pid}) already runs on ${store.root}`);
      }
      writeJson(lockFile, { pid: process.pid, started: pidStarted(process.pid) });
      const engine = new Engine(store, new ClaudeRuntime(), {
        onEvent: (id, ev) => {
          if (ev.type !== "text" && ev.type !== "tool_result") console.log(`${id} ${showEvent(ev).trim().split("\n")[0]}`);
        },
      });
      engine.start();
      console.log(`The Office is running. Data: ${store.root}. Run ${engine.serverRunId}.`);
      let closing = false;
      const close = async () => {
        if (closing) return;
        closing = true;
        console.log("Stopping: cutting running turns.");
        await engine.stop();
        fs.unlinkSync(lockFile);
        process.exit(0);
      };
      process.on("SIGINT", close);
      process.on("SIGTERM", close);
      return;
    }
    default:
      fail(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

main().catch((e) => fail(String(e?.message ?? e)));
