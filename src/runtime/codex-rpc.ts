// A JSON-RPC connection to `codex app-server`: over its stdin and stdout, one JSON message per line, or over a
// WebSocket on the socket it listens on (`--listen unix://`), one JSON message per text frame.
// Codex leaves out the "jsonrpc" field; it is not sent here either.
import type { ChildProcess } from "node:child_process";
import type WebSocket from "ws";

/** How messages travel: written whole, read whole, and the end of the line. */
export interface RpcLine {
  write(text: string): void;
  onText(cb: (text: string) => void): void;
  onEnd(cb: (e: Error) => void): void;
  /** Close the line, when it is one the office can close (a connection). */
  close?(): void;
}

/** A child's stdin and stdout, one message per line. */
export function stdioLine(child: ChildProcess): RpcLine {
  child.stdin!.on("error", () => { /* the process is gone; the exit says so */ });
  child.stdout!.setEncoding("utf8");
  let buf = "";
  return {
    write: (t) => { child.stdin!.write(`${t}\n`); },
    onText: (cb) => child.stdout!.on("data", (d: string) => {
      buf += d;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) cb(line);
      }
    }),
    onEnd: (cb) => {
      child.on("exit", (code, sig) => cb(new Error(`codex app-server ended (${sig ?? code})`)));
      child.on("error", (e) => cb(e));
    },
  };
}

/** An open WebSocket, one message per text frame. */
export function socketLine(ws: WebSocket): RpcLine {
  return {
    write: (t) => { if (ws.readyState === ws.OPEN) ws.send(t); },
    onText: (cb) => ws.on("message", (d, binary) => { if (!binary) cb(String(d)); }),
    onEnd: (cb) => {
      ws.on("close", (code) => cb(new Error(`the connection to codex app-server closed (${code})`)));
      ws.on("error", (e) => cb(e));
    },
    close: () => ws.close(),
  };
}

type Handler = (params: any) => Promise<unknown> | unknown;

export class CodexRpc {
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private closed: Error | null = null;
  /** Requests Codex sends to the office (approvals and the like), by method. */
  readonly onRequest = new Map<string, Handler>();
  onNotify: (method: string, params: any) => void = () => {};

  private readonly line: RpcLine;

  /** Over a child's stdio, or another line. */
  constructor(over: ChildProcess | RpcLine) {
    this.line = "write" in over && "onText" in over ? over : stdioLine(over as ChildProcess);
    this.line.onText((t) => this.read(t));
    this.line.onEnd((e) => this.fail(e));
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 120_000): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`codex did not answer ${method} in time`)); }, timeoutMs);
      timer.unref?.();
      this.waiting.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send(params === undefined ? { method } : { method, params });
  }

  /** Let go of the line (a connection is closed); what still waits for an answer fails. */
  close(): void {
    this.line.close?.();
    this.fail(new Error("closed by the office"));
  }

  private send(m: unknown): void {
    if (!this.closed) this.line.write(JSON.stringify(m));
  }

  private fail(e: Error): void {
    if (this.closed) return;
    this.closed = e;
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
  }

  private read(line: string): void {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && m.id !== null && !m.method) {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.error) w.reject(new Error(String(m.error.message ?? JSON.stringify(m.error))));
      else w.resolve(m.result);
    } else if (m.method && m.id !== undefined && m.id !== null) {
      const h = this.onRequest.get(m.method);
      if (!h) { this.send({ id: m.id, error: { code: -32601, message: `the office does not answer ${m.method}` } }); return; }
      Promise.resolve().then(() => h(m.params)).then(
        (result) => this.send({ id: m.id, result }),
        (e) => this.send({ id: m.id, error: { code: -32603, message: String((e as Error)?.message ?? e) } }),
      );
    } else if (m.method) {
      try { this.onNotify(m.method, m.params); } catch { /* a bad listener must not stop the reading */ }
    }
  }
}
