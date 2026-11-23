// The live terminal of an employee that runs as a terminal: what Claude Code shows, and a keyboard into it.
// The owner can type anything there, slash commands included. One socket per view; it reconnects by itself.
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

export function TerminalView({ employee, name }: { employee: string; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"connecting" | "open" | "closed">("connecting");
  const [reason, setReason] = useState("");

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const term = new Terminal({
      fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      cursorBlink: true, scrollback: 5000, theme: { background: "#0f1115", foreground: "#d7dae0" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    let ws: WebSocket | null = null;
    let dead = false;
    let retry = 0;
    let first = true;
    const send = (m: Record<string, unknown>) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    const sendSize = () => {
      if (el.offsetWidth < 80 || el.offsetHeight < 40) return; // hidden: keep the size it has
      try { fit.fit(); } catch { return; }
      // The first size after opening also asks Claude Code to paint its whole screen again.
      send({ type: "resize", cols: term.cols, rows: term.rows, redraw: first });
      first = false;
    };
    const connect = () => {
      if (dead) return;
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/term?employee=${encodeURIComponent(employee)}`);
      ws.onmessage = (msg) => {
        let m: { type: string; data?: string; snapshot?: string; reason?: string };
        try { m = JSON.parse(String(msg.data)); } catch { return; }
        if (m.type === "open") {
          term.reset();
          term.write(m.snapshot ?? "");
          setState("open");
          first = true;
          sendSize();
        } else if (m.type === "data") term.write(m.data ?? "");
        else if (m.type === "closed") { setState("closed"); setReason(m.reason ?? ""); }
      };
      ws.onclose = () => {
        if (dead) return;
        setState("connecting");
        retry = window.setTimeout(connect, 1500);
      };
    };
    connect();
    const typed = term.onData((d) => send({ type: "input", data: d }));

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
          {state === "open" ? "live · click and type; slash commands work here" : state === "connecting" ? "connecting…" : reason}
        </span>
      </div>
      <div className="term-box" ref={box} />
    </div>
  );
}
