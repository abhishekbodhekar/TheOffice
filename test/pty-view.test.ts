// The server's copy of a terminal's screen (src/runtime/pty-view.ts), which a view opened later is given.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newScreen } from "../src/runtime/pty-view.ts";

test("a view opened later gets the app's mouse report form with the mouse mode, so the wheel reaches a full-screen app (OpenCode's)", async () => {
  const s = newScreen(80, 24);
  const write = (d: string) => new Promise<void>((r) => s.write(d, r));
  await write("\x1b[?1049h\x1b[?1003h\x1b[?1006hhello");
  let snap = s.serialize();
  assert.ok(snap.includes("\x1b[?1003h"), "the mouse mode");
  assert.ok(snap.endsWith("\x1b[?1006h"), "and the SGR form");
  await write("\x1b[?1006l");
  assert.ok(!s.serialize().includes("\x1b[?1006h"), "switched off, it is not given");
  await write("\x1b[?1000;1015h"); // one of several in a list
  snap = s.serialize();
  assert.ok(snap.endsWith("\x1b[?1015h"), JSON.stringify(snap.slice(-20)));
  await write("\x1b[?2004h"); // another mode does not change the form
  assert.ok(s.serialize().endsWith("\x1b[?1015h"));
  s.dispose();
});
