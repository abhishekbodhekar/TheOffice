// A JSON-RPC connection to `codex app-server` over its stdin and stdout: one JSON message per line.
// Codex leaves out the "jsonrpc" field; it is not sent here either.
import type { ChildProcess } from "node:child_process";

type Handler = (params: any) => Promise<unknown> | unknown;

export class CodexRpc {
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buf = "";
  private closed: Error | null = null;
  /** Requests Codex sends to the office (approvals and the like), by method. */
  readonly onRequest = new Map<string, Handler>();
  onNotify: (method: string, params: any) => void = () => {};

  private readonly child: ChildProcess;

  constructor(child: ChildProcess) {
    this.child = child;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => this.read(d));
    child.on("exit", (code, sig) => this.fail(new Error(`codex app-server ended (${sig ?? code})`)));
    child.on("error", (e) => this.fail(e));
    child.stdin!.on("error", () => { /* the process is gone; the exit says so */ });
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

  private send(m: unknown): void {
    if (!this.closed) this.child.stdin!.write(`${JSON.stringify(m)}\n`);
  }

  private fail(e: Error): void {
    if (this.closed) return;
    this.closed = e;
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
  }

  private read(d: string): void {
    this.buf += d;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl < 0) return;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && m.id !== null && !m.method) {
        const w = this.waiting.get(m.id);
        if (!w) continue;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new Error(String(m.error.message ?? JSON.stringify(m.error))));
        else w.resolve(m.result);
      } else if (m.method && m.id !== undefined && m.id !== null) {
        const h = this.onRequest.get(m.method);
        if (!h) { this.send({ id: m.id, error: { code: -32601, message: `the office does not answer ${m.method}` } }); continue; }
        Promise.resolve().then(() => h(m.params)).then(
          (result) => this.send({ id: m.id, result }),
          (e) => this.send({ id: m.id, error: { code: -32603, message: String((e as Error)?.message ?? e) } }),
        );
      } else if (m.method) {
        try { this.onNotify(m.method, m.params); } catch { /* a bad listener must not stop the reading */ }
      }
    }
  }
}
