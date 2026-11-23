// Where everything on the floor picture goes. The floor is a flat plan (x across, y from the back wall to the
// front) drawn slanted: its width runs straight across the screen and its depth slants down and to the left.
// Desks stand in rows; a row is added when the last one fills, so the floor gets deeper, never wider than the
// page. No drawing here, only numbers, so it can be tested without a browser.

export interface FloorPlan {
  /** A phone or a narrow window: smaller desks, and the front desk and task board move out of the picture. */
  narrow: boolean;
  cols: number;
  rows: number;
  /** How far a step of depth moves a point left on the screen, and how far down. */
  k: number;
  b: number;
  /** Screen position of the floor's back left corner. */
  ox: number;
  oy: number;
  /** The floor's own width and depth, before the slant. */
  fw: number;
  depth: number;
  /** The whole picture. */
  width: number;
  height: number;
  wallH: number;
  desk: { w: number; d: number; h: number };
  /** The first desk's x, the step between desks in a row, the first row's y, the step between rows. */
  x0: number;
  gapX: number;
  firstRowY: number;
  rowGap: number;
  /** The walkway along the front, from the door. */
  aisleY: number;
}

const WIDE = { deskW: 80, deskD: 40, deskH: 28, cell: 144, firstRowY: 300, rowGap: 230, wallH: 96, pad: 22, kMax: 0.35, shiftMax: 210, edge: 30, right: 50 };
const NARROW = { deskW: 64, deskD: 36, deskH: 26, cell: 104, firstRowY: 284, rowGap: 220, wallH: 60, pad: 8, kMax: 0.05, shiftMax: 50, edge: 14, right: 0 };
export const MAX_COLS = 6;
/** The widest the manager's cabin, the front desk and the coffee corner get, and the narrowest coffee corner worth marking. */
export const CABIN_MAX = 340;
export const FRONT_MAX = 380;
export const COFFEE_MIN = 180;
export const COFFEE_MAX = 420;
export const NARROW_BELOW = 700;

/** The plan for a picture `width` pixels wide with `seats` desks (the free desk counted, the manager's not). */
export function planFloor(width: number, seats: number): FloorPlan {
  const w = Math.max(300, Math.floor(width));
  const n = Math.max(1, Math.floor(seats));
  const narrow = w < NARROW_BELOW;
  const c = narrow ? NARROW : WIDE;
  const b = 0.5;
  let best: FloorPlan | null = null;
  for (let cols = Math.min(MAX_COLS, n); cols >= 1; cols--) {
    const rows = Math.ceil(n / cols);
    const depth = c.firstRowY + (rows - 1) * c.rowGap + c.deskD + 110;
    // A deep floor slants less, so its front edge never slides off the left side.
    const k = Math.min(c.kMax, c.shiftMax / depth);
    const shift = k * depth;
    const fw = w - 2 * c.pad - shift;
    // The right end of the rows stays clear of the coffee table.
    const need = c.deskW + (cols - 1) * c.cell + 2 * c.edge + c.right;
    if (fw < need && cols > 1) continue;
    const gapX = cols > 1 ? Math.min(c.cell * 1.4, (fw - 2 * c.edge - c.right - c.deskW) / (cols - 1)) : 0;
    const oy = 8 + c.wallH;
    best = {
      narrow, cols, rows, k, b, fw, depth, wallH: c.wallH,
      ox: c.pad + shift, oy, width: w, height: Math.ceil(oy + depth * b + 14),
      desk: { w: c.deskW, d: c.deskD, h: c.deskH },
      x0: (fw - c.right - (c.deskW + (cols - 1) * gapX)) / 2, gapX, firstRowY: c.firstRowY, rowGap: c.rowGap,
      aisleY: depth - 50,
    };
    break;
  }
  return best!;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Screen x of a point on the floor. */
export const sx = (p: FloorPlan, x: number, y: number): number => r1(p.ox + x - y * p.k);
/** Screen y of a point `z` above the floor. */
export const sy = (p: FloorPlan, _x: number, y: number, z = 0): number => r1(p.oy + y * p.b - z);

/** The back left corner of desk number `i`, counting along the rows from the back. */
export function seatAt(p: FloorPlan, i: number): { x: number; y: number } {
  return { x: p.x0 + (i % p.cols) * p.gapX, y: p.firstRowY + Math.floor(i / p.cols) * p.rowGap };
}

/** The fixed things in the strip along the back wall. */
export function backStrip(p: FloorPlan): {
  /** How deep the strip's rugs are, and how far from the wall its desk and counter stand. */
  rugH: number;
  deskY: number;
  cabin: { x: number; w: number; deskX: number };
  front: { x: number; w: number; counterX: number; counterW: number } | null;
  table: { x: number; y: number; w: number; d: number };
  /** The coffee corner, right after the front desk, with a small standing table when there is room for one.
   *  On a very wide screen the floor past it stays empty. */
  coffee: { x: number; w: number; stand: { x: number; y: number } | null } | null;
} {
  // The cabin, the front desk and the coffee corner keep a set width on a wide screen.
  const cabin = p.narrow ? { x: 8, w: p.fw * 0.62 } : { x: 20, w: Math.min(CABIN_MAX, p.fw * 0.36) };
  const tableW = p.narrow ? 26 : 30;
  let table = { x: p.fw - tableW - (p.narrow ? 8 : 18), y: p.narrow ? 60 : 70, w: tableW, d: p.narrow ? 84 : 100 };
  let front: { x: number; w: number; counterX: number; counterW: number } | null = null;
  if (!p.narrow) {
    const x = cabin.x + cabin.w + 30;
    const w = Math.max(160, Math.min(FRONT_MAX, table.x - 40 - x));
    const counterW = Math.min(280, w * 0.66);
    front = { x, w, counterX: x + (w - counterW) / 2, counterW };
  }
  // The desk stands to the right in the cabin, so the cabin's name at its back left stays readable.
  const deskX = Math.max(cabin.x + 10, cabin.x + cabin.w - p.desk.w - (p.narrow ? 24 : 70));
  let coffee: { x: number; w: number; stand: { x: number; y: number } | null } | null = null;
  if (front) {
    const x = front.x + front.w + 30;
    const w = Math.min(COFFEE_MAX, p.fw - 12 - x);
    if (w >= COFFEE_MIN) {
      coffee = { x, w, stand: w >= 300 ? { x: x + w * 0.36, y: 96 } : null };
      // The coffee table stands at the corner's right end, not far away at the wall.
      table = { ...table, x: x + w - tableW - 16 };
    }
  }
  return { rugH: p.firstRowY - 75, deskY: 60, cabin: { ...cabin, deskX }, front, table, coffee };
}
