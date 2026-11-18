// Mail tests with the fake runtime. No Claude calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { FakeRuntime } from "../src/runtime/fake.ts";
import { HOP_CAP, ownerSay, sendMessage } from "../src/engine/mail.ts";
import { standingText } from "../src/engine/wake.ts";
import { houseText } from "../src/engine/rules.ts";
import type { Procs } from "../src/engine/proc.ts";
import type { TurnRequest } from "../src/runtime/types.ts";

function office() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-mail-")));
  store.init();
  return store;
}
const noProcs: Procs = { pidStarted: () => null, killGroup: () => false };
const send = (req: TurnRequest, args: Record<string, unknown>) => req.tools.find((t) => t.name === "send_message")!.run(args);
const reason = (r: ReturnType<typeof sendMessage>) => (r.ok ? "" : r.reason);

test("a bad message is refused with the reason, and nothing is stored", () => {
  const store = office();
  const pam = store.addEmployee({ name: "Pam", role: "r" });
  const jim = store.addEmployee({ name: "Jim", role: "r" });
  const base = { to: jim.id, type: "request", subject: "s", body: "b", work: "w" };
  assert.match(reason(sendMessage(store, pam.id, { ...base, type: "thanks" })), /type must be one of/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, subject: " " })), /subject is empty/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, body: "" })), /body is empty/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, work: "" })), /work is empty/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, to: "Creed" })), /No employee is called "Creed".*Jim/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, to: pam.id })), /yourself/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, replyTo: "m-nope" })), /names no message/);
  assert.match(reason(sendMessage(store, pam.id, { ...base, replyTo: "../../registry" })), /names no message/);
  assert.equal(store.messages().length, 0);
  assert.equal(store.queue(jim.id).length, 0);
});

test("to accepts an id, a name, manager, michael and owner", () => {
  const store = office();
  const michael = store.addEmployee({ name: "Michael", role: "Floor manager", isFloorManager: true });
  const stanley = store.addEmployee({ name: "Stanley", role: "Manager", reportsTo: michael.id });
  const pam = store.addEmployee({ name: "Pam", role: "r", reportsTo: stanley.id });
  const m = (to: string) => {
    const r = sendMessage(store, pam.id, { to, type: "inform", subject: "s", body: "b", work: "w" });
    assert.ok(r.ok, reason(r));
    return r.message.to;
  };
  assert.equal(m("manager"), stanley.id);
  assert.equal(m("stanley"), stanley.id);
  assert.equal(m("michael"), michael.id);
  assert.equal(m(michael.id), michael.id);
  assert.equal(m("owner"), "owner");
  assert.equal(store.queue(stanley.id).length, 2);
  assert.equal(store.messages().filter((x) => x.to === "owner").length, 1);
  store.updateEmployee(stanley.id, { status: "archived" });
  assert.match(reason(sendMessage(store, pam.id, { to: stanley.id, type: "inform", subject: "s", body: "b", work: "w" })), /archived/);
});

test("two employees finish a shared job by mail, and the thread ends without an acknowledgement loop", async () => {
  const store = office();
  const pam = store.addEmployee({ name: "Pam", role: "Writer" });
  const jim = store.addEmployee({ name: "Jim", role: "Picker" });
  const refused: string[] = [];
  const rt = new FakeRuntime(async (req, emit) => {
    const id = /id: (m-\w+)/.exec(req.prompt)?.[1];
    if (req.employeeId === pam.id && /From the owner/.test(req.prompt)) {
      const r = await send(req, { to: "Jim", type: "request", subject: "Pick three colours", body: "Pick three and tell me.", work: "colours" });
      assert.match(r.text, /Sent to Jim/);
    } else if (req.employeeId === jim.id) {
      await send(req, { to: "Pam", type: "done", subject: "Colours", body: "red, green, blue", replyTo: id });
    } else if (req.employeeId === pam.id) {
      // Pam tries to say thanks. The office refuses, so no loop can start.
      const r = await send(req, { to: "Jim", type: "inform", subject: "Thanks", body: "Thanks!", replyTo: id });
      if (r.isError) refused.push(r.text);
      emit({ type: "text", text: "The colours are red, green, blue." });
    }
  });
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "Get three colours from Jim.");
  await engine.settle();

  assert.deepEqual(rt.calls.map((c) => c.employeeId), [pam.id, jim.id, pam.id]);
  assert.match(rt.calls[1]!.prompt, /Mail from Pam · request \(reply expected\) · work: colours · id: m-/);
  assert.match(rt.calls[1]!.prompt, /Subject: Pick three colours/);
  assert.match(rt.calls[2]!.prompt, /Mail from Jim · done \(no reply expected\) · work: colours/);
  assert.match(rt.calls[2]!.prompt, /red, green, blue/);
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /ends its thread and is never answered/);
  const msgs = store.messages();
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1]!.thread, msgs[0]!.id);
  assert.equal(msgs[1]!.hops, 1);
  assert.equal(store.queue(jim.id).length + store.queue(pam.id).length, 0);
});

test("a thread past the hop cap is stopped", () => {
  const store = office();
  const a = store.addEmployee({ name: "A", role: "r" });
  const b = store.addEmployee({ name: "B", role: "r" });
  let last = sendMessage(store, a.id, { to: b.id, type: "query", subject: "s", body: "b", work: "w" });
  for (let i = 0; i < HOP_CAP; i++) {
    assert.ok(last.ok);
    const from = i % 2 ? a.id : b.id, to = i % 2 ? b.id : a.id;
    last = sendMessage(store, from, { to, type: "query", subject: "s", body: "b", replyTo: last.message.id });
  }
  assert.ok(last.ok);
  const over = sendMessage(store, b.id, { to: a.id, type: "query", subject: "s", body: "b", replyTo: last.message.id });
  assert.match(reason(over), /past the limit/);
});

test("when the owner gives a report work directly, the manager gets a note; an employee under the owner triggers none", () => {
  const store = office();
  const stanley = store.addEmployee({ name: "Stanley", role: "Manager" });
  const pam = store.addEmployee({ name: "Pam", role: "r", reportsTo: stanley.id });
  ownerSay(store, pam.id, "Fix the login page.");
  const note = store.queue(stanley.id)[0]!;
  assert.equal(note.message?.type, "note");
  assert.equal(note.message?.from, "office");
  assert.match(note.text, /Fix the login page\./);
  ownerSay(store, stanley.id, "Hello.");
  assert.equal(store.messages().length, 1);
});

test("the wake names who is on the floor; the standing text holds no path, time or colleague", async () => {
  const store = office();
  const pam = store.addEmployee({ name: "Pam", role: "Writer" });
  store.addEmployee({ name: "Jim", role: "Picker of colours" });
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: noProcs });
  ownerSay(store, pam.id, "hi");
  await engine.settle();
  const call = rt.calls[0]!;
  assert.match(call.prompt, /On the floor:\n- Jim \(jim-\w+\): Picker of colours/);
  assert.ok(call.allowedTools.includes("mcp__office__send_message"));
  assert.equal(call.standing, `${standingText(store.employee(pam.id)!, "the owner")}\n\n${houseText(undefined)}`);
  assert.ok(!call.standing.includes(store.root));
  assert.ok(!call.standing.includes("Jim"));
});

test("the note to a manager about the owner's direct work does not cost the manager a turn; it is read at its next wake", async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-quiet-")));
  store.init();
  const jan = store.addEmployee({ name: "Jan", role: "Manager" });
  const pam = store.addEmployee({ name: "Pam", role: "Builder", reportsTo: jan.id });
  const rt = new FakeRuntime();
  const engine = new Engine(store, rt, { procs: { pidStarted: () => null, killGroup: () => false } });
  ownerSay(store, pam.id, "Paint the fence.");
  await engine.settle();
  assert.equal(store.state(pam.id).turns, 1);
  assert.equal(store.state(jan.id).turns, 0, "the manager is not woken for the notice");
  assert.equal(store.queue(jan.id).length, 1, "the notice waits in the manager's inbox");
  assert.equal(store.waitingCount(jan.id), 0, "and is not shown as work waiting");
  sendMessage(store, pam.id, { to: jan.id, type: "inform", subject: "Fence painted", body: "Done.", work: "fence" });
  await engine.settle();
  const call = rt.calls.find((c) => c.employeeId === jan.id)!;
  assert.match(call.prompt, /The owner gave Pam work directly[\s\S]*Paint the fence\./);
  assert.match(call.prompt, /Fence painted/);
  assert.equal(store.queue(jan.id).length, 0);
  // A note an employee sends still wakes its receiver at once.
  sendMessage(store, pam.id, { to: jan.id, type: "note", subject: "FYI", body: "The paint is dry.", work: "fence" });
  await engine.settle();
  assert.equal(store.state(jan.id).turns, 2);
});
