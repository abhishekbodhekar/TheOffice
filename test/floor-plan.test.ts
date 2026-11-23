// The floor picture's layout: it fits the page at every width and grows by rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { backStrip, CABIN_MAX, COFFEE_MAX, FRONT_MAX, planFloor, seatAt, sx, sy } from "../web/src/floor-plan.ts";

test("the floor always fits the width it is given", () => {
  for (const width of [320, 390, 699, 700, 820, 1000, 1280, 1700]) {
    for (const seats of [1, 2, 5, 6, 11, 12, 24, 36, 60]) {
      const p = planFloor(width, seats);
      assert.ok(p.cols >= 1 && p.cols * p.rows >= seats, `${width}/${seats}: every seat has a place`);
      // The four corners of the floor are inside the picture.
      for (const [x, y] of [[0, 0], [p.fw, 0], [0, p.depth], [p.fw, p.depth]] as const) {
        assert.ok(sx(p, x, y) >= 0 && sx(p, x, y) <= width, `${width}/${seats}: corner ${x},${y} is at ${sx(p, x, y)}`);
        assert.ok(sy(p, x, y) >= 0 && sy(p, x, y) <= p.height, `${width}/${seats}: corner height`);
      }
      // Every desk is on the floor.
      for (let i = 0; i < seats; i++) {
        const s = seatAt(p, i);
        assert.ok(s.x >= 0 && s.x + p.desk.w <= p.fw + 0.01, `${width}/${seats}: desk ${i} at x ${s.x} of ${p.fw}`);
        assert.ok(s.y + p.desk.d < p.aisleY, `${width}/${seats}: desk ${i} is behind the walkway`);
      }
    }
  }
});

test("more employees add rows, not width", () => {
  const few = planFloor(1280, 11);
  const many = planFloor(1280, 24);
  assert.equal(few.cols, 6);
  assert.equal(few.rows, 2);
  assert.equal(many.cols, 6);
  assert.equal(many.rows, 4);
  assert.ok(many.height > few.height);
  assert.equal(many.width, few.width);
  assert.equal(planFloor(1280, 5).rows, 1, "a small team gets a short floor");
  assert.ok(many.k < few.k, "a deeper floor slants less");
});

test("a phone gets three desks in a row and no front desk on the floor", () => {
  const p = planFloor(390, 11);
  assert.equal(p.narrow, true);
  assert.equal(p.cols, 3);
  assert.equal(p.rows, 4);
  assert.equal(backStrip(p).front, null);
  assert.ok(backStrip(planFloor(1280, 11)).front);
});

test("desks in a row do not overlap, and the back strip stays clear of each other", () => {
  for (const width of [390, 760, 1000, 1280]) {
    const p = planFloor(width, 12);
    if (p.cols > 1) assert.ok(p.gapX >= p.desk.w + 20, `${width}: gap ${p.gapX}`);
    const s = backStrip(p);
    assert.ok(s.cabin.x + s.cabin.w < (s.front?.x ?? s.table.x), `${width}: the cabin ends before the next thing`);
    if (s.front) assert.ok(s.front.x + s.front.w <= s.table.x, `${width}: the front desk ends before the coffee table`);
    assert.ok(s.table.x + s.table.w <= p.fw);
  }
});

test("on a wide screen the cabin, the front desk and the coffee corner keep a set width", () => {
  for (const width of [1280, 1700, 2400, 3400]) {
    const s = backStrip(planFloor(width, 12));
    assert.ok(s.cabin.w <= CABIN_MAX, `${width}: cabin ${s.cabin.w}`);
    assert.ok(s.front && s.front.w <= FRONT_MAX, `${width}: front desk ${s.front?.w}`);
  }
  const wide = planFloor(2400, 12);
  const s = backStrip(wide);
  assert.equal(s.cabin.w, CABIN_MAX);
  assert.equal(s.front!.w, FRONT_MAX);
  assert.ok(s.coffee && s.coffee.x >= s.front!.x + s.front!.w && s.coffee.x + s.coffee.w <= wide.fw, "the coffee corner follows the front desk");
  assert.equal(s.coffee!.w, COFFEE_MAX);
  const mid = backStrip(planFloor(1280, 12));
  assert.ok(mid.coffee && mid.coffee.w < COFFEE_MAX && mid.table.x + mid.table.w <= mid.coffee.x + mid.coffee.w, "less room: the corner takes what is left");
  assert.ok(s.table.x >= s.coffee!.x && s.table.x + s.table.w <= s.coffee!.x + s.coffee!.w, "the coffee table stands in it");
  assert.equal(backStrip(planFloor(820, 5)).coffee, null, "no marked corner when there is no room");
});
