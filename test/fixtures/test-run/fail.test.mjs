import { test } from "node:test";
import assert from "node:assert/strict";
import { leave } from "./common.mjs";
test("fails", () => { leave(); assert.equal(1, 2); });
