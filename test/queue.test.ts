// The inbox keeps the order items came in, even when they arrive in the same millisecond.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";

test("items queued in the same millisecond are read in the order they were queued", () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), "office-queue-")));
  store.init();
  const pam = store.addEmployee({ name: "Pam", role: "r" });
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T12:00:00Z") });
  try {
    // Ids that sort the other way round, so an id tiebreak would reverse them.
    for (const id of ["m-zz", "m-yy", "m-xx", "m-ww"]) store.enqueue(pam.id, { source: "owner", from: "owner", text: id, id });
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(store.queue(pam.id).map((i) => i.id), ["m-zz", "m-yy", "m-xx", "m-ww"]);
  // An item from before the counter existed (no seq) still sorts by time, then id.
  const dir = path.join(store.employeeDir(pam.id), "inbox");
  fs.writeFileSync(path.join(dir, "m-old.json"), JSON.stringify({ id: "m-old", source: "owner", from: "owner", text: "old", attachments: [], time: "2026-12-15T11:00:00.000Z" }));
  assert.equal(store.queue(pam.id)[0]?.id, "m-old");
});
