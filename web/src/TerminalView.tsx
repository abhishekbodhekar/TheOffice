// The live terminal of an employee that runs as a terminal: what Claude Code shows, and a keyboard into it.
// The owner can type anything there, slash commands included. One socket per view; it reconnects by itself.
// On a touch screen a row of keys stands in for the ones a phone keyboard does not have.
// The server keeps a copy of the screen and sends it on opening. One view sets the terminal's size; another open
// view draws at that size until the owner types or clicks in it, which makes it the one that sets the size.
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";

/** Keys a phone keyboard lacks, and what each sends to the terminal. */
const KEYS: { label: string; title: string; data: string }[] = [
  { label: "Esc", title: "Escape: close a menu or stop", data: "\x1b" },
  { label: "Tab", title: "Tab", data: "\t" },
  { label: "⇧Tab", title: "Shift+Tab: change the permission mode", data: "\x1b[Z" },
  { label: "↑", title: "Up", data: "\x1b[A" },
  { label: "↓", title: "Down", data: "\x1b[B" },
  { label: "←", title: "Left", data: "\x1b[D" },
  { label: "→", title: "Right", data: "\x1b[C" },
  { label: "New line", title: "A new line in the prompt, without sending it", data: "\x1b\r" },
  { label: "Enter", title: "Enter", data: "\r" },
  { label: "Ctrl+C", title: "Ctrl+C: stop, or clear the prompt", data: "\x03" },
];

export function TerminalView({ employee, name }: { employee: string; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const sendKey = useRef<(data: string) => void>(() => {});
  const [state, setState] = useState<"connecting" | "open" | "closed">("connecting");
  const [reason, setReason] = useState("");
  const [guest, setGuest] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const term = new Terminal({
      fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      cursorBlink: true, scrollback: 5000, theme: { background: "#0f1115", foreground: "#d7dae0" },
      allowProposedApi: true, // for the Unicode 11 widths
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Symbol and emoji widths as Claude Code counts them; with the older default a line shifts after each one.
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.open(el);
    let ws: WebSocket | null = null;
    let dead = false;
    let retry = 0;
    let mine = false; // this view sets the terminal's size
    const send = (m: Record<string, unknown>) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    /** Draw at the terminal's real size; the server says what it is. */
    const apply = (cols: number, rows: number) => {
      if (cols > 0 && rows > 0 && (cols !== term.cols || rows !== term.rows)) term.resize(cols, rows);
    };
    const setMine = (yours: boolean) => { mine = yours; setGuest(!yours); };
    /** Ask for the size that fits this view: as the view that sets it, or claiming it from another view. */
    const sendSize = (claim = false) => {
      if (el.offsetWidth < 80 || el.offsetHeight < 40) return; // hidden: keep the size it has
      if (!mine && !claim) return;
      const d = fit.proposeDimensions();
      if (!d || !(d.cols > 0) || !(d.rows > 0)) return;
      if (mine && d.cols === term.cols && d.rows === term.rows) return;
      send({ type: "resize", cols: d.cols, rows: d.rows, claim });
    };
    const claim = () => { if (!mine) sendSize(true); };
    const connect = () => {
      if (dead) return;
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/term?employee=${encodeURIComponent(employee)}`);
      ws.onmessage = (msg) => {
        let m: { type: string; data?: string; snapshot?: string; reason?: string; cols?: number; rows?: number; yours?: boolean };
        try { m = JSON.parse(String(msg.data)); } catch { return; }
        if (m.type === "open") {
          term.reset();
          apply(m.cols ?? 0, m.rows ?? 0); // the copy of the screen is drawn at the size it was made at
          term.write(m.snapshot ?? "");
          setState("open");
          setMine(m.yours === true);
          sendSize();
        } else if (m.type === "data") term.write(m.data ?? "");
        else if (m.type === "size") {
          apply(m.cols ?? 0, m.rows ?? 0);
          const was = mine;
          setMine(m.yours === true);
          if (mine && !was) sendSize(); // the view that set the size closed: fit this one
        }
        else if (m.type === "closed") { setState("closed"); setReason(m.reason ?? ""); }
      };
      ws.onclose = () => {
        if (dead) return;
        setState("connecting");
        retry = window.setTimeout(connect, 1500);
      };
    };
    connect();
    const typed = term.onData((d) => { claim(); send({ type: "input", data: d }); });
    sendKey.current = (data) => { claim(); send({ type: "input", data }); };
    const onPointer = () => claim();
    el.addEventListener("pointerdown", onPointer, { capture: true });
    // Shift+Enter makes a new line in the prompt, as it does in Claude Code in a terminal of its own.
    // A browser terminal sends the same byte for Enter with and without Shift, so it is told apart here.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.key !== "Enter" || !ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return true;
      if (ev.type === "keydown") send({ type: "input", data: "\x1b\r" });
      ev.preventDefault();
      return false;
    });

    // A finger dragged over the terminal scrolls the terminal, never the page. What is scrolled depends on
    // what Claude Code shows: lines kept above the screen are scrolled here; a full-screen view is sent the
    // same thing a mouse wheel sends.
    let lastY: number | null = null;
    let carry = 0;
    const lineH = () => Math.max(8, el.clientHeight / Math.max(1, term.rows));
    const onTouchStart = (ev: TouchEvent) => { lastY = ev.touches.length === 1 ? ev.touches[0]!.clientY : null; carry = 0; };
    const onTouchMove = (ev: TouchEvent) => {
      if (lastY === null || ev.touches.length !== 1) return;
      ev.preventDefault();
      const y = ev.touches[0]!.clientY;
      carry += lastY - y; // a finger moving up shows later lines
      lastY = y;
      const lines = Math.trunc(carry / lineH());
      if (!lines) return;
      carry -= lines * lineH();
      if (term.buffer.active.type === "alternate") {
        const n = Math.min(Math.abs(lines), 10);
        const one = term.modes.mouseTrackingMode !== "none"
          ? `\x1b[<${lines < 0 ? 64 : 65};${Math.ceil(term.cols / 2)};${Math.ceil(term.rows / 2)}M`
          : lines < 0 ? "\x1b[A" : "\x1b[B";
        send({ type: "input", data: one.repeat(n) });
      } else term.scrollLines(lines);
    };
    const onTouchEnd = () => { lastY = null; };
    el.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
    el.addEventListener("touchend", onTouchEnd, { capture: true });
    el.addEventListener("touchcancel", onTouchEnd, { capture: true });
    const watch = new ResizeObserver(() => sendSize());
    watch.observe(el);
    return () => {
      dead = true;
      window.clearTimeout(retry);
      watch.disconnect();
      typed.dispose();
      el.removeEventListener("pointerdown", onPointer, { capture: true });
      el.removeEventListener("touchstart", onTouchStart, { capture: true });
      el.removeEventListener("touchmove", onTouchMove, { capture: true });
      el.removeEventListener("touchend", onTouchEnd, { capture: true });
      el.removeEventListener("touchcancel", onTouchEnd, { capture: true });
      ws?.close();
      term.dispose();
    };
  }, [employee]);

  return (
    <div className="term-pane">
      <div className="term-bar">
        <span>{name}'s terminal</span>
        <span className="muted small">
          {state === "open"
            ? guest ? "live · shown at the size of another open view; click here to use this one's" : "live · click and type; slash commands work here"
            : state === "connecting" ? "connecting…" : reason}
        </span>
      </div>
      <div className={guest ? "term-box guest" : "term-box"} ref={box} />
      <div className="term-keys" aria-label="Keys for the terminal">
        {KEYS.map((k) => (
          // Pressed without taking the focus, so the phone's keyboard stays as it is.
          <button key={k.label} type="button" title={k.title} tabIndex={-1}
            onPointerDown={(ev) => { ev.preventDefault(); sendKey.current(k.data); }}>{k.label}</button>
        ))}
      </div>
    </div>
  );
}
