// A program running in a pseudo-terminal, as the browser sees it: the server's copy of its screen, the people
// watching it, and which of them sets its size. Shared by the terminal runtimes; it knows nothing of Claude or Codex.
import { createRequire } from "node:module";

/** The part of node-pty the terminal runtimes use. */
export interface Pty {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
}

export const LAST_OUT_CHARS = 4000;

/** Someone watching a terminal in the browser. */
export interface Viewer {
  /** The screen as it is now, then everything printed after it. */
  open(snapshot: string, cols: number, rows: number, yours: boolean): void;
  data(data: string): void;
  /** The terminal's size changed, or which view sets it. */
  size(cols: number, rows: number, yours: boolean): void;
}

/** The part of @xterm/headless and its serialize add-on used here. */
export interface Screen {
  write(data: string, done?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
  /** Everything on the screen and in the lines above it, as text a terminal can be given to show the same. */
  serialize(): string;
  /** The rows on the screen now, as plain text, once all printed so far is drawn. Dim text is left out, as blanks. */
  lines(): Promise<string[]>;
}

/**
 * A screen kept by the server, so a view opened later gets the screen as it is, not a replay of old output
 * drawn at other sizes. Symbol widths are Unicode 11's, as Claude Code counts them and the browser is set to.
 */
export function newScreen(cols: number, rows: number): Screen {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("@xterm/headless") as { Terminal: new (o: object) => HeadlessTerm };
  const { SerializeAddon } = require("@xterm/addon-serialize") as { SerializeAddon: new () => { serialize(o?: object): string } };
  const { Unicode11Addon } = require("@xterm/addon-unicode11") as { Unicode11Addon: new () => object };
  const term = new Terminal({ cols, rows, scrollback: SCREEN_SCROLLBACK, allowProposedApi: true });
  const ser = new SerializeAddon();
  term.loadAddon(ser);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  // How the app wants mouse reports written (1006 SGR, 1015 urxvt, 1005 UTF-8, 1016 SGR pixels; none: the oldest
  // form). The serialize add-on gives a new view the mouse tracking mode but not this, and without it the browser's
  // terminal writes the oldest form, which it passes on as binary that the view never sends: a full-screen app with
  // the mouse on (OpenCode's) could not be scrolled from a view opened after it started. So it is followed here.
  let encoding = 0;
  const ENCODINGS = new Set([1005, 1006, 1015, 1016]);
  const follow = (on: boolean) => (params: (number | number[])[]) => {
    for (const p of params.flat()) {
      if (!ENCODINGS.has(p)) continue;
      if (on) encoding = p;
      else if (encoding === p) encoding = 0;
    }
    return false; // the terminal itself handles it as well
  };
  term.parser.registerCsiHandler({ prefix: "?", final: "h" }, follow(true));
  term.parser.registerCsiHandler({ prefix: "?", final: "l" }, follow(false));
  return {
    write: (d, done) => term.write(d, done),
    resize: (c, r) => term.resize(c, r),
    dispose: () => term.dispose(),
    serialize: () => ser.serialize() + (encoding ? `\x1b[?${encoding}h` : ""),
    lines: () => new Promise((resolve) => term.write("", () => {
      const b = term.buffer.active;
      const cell = b.getNullCell();
      const out: string[] = [];
      for (let y = 0; y < term.rows; y++) {
        const line = b.getLine(b.baseY + y);
        let s = "";
        for (let x = 0; line && x < line.length; x++) {
          const c = line.getCell(x, cell);
          if (!c || c.getWidth() === 0) continue;
          s += c.isDim() ? " ".repeat(c.getWidth()) : c.getChars() || " ";
        }
        out.push(s.trimEnd());
      }
      resolve(out);
    })),
  };
}
interface HeadlessTerm {
  parser: { registerCsiHandler(id: { prefix?: string; final: string }, cb: (params: (number | number[])[]) => boolean): { dispose(): void } };
  write(d: string, cb?: () => void): void;
  resize(c: number, r: number): void;
  dispose(): void;
  loadAddon(a: object): void;
  unicode: { activeVersion: string };
  rows: number;
  buffer: { active: { baseY: number; getNullCell(): HeadlessCell; getLine(y: number): { length: number; getCell(x: number, c: HeadlessCell): HeadlessCell | undefined } | undefined } };
}
interface HeadlessCell { getChars(): string; getWidth(): number; isDim(): number }
/** Lines kept above the screen for a view opened later; the browser keeps 5000 of its own once open. */
const SCREEN_SCROLLBACK = 2000;

/** The part of a running terminal the browser's views use. */
export interface Shown {
  pty: Pty;
  exited: boolean;
  /** A copy of the terminal's screen, kept at its real size: what someone who opens the view later is shown. */
  screen: Screen;
  /** The last few thousand characters the terminal printed, to explain a failure. */
  lastOut: string;
  viewers: Set<Viewer>;
  /** The view whose size the terminal has. The other views draw at that size. */
  owner: Viewer | null;
  cols: number;
  rows: number;
}

/** The last readable lines of the terminal, to explain a failure. */
export function screenTail(lastOut: string): string {
  const plain = lastOut.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r/g, "\n");
  const lines = plain.split("\n").map((l) => l.trim()).filter((l) => l.length > 2).slice(-6);
  return lines.length ? `. Last on its screen: ${lines.join(" / ").slice(0, 500)}` : "";
}

/**
 * Watch a terminal. The viewer is first given the screen as it is, then what is printed after it, in order.
 * The first view sets the terminal's size; a later one draws at that size until it claims the size for itself
 * (the owner typed or clicked there), or the view that set it closes. `current` gives the terminal now running
 * in its place, when it was started again.
 */
export function attachViewer(t: Shown, current: () => Shown, viewer: Viewer): { resize: (cols: number, rows: number, claim: boolean) => void; detach: () => void } {
  // Until the screen copy has taken in everything printed so far, what comes is held back for this viewer.
  let held: (() => void)[] | null = [];
  const v: Viewer = {
    open: () => {},
    data: (d) => { if (held) held.push(() => viewer.data(d)); else viewer.data(d); },
    size: (c, r, yours) => { if (held) held.push(() => viewer.size(c, r, yours)); else viewer.size(c, r, yours); },
  };
  t.viewers.add(v);
  if (!t.owner || !t.viewers.has(t.owner)) t.owner = v;
  t.screen.write("", () => {
    const cur = current();
    let snapshot = "";
    try { snapshot = cur.screen.serialize(); } catch { /* closed meanwhile: the view starts empty */ }
    viewer.open(snapshot, cur.cols, cur.rows, cur.owner === v);
    for (const f of held ?? []) f();
    held = null;
  });
  return {
    resize: (cols, rows, claim) => resizeShown(current(), v, cols, rows, claim),
    detach: () => {
      for (const x of new Set([t, current()])) {
        x.viewers.delete(v);
        if (x.owner === v) {
          // The view that set the size has closed: the newest one left sets it now.
          x.owner = [...x.viewers].at(-1) ?? null;
          if (x.owner) x.owner.size(x.cols, x.rows, true);
        }
      }
    },
  };
}

/** A view asks for a size: it is taken from the view that owns the size, or one that claims it. */
function resizeShown(t: Shown, v: Viewer, cols: number, rows: number, claim: boolean): void {
  if (!t.viewers.has(v)) return;
  if (t.owner && t.owner !== v && t.viewers.has(t.owner) && !claim) { v.size(t.cols, t.rows, false); return; }
  t.owner = v;
  const c = Math.max(40, Math.min(300, Math.floor(cols)));
  const r = Math.max(10, Math.min(120, Math.floor(rows)));
  if ((c !== t.cols || r !== t.rows) && !t.exited) {
    try {
      t.pty.resize(c, r);
      t.screen.resize(c, r);
      t.cols = c;
      t.rows = r;
    } catch { /* it ended meanwhile */ }
  }
  for (const w of t.viewers) w.size(t.cols, t.rows, w === t.owner);
}

/** What the browser's terminal view needs of a runtime that runs terminals. */
export interface TerminalViews {
  /** Watch an employee's terminal; null when it has none running. */
  attach(employeeId: string, viewer: Viewer): { resize: (cols: number, rows: number, claim: boolean) => void; detach: () => void } | null;
  /** What the owner typed in the view. */
  input(employeeId: string, data: string): void;
  has(employeeId: string): boolean;
}

/** Several runtimes' terminals as one: an employee's terminal is in the runtime that has it running. */
export function joinViews(...all: TerminalViews[]): TerminalViews {
  const of = (id: string) => all.find((v) => v.has(id)) ?? null;
  return {
    attach: (id, viewer) => of(id)?.attach(id, viewer) ?? null,
    input: (id, data) => of(id)?.input(id, data),
    has: (id) => Boolean(of(id)),
  };
}
