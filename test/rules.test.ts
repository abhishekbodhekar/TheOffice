// The house rules: every employee gets them, the owner's own text replaces the built-in ones, empty text adds nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_HOUSE_RULES, houseText } from "../src/engine/rules.ts";

test("house rules: built-in by default, the owner's text when set, nothing when emptied", () => {
  assert.ok(houseText(undefined).includes("SPEC FIRST"));
  assert.ok(houseText(undefined).includes(DEFAULT_HOUSE_RULES));
  const own = houseText("1. Always write tests.");
  assert.ok(own.includes("Always write tests.") && !own.includes("SPEC FIRST"));
  assert.equal(houseText("   "), "");
});
