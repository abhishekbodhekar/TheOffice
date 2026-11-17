// The one WebSocket to the server. It reconnects with a short backoff when it drops, and hands every message
// to whoever listens. Listeners also hear "open" (connected, or connected again: refetch) and "closed".
import type { RecordEvent } from "./api.ts";

export type LiveMessage =
  | { type: "record"; employee: string; session: string | null; event: RecordEvent }
  | { type: "changed"; event: string; employee: string | null }
  | { type: "open" }
  | { type: "closed" };

type Listener = (m: LiveMessage) => void;

const listeners = new Set<Listener>();
let socket: WebSocket | null = null;
let wanted = false;
let retryTimer: number | undefined;
let attempts = 0;

function emit(m: LiveMessage): void {
  for (const l of [...listeners]) l(m);
}

function connect(): void {
  if (!wanted || socket) return;
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
  socket = ws;
  ws.onopen = () => {
    attempts = 0;
    emit({ type: "open" });
  };
  ws.onmessage = (ev) => {
    let m: unknown;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m && typeof m === "object" && "type" in m && (m.type === "record" || m.type === "changed")) emit(m as LiveMessage);
  };
  ws.onerror = () => { /* onclose follows and handles it */ };
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    emit({ type: "closed" });
    if (!wanted) return;
    // 0.5 s, 1 s, 2 s, 4 s, then every 8 s.
    const wait = Math.min(8000, 500 * 2 ** attempts);
    attempts++;
    retryTimer = window.setTimeout(connect, wait);
  };
}

/** Open the connection and keep it open. */
export function startLive(): void {
  wanted = true;
  connect();
}

/** Close it for good (on logout). */
export function stopLive(): void {
  wanted = false;
  window.clearTimeout(retryTimer);
  const ws = socket;
  socket = null;
  attempts = 0;
  ws?.close();
}

/** Listen to live messages. Returns a function that stops listening. */
export function onLive(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
