// The web server: login, the data routes the browser pages call, file upload and download, and one WebSocket for live events.
// Every route is defined in `defineRoutes` below.
import { clearToken, hasToken, saveToken, tokenSource } from "../token.ts";
import { dropSecret, listSecrets, saveSecret } from "../secrets.ts";
import { dropSkill, listSkills, saveSkill, setSkillOn, syncSkills } from "../skills.ts";
import { PRESETS, dropToolServer, listToolServers, saveToolServer, toolServers } from "../tool-servers.ts";
import { DEFAULT_HOUSE_RULES } from "../engine/rules.ts";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { NO_END, type Store } from "../store/store.ts";
import { ENGINE_FOLK, PLAN_NAME, runsAs, type Engine } from "../engine/engine.ts";
import { readLines, newId, nowIso } from "../store/files.ts";
import { Auth } from "./auth.ts";
import { ownerSay, sendMessage } from "../engine/mail.ts";
import { answerAsk, approveHire, declineHire } from "../engine/team.ts";
import { answerPermission } from "../engine/permissions.ts";
import { STANDUP_TEXT } from "../engine/heartbeat.ts";
import { addProject, isGit, projects, repoDir, retireWorkspace, treeDir } from "../engine/projects.ts";
import { pidStarted } from "../engine/proc.ts";
import { backup, readSummary, summaryFile } from "../backup.ts";
import { askedBackup } from "../backup-asked.ts";
import type { TerminalViews } from "../runtime/pty-view.ts";
import { CodexLogin, codexLogout, codexModels, codexStatus } from "../runtime/codex-info.ts";
import { codexBin, sandboxProblem } from "../runtime/codex-home.ts";
import { OpenCodeInfo } from "../runtime/opencode-info.ts";
import { OpenCodeServers } from "../runtime/opencode-server.ts";
import { opencodeModel } from "../runtime/opencode-home.ts";
import { MANAGED, MANAGED_ENGINES, engineRows, installEngine, type Fetch, type ManagedEngine } from "../engines.ts";
import { ENGINES, type Attachment, type Employee, type Engine as EngineName, type OfficeSettings, type RecordEvent, type Schedule } from "../types.ts";

const COOKIE = "office_session";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8", ".pdf": "application/pdf", ".woff2": "font/woff2",
};
const NEEDS_TOKEN = "An employee that runs as SDK needs the Claude token, and none is set. Save one in Settings, or choose Terminal.";
/** OpenCode takes a model as provider/model; anything else would quietly run on its default. */
const OPENCODE_MODEL = "An OpenCode model is written provider/model, for example opencode/big-pickle. Leave it empty for OpenCode's default.";
const checkOpenCodeModel = (model: unknown) => { if (typeof model === "string" && model.trim() && !opencodeModel(model.trim())) bad(OPENCODE_MODEL); };
/** Settings the owner may change from the browser. */
const SETTING_KEYS: (keyof OfficeSettings)[] = [
  "runSlots", "maxUploadBytes", "defaultModel", "permissions", "permissionTimeoutMs", "allowedCommands", "tempsPerEmployee", "tempsFloor",
  "loopLimit", "errorLimit", "outputTokensPerMinute", "stallMs", "compactAt200k", "compactAt1m", "compactEveryMs",
  "heartbeat", "heartbeatQuietMs", "houseRules",
  "handoffKeep", "memoryCapKb", "rulesCapKb", "budgetOfficeTokens", "budgetEmployeeTokens", "tempIdleMs", "tempMaxTokens", "taskDoneKeepDays", "backupEveryHours", "backupsKeep",
  "backupMaxFileMb", "backupSkip",
];
/** Number settings where 0 means "off" or "no limit". */
const ZERO_OK = new Set<keyof OfficeSettings>(["budgetOfficeTokens", "budgetEmployeeTokens", "tempMaxTokens", "backupEveryHours", "backupMaxFileMb"]);

/** For the office's own pages: they load only from this server, and no other site may show them in a frame. */
const PAGE_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (msg: string): never => { throw new HttpError(400, msg); };
const engineOf = (v: unknown): EngineName => (ENGINES as readonly unknown[]).includes(v) ? (v as EngineName) : bad("engine is claude, codex or opencode");

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
  body: any;
}
type Handler = (c: Ctx) => unknown | Promise<unknown>;

export interface WebOptions {
  host?: string;
  port?: number;
  /** Folder of the built browser pages. */
  staticDir?: string;
  /** The live terminals, when the server runs them. The browser's terminal view talks to this. */
  terminals?: TerminalViews;
  /** How often to look for changes made by another program (the `office` command). Default: every second. */
  outsideCheckMs?: number;
  /** Where the Codex program is, and why its sandbox cannot run (tests give their own). */
  codex?: { bin: () => string | null; sandbox: () => string | null };
  /** The office's OpenCode as the Settings page and the hire form see it; share the OpenCode runtime's servers (tests give their own). */
  opencode?: OpenCodeInfo;
  /** Where the engines are installed, the npm that installs them and how npm's registry is asked (tests give their own). */
  engines?: { root?: string | null; npm?: string; fetch?: Fetch };
}

export class WebServer {
  readonly auth: Auth;
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly sockets = new Set<WebSocket>();
  private readonly routes: [string, RegExp, Handler][] = [];
  private readonly store: Store;
  private readonly engine: Engine;
  private readonly opts: WebOptions;
  private backingUp = false;
  private backupTimer: NodeJS.Timeout | null = null;
  private outsideTimer: NodeJS.Timeout | null = null;
  private codexLogin: CodexLogin | null = null;
  private opencodeInfo: OpenCodeInfo | null = null;

  constructor(store: Store, engine: Engine, opts: WebOptions = {}) {
    this.store = store;
    this.engine = engine;
    this.opts = opts;
    this.auth = new Auth(store);
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => { try { if (!res.headersSent) res.writeHead(400); res.end(); } catch { /* the socket is gone */ } });
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req, socket, head) => {
      let url: URL;
      try { url = new URL(req.url ?? "/", "http://x"); } catch { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
      socket.on("error", () => { /* a client that went away must not end the server */ });
      // A page on another site may open a socket with the owner's cookie; it cannot fake the page's own address.
      const origin = req.headers.origin;
      const sameSite = !origin || (() => { try { return new URL(origin).host === req.headers.host; } catch { return false; } })();
      if (!["/ws", "/term"].includes(url.pathname) || !sameSite || !this.auth.check(this.cookie(req))) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      if (url.pathname === "/term") {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.serveTerminal(ws, url.searchParams.get("employee") ?? ""));
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => this.sockets.delete(ws));
        ws.on("error", () => this.sockets.delete(ws));
      });
    });
    this.defineRoutes();
  }

  /**
   * One browser's view of an employee's terminal. Server to browser: {type:"open",snapshot,cols,rows,yours} with the
   * screen as it is, then {type:"data",data} as the terminal prints and {type:"size",cols,rows,yours} when its size
   * changes; `yours` says whether this view sets the size. Browser to server: {type:"input",data} and
   * {type:"resize",cols,rows,claim}; a view that does not set the size is answered with the size it has, unless it claims it.
   */
  private serveTerminal(ws: WebSocket, employeeId: string): void {
    const terms = this.opts.terminals;
    const send = (m: Record<string, unknown>) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
    let view: ReturnType<TerminalViews["attach"]> = null;
    let timer: NodeJS.Timeout | null = null;
    const connect = () => {
      if (view || !terms) return;
      view = terms.attach(employeeId, {
        open: (snapshot, cols, rows, yours) => send({ type: "open", snapshot, cols, rows, yours }),
        data: (data) => send({ type: "data", data }),
        size: (cols, rows, yours) => send({ type: "size", cols, rows, yours }),
      });
      if (view && timer) { clearInterval(timer); timer = null; }
    };
    connect();
    if (!view) {
      send({ type: "closed", reason: terms ? "This employee has no terminal running. It needs to be active and set to run as a terminal. A Codex employee's terminal opens after its first turn." : "This server does not run terminals." });
      timer = setInterval(connect, 1500); // it may be starting
    }
    ws.on("message", (raw) => {
      let m: { type?: string; data?: string; cols?: number; rows?: number; claim?: boolean };
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!terms || !view) return;
      if (m.type === "input" && typeof m.data === "string" && m.data.length < 100_000) terms.input(employeeId, m.data);
      else if (m.type === "resize" && Number.isFinite(m.cols) && Number.isFinite(m.rows)) view.resize(m.cols!, m.rows!, m.claim === true);
    });
    const end = () => { if (timer) clearInterval(timer); view?.detach(); view = null; };
    ws.on("close", end);
    ws.on("error", end);
  }

  /** Send one live event to every open browser. */
  broadcast(msg: Record<string, unknown>): void {
    const text = JSON.stringify(msg);
    for (const ws of this.sockets) if (ws.readyState === ws.OPEN) ws.send(text);
  }

  /** A record event of a turn, as it is written. */
  onRecord(employee: string, event: RecordEvent): void {
    this.broadcast({ type: "record", employee, session: this.store.state(employee).sessionId, event });
  }

  async listen(): Promise<{ host: string; port: number }> {
    // Tell browsers when anything on the floor changed, so they refresh what they show.
    // The `office` command is another program writing to the same data folder. Each of its changes adds a line to
    // the log, so a log that grew by more than this server wrote means: something changed outside, tell the browsers.
    const logFile = this.store.p("log.jsonl");
    const sizeOf = () => { try { return fs.statSync(logFile).size; } catch { return 0; } };
    let size = sizeOf();
    let own = 0;
    this.store.onLog = (line) => {
      own += Buffer.byteLength(JSON.stringify(line)) + 1;
      this.broadcast({ type: "changed", event: line.event, employee: line.employee ?? null });
    };
    this.outsideTimer = setInterval(() => {
      const now = sizeOf();
      const outside = now - size !== own;
      size = now;
      own = 0;
      if (outside) this.broadcast({ type: "changed", event: "outside", employee: null });
    }, this.opts.outsideCheckMs ?? 1000);
    this.outsideTimer.unref();
    const host = this.opts.host ?? "127.0.0.1";
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port ?? 4700, host, () => resolve());
    });
    const addr = this.server.address() as { port: number };
    return { host, port: addr.port };
  }

  async close(): Promise<void> {
    this.store.onLog = null;
    if (this.outsideTimer) clearInterval(this.outsideTimer);
    if (this.backupTimer) clearInterval(this.backupTimer);
    this.codexLogin?.close();
    await this.opencodeInfo?.close();
    for (const ws of this.sockets) ws.terminate();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  // ---- plumbing ----

  private cookie(req: http.IncomingMessage): string | undefined {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, v] = part.trim().split("=");
      if (k === COOKIE) return v;
    }
    return undefined;
  }

  private route(method: string, pattern: string, h: Handler): void {
    const re = new RegExp(`^${pattern.replace(/:\w+/g, "([^/]+)")}$`);
    this.routes.push([method, re, h]);
  }

  private async readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > limit) throw new HttpError(413, "the request is too large");
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://x"); } catch { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "bad address" })); return; }
    try {
      if (!url.pathname.startsWith("/api/")) return this.serveStatic(url.pathname, res);
      const method = req.method ?? "GET";
      const open = url.pathname === "/api/login" || url.pathname === "/api/me";
      if (!open && !this.auth.check(this.cookie(req))) throw new HttpError(401, "log in first");
      // A page on another site cannot set this header, so it cannot make the owner's browser act.
      if (method !== "GET" && req.headers["x-office"] !== "1") throw new HttpError(403, "missing the X-Office header");
      for (const [m, re, h] of this.routes) {
        const hit = m === method ? re.exec(url.pathname) : null;
        if (!hit) continue;
        const raw = url.pathname.endsWith("/upload");
        let body: any = {};
        if (method !== "GET" && !raw) {
          const text = (await this.readBody(req, 2 * 1024 * 1024)).toString("utf8");
          try { body = text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, "the body is not JSON"); }
        }
        const out = await h({ req, res, url, params: hit.slice(1).map(decodeURIComponent), body });
        if (res.writableEnded || res.headersSent) return;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify(out ?? { ok: true }));
        return;
      }
      throw new HttpError(404, "no such route");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      if (!(e instanceof HttpError)) this.store.log("web-error", { path: url.pathname, error: String((e as Error)?.message ?? e).slice(0, 300) });
      if (res.headersSent) { res.end(); return; }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String((e as Error)?.message ?? e) }));
    }
  }

  /** Make the backup an employee asked for, when the time is right. One backup at a time, whoever starts it. */
  backupAsked(now = Date.now()): Promise<void> | void {
    return askedBackup(this.store, this.engine, { busy: () => this.backingUp, set: (b) => { this.backingUp = b; } }, now);
  }

  /** Send a file. A file that cannot be read ends the answer; it must never end the server. */
  private pipe(file: string, res: http.ServerResponse): void {
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }

  private serveStatic(pathname: string, res: http.ServerResponse): void {
    const dir = this.opts.staticDir;
    const send = (file: string) => {
      res.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream", ...PAGE_HEADERS });
      this.pipe(file, res);
    };
    if (dir) {
      const file = path.join(dir, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ""));
      if (file.startsWith(dir) && fs.existsSync(file) && fs.statSync(file).isFile()) return send(file);
      const index = path.join(dir, "index.html");
      if (fs.existsSync(index)) return send(index); // the pages route themselves
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("The Office is running. The browser pages are not built yet: run `npm run build:web`.");
  }

  /** Who is asking, for the login lockout: the address the proxy names when the request comes from this machine. */
  private client(req: http.IncomingMessage): string {
    const direct = req.socket.remoteAddress ?? "";
    const local = direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1";
    const said = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim();
    return (local && said ? said : direct).slice(0, 64);
  }

  private emp(id: string): Employee {
    return this.store.employee(id) ?? (() => { throw new HttpError(404, `no such employee: ${id}`); })();
  }

  /** The plans at their usage limit, for the owner: which plan, whose turns wait, and until when. */
  private limits() {
    const now = Date.now();
    return (Object.entries(this.store.planHolds()) as [EngineName, { until: string; reason: string }][])
      .filter(([, h]) => Date.parse(h.until) > now)
      .map(([engine, h]) => ({ engine, plan: PLAN_NAME[engine], who: ENGINE_FOLK[engine], until: h.until, reason: h.reason }));
  }

  private lift(eng: EngineName): void {
    const hold = this.store.planHolds()[eng];
    if (!hold) return;
    this.store.setPlanHold(eng, null);
    this.store.log("plan-resumed", { engine: eng, after: hold.reason, by: "owner" });
  }

  private view(e: Employee) {
    const st = this.store.state(e.id);
    const window = /\[1m\]/i.test(e.model) ? 1_000_000 : 200_000;
    return {
      ...e,
      runtime: runsAs(e),
      terminalOpen: Boolean(this.opts.terminals?.has(e.id)),
      live: e.status !== "active" ? e.status : st.lock ? (st.waitingOn ? "waiting on the owner" : "running") : st.waitingOn ? "waiting on the owner" : st.overBudget ? "over budget" : "idle",
      tokensToday: this.engine.tokensUsed(e.id), tokenBudget: this.engine.budgetOf(e),
      sessionId: st.sessionId, pastSessions: st.pastSessions,
      contextTokens: st.contextTokens, contextWindow: window,
      waiting: this.store.waitingCount(e.id), turns: st.turns, failures: st.failures, lastTurnAt: st.lastTurnAt,
      lastError: st.lastError, guardLevel: st.guardLevel, waitingOn: st.waitingOn,
    };
  }

  private openAsks() {
    const name = (id: string) => this.store.employee(id)?.name ?? id;
    const seen = this.store.ownerSeen();
    return {
      unreadMail: this.store.messages().filter((m) => m.to === "owner" && m.time > seen).length,
      hires: this.store.hireRequests().filter((h) => h.status === "open").map((h) => ({ ...h, fromName: name(h.from), reportsToName: h.reportsTo === "owner" ? "owner" : name(h.reportsTo) })),
      asks: this.store.askRequests().filter((a) => a.status === "open").map((a) => ({ ...a, fromName: name(a.from) })),
      permissions: this.store.permissionRequests().filter((p) => p.status === "open").map((p) => ({ ...p, fromName: name(p.from) })),
      mail: this.store.messages().filter((m) => m.to === "owner").map((m) => ({ ...m, fromName: m.from === "office" ? "The Office" : name(m.from) })).reverse(),
    };
  }

  /** Resolve a path the browser names to a real file inside the parts of the data folder an owner may open. */
  private dataFile(p: string, employeeId?: string): string {
    if (employeeId && !path.isAbsolute(p)) {
      // A bare path an employee wrote: look in its own folder and its working copy before the data folder.
      const e = this.store.employee(employeeId);
      const places = e ? [this.store.employeeDir(e.id), ...(e.project ? [treeDir(this.store, e.project, e.id), repoDir(this.store, e.project)] : [])] : [];
      for (const dir of places) {
        try { return this.dataFile(path.join(dir, p)); } catch { /* try the next place */ }
      }
    }
    const abs = path.resolve(path.isAbsolute(p) ? p : this.store.p(p));
    let real: string;
    try { real = fs.realpathSync(abs); } catch { throw new HttpError(404, "no such file"); }
    const root = fs.realpathSync(this.store.root);
    const ok = ["employees", "projects", "messages"].some((d) => real.startsWith(path.join(root, d) + path.sep));
    if (!ok || !fs.statSync(real).isFile()) throw new HttpError(403, "that file is outside the office's folders");
    return real;
  }

  // ---- routes ----

  private defineRoutes(): void {
    const { store, engine, auth } = this;
    const R = this.route.bind(this);

    R("POST", "/api/login", ({ body, req, res }) => {
      const r = auth.login(String(body.username ?? ""), String(body.password ?? ""), this.client(req));
      if ("error" in r) throw new HttpError(r.locked ? 429 : 401, r.error);
      // Behind a proxy that does not say so, OFFICE_HTTPS=1 marks the cookie for https only.
      const secure = req.headers["x-forwarded-proto"] === "https" || process.env.OFFICE_HTTPS === "1" ? "; Secure" : "";
      res.setHeader("set-cookie", `${COOKIE}=${r.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 3600}${secure}`);
      return { ok: true, username: auth.username() };
    });
    R("POST", "/api/logout", ({ req, res }) => {
      auth.logout(this.cookie(req));
      res.setHeader("set-cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    });
    R("GET", "/api/me", ({ req }) => {
      const loggedIn = auth.check(this.cookie(req));
      return { loggedIn, username: loggedIn ? auth.username() : "", ownerSet: auth.isSet() }; // the name is not for strangers
    });

    // The floor: every employee with live state, what waits on the owner, and whether the floor is paused.
    R("GET", "/api/floor", () => {
      const asks = this.openAsks();
      return {
        employees: store.employees().filter((e) => e.status !== "archived").map((e) => this.view(e)),
        archived: store.employees().filter((e) => e.status === "archived").map((e) => this.view(e)),
        waitingOnOwner: asks.hires.length + asks.asks.length + asks.permissions.length + asks.unreadMail,
        pause: store.pause(),
        limits: this.limits(),
        tokenSet: hasToken(),
        tokenSource: tokenSource(store),
        budget: { used: engine.tokensUsed(), limit: store.settings().budgetOfficeTokens },
        projects: projects(store).map((p) => ({ name: p, git: isGit(repoDir(store, p)) })),
        running: engine.runningIds(),
        dataRoot: store.root,
      };
    });

    // The whole conversation of one session. `before` is an index to page back from; newest part first by default.
    R("GET", "/api/employees/:id/record", ({ params, url }) => {
      const e = this.emp(params[0]!);
      const st = store.state(e.id);
      const session = url.searchParams.get("session") || st.sessionId;
      if (session && !/^[\w-]+$/.test(session)) bad("bad session id");
      const all = store.readRecord(e.id, session);
      const limit = Math.min(Number(url.searchParams.get("limit")) || 300, 2000);
      const end = url.searchParams.has("before") ? Math.max(0, Number(url.searchParams.get("before"))) : all.length;
      const start = Math.max(0, end - limit);
      return { session, current: session === st.sessionId, total: all.length, start, events: all.slice(start, end), pastSessions: st.pastSessions, sessionId: st.sessionId };
    });

    R("POST", "/api/employees/:id/upload", async ({ params, url, req }) => {
      const e = this.emp(params[0]!);
      const name = url.searchParams.get("name") || "file";
      const message = url.searchParams.get("message") || bad("give the message id the file belongs to");
      if (!/^m-[\w]+$/.test(message)) bad("bad message id");
      const data = await this.readBody(req, store.settings().maxUploadBytes);
      const tmp = path.join(os.tmpdir(), `office-up-${crypto.randomBytes(6).toString("hex")}`);
      fs.writeFileSync(tmp, data);
      try { return store.saveUpload(e.id, message, tmp, name); } finally { fs.rmSync(tmp, { force: true }); }
    });

    R("POST", "/api/employees/:id/say", ({ params, body }) => {
      const e = this.emp(params[0]!);
      const text = String(body.text ?? "").trim();
      const attachments = (Array.isArray(body.attachments) ? body.attachments : []) as Attachment[];
      if (!text && !attachments.length) bad("say something or attach a file");
      const id = typeof body.id === "string" && /^m-[\w]+$/.test(body.id) ? body.id : newId("m");
      for (const a of attachments) {
        if (typeof a.path !== "string" || !a.path.startsWith(`uploads/${id}/`) || a.path.includes("..")) bad("an attachment is not one of this message's uploads");
      }
      ownerSay(store, e.id, text || "(files attached)", attachments, id);
      engine.tick();
      return { id };
    });

    R("POST", "/api/employees", ({ body }) => {
      if (!String(body.name ?? "").trim() || !String(body.role ?? "").trim()) bad("a name and a role are needed");
      if (body.isFloorManager) bad("there is one floor manager, Michael; another cannot be created");
      const engineName = body.engine === undefined ? "claude" : engineOf(body.engine);
      // Codex and OpenCode have their own logins: only a Claude employee in the background needs the Claude token.
      const codex = engineName !== "claude";
      if (!codex && body.runtime === "sdk" && !hasToken()) bad(NEEDS_TOKEN);
      if (engineName === "opencode") checkOpenCodeModel(body.model);
      const e = store.addEmployee({
        name: String(body.name).trim(), role: String(body.role).trim(), instructions: String(body.instructions ?? ""),
        // No model on Codex or OpenCode: their own default, not the office's Claude one.
        model: body.model || (codex ? "" : undefined), reportsTo: body.reportsTo || "owner", project: body.project || null,
        // A Codex or OpenCode employee runs in the background unless a terminal is asked for; a Claude one in a terminal unless SDK is.
        runtime: codex ? (body.runtime === "terminal" ? "terminal" : "sdk") : body.runtime === "sdk" ? "sdk" : "terminal",
        permissions: ["ask", "auto", "all"].includes(body.permissions) ? body.permissions : undefined,
        ...(codex ? { engine: engineName } : {}),
      });
      const budget = Number(body.tokensPerDay);
      if (body.tokensPerDay !== undefined && body.tokensPerDay !== "" && Number.isFinite(budget) && budget >= 0) return this.view(store.updateEmployee(e.id, { tokensPerDay: budget }));
      return this.view(e);
    });

    R("PATCH", "/api/employees/:id", ({ params, body }) => {
      const e = this.emp(params[0]!);
      const change: Partial<Employee> = {};
      for (const k of ["name", "role", "instructions", "model", "reportsTo", "status"] as const) {
        if (typeof body[k] === "string") (change as Record<string, unknown>)[k] = body[k];
      }
      if (e.engine === "opencode") checkOpenCodeModel(body.model);
      if ("project" in body) change.project = body.project || null;
      // The engine is set at hire: naming another one is refused by the store.
      if ("engine" in body) { const named = engineOf(body.engine); change.engine = named === "claude" ? undefined : named; }
      if ("runtime" in body) {
        if (body.runtime !== "sdk" && body.runtime !== "terminal") bad("runtime is sdk or terminal");
        // Codex or OpenCode in the background needs no Claude token.
        if (body.runtime === "sdk" && (e.engine ?? "claude") === "claude" && !hasToken()) bad(NEEDS_TOKEN);
        change.runtime = body.runtime;
      }
      if ("permissions" in body) {
        // "office" (or nothing) goes back to the office setting.
        if (body.permissions && !["ask", "auto", "all", "office"].includes(body.permissions)) bad("permissions is one of ask, auto, all, office");
        change.permissions = body.permissions && body.permissions !== "office" ? body.permissions : undefined;
      }
      if (Array.isArray(body.allowedTools)) change.allowedTools = body.allowedTools.map(String);
      if (body.skills && typeof body.skills === "object") {
        // By skill name: true or false sets it for this employee alone; null goes back to the skill's own setting.
        const known = new Set(listSkills(store).map((x) => x.name));
        const next: Record<string, boolean> = { ...(e.skills ?? {}) };
        for (const [k, val] of Object.entries(body.skills as Record<string, unknown>)) {
          if (!known.has(k)) bad(`no such skill: ${k}`);
          if (val === null) delete next[k]; else next[k] = Boolean(val);
        }
        change.skills = Object.keys(next).length ? next : undefined;
      }
      if (body.toolServers && typeof body.toolServers === "object") {
        // By server name: true or false sets it for this employee alone; null goes back to the server's own setting.
        const known = new Set(toolServers(store).map((x) => x.name));
        const next: Record<string, boolean> = { ...(e.toolServers ?? {}) };
        for (const [k, val] of Object.entries(body.toolServers as Record<string, unknown>)) {
          if (!known.has(k)) bad(`no such tool server: ${k}`);
          if (val === null) delete next[k]; else next[k] = Boolean(val);
        }
        change.toolServers = Object.keys(next).length ? next : undefined;
      }
      if ("tokensPerDay" in body) {
        // Empty goes back to the office's number for every employee.
        const n = body.tokensPerDay === null || body.tokensPerDay === "" ? undefined : Number(body.tokensPerDay);
        if (n !== undefined && (!Number.isFinite(n) || n < 0)) bad("tokensPerDay is a number of 0 or more, or empty");
        change.tokensPerDay = n;
      }
      if (change.status && !["active", "paused", "stopped", "archived"].includes(change.status)) bad("bad status");
      const next = store.updateEmployee(e.id, change);
      if (change.status === "active") store.setState(e.id, { failures: 0, retryAt: null, guardLevel: 0 });
      if (change.status && change.status !== "active") engine.interrupt(e.id);
      return this.view(next);
    });

    // Delete for good. The running turn is ended first; work in its working copy is committed and its branch kept.
    R("DELETE", "/api/employees/:id", async ({ params }) => {
      const e = this.emp(params[0]!);
      if (e.isFloorManager) bad("the floor manager cannot be deleted");
      store.updateEmployee(e.id, { status: "archived" }); // no new turn starts while the old one ends
      await engine.endTurn(e.id);
      let branch: string | null = null;
      try { branch = retireWorkspace(store, e); } catch (err) { store.log("delete-cleanup-failed", { employee: e.id, error: String(err) }); }
      store.dropEmployee(e.id);
      return { deleted: e.id, branch };
    });

    // The whole floor: no new turn starts while it is paused. Running turns end on their own, or are cut with `cut`.
    R("POST", "/api/floor/pause", ({ body }) => {
      store.setPause({ until: NO_END, reason: String(body.reason ?? "").trim() || "paused by the owner", by: "owner" });
      store.log("floor-paused", { by: "owner" });
      const cut = body.cut ? engine.runningIds().filter((id) => engine.interrupt(id)) : [];
      return { pause: store.pause(), cut };
    });
    // Resume starts everything: the floor, and every plan held at its usage limit.
    R("POST", "/api/floor/resume", () => {
      const was = store.pause();
      store.setPause(null);
      if (was) store.log("floor-resumed", { after: was.reason, by: "owner" });
      for (const eng of Object.keys(store.planHolds()) as EngineName[]) this.lift(eng);
      engine.tick();
      return { pause: null, limits: this.limits() };
    });
    // Ends one plan's hold before its reset ("Try now"). If the plan is still at its limit, the next turn holds it again.
    R("POST", "/api/floor/lift", ({ body }) => {
      const eng = engineOf(body.engine);
      this.lift(eng);
      engine.tick();
      return { limits: this.limits() };
    });

    // Backups: make one now, list them, download one.
    R("GET", "/api/backups", () => {
      const dir = store.p("backups");
      const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".tar.gz")) : [];
      return { backups: names.map((n) => { const st = fs.statSync(path.join(dir, n)); const sum = readSummary(path.join(dir, n)); return { name: n, bytes: st.size, time: st.mtime.toISOString(), skipped: sum ? { count: sum.skipped.length, bytes: sum.skippedBytes, largest: sum.skipped.slice(0, 5) } : null }; }).sort((a, b) => b.time.localeCompare(a.time)), busy: this.backingUp };
    });
    // Backups on a schedule, when the owner set one. Made when the floor is idle; when it never is, after twice the time.
    this.backupTimer = setInterval(() => {
      const set = store.settings();
      if (!set.backupEveryHours || this.backingUp) return;
      const dir = store.p("backups");
      let names: string[] = [];
      // The schedule looks at the age of its own backups only. How many are kept is settled by backup() itself.
      try { names = fs.readdirSync(dir).filter((n) => /^office-auto-[\w.-]+\.tar\.gz$/.test(n)); } catch { /* none yet */ }
      const times = names.map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t);
      const age = Date.now() - (times[0]?.t ?? 0);
      const every = set.backupEveryHours * 3600_000;
      if (age < every || (engine.runningIds().length > 0 && age < 2 * every)) return;
      this.backingUp = true;
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
      backup(store, { pidStarted, out: path.join(dir, `office-auto-${stamp}.tar.gz`) })
        .then((r) => {
          store.log("backup-scheduled", { file: path.basename(r.file) });
        })
        .catch((e) => store.log("backup-failed", { error: String(e?.message ?? e).slice(0, 300) }))
        .finally(() => { this.backingUp = false; });
    }, 5 * 60_000);
    this.backupTimer.unref();

    R("POST", "/api/backups", async ({ body }) => {
      if (this.backingUp) throw new HttpError(409, "a backup is already being made");
      this.backingUp = true;
      try {
        const wait = Number(body.waitSeconds);
        const r = await backup(store, { pidStarted, waitMs: Number.isFinite(wait) && wait >= 0 ? wait * 1000 : undefined });
        return { name: path.basename(r.file), bytes: fs.statSync(r.file).size, counts: r.manifest.counts, interrupted: r.manifest.interrupted, leftOut: r.manifest.leftOut.length, skipped: r.manifest.skipped ?? [] };
      } finally { this.backingUp = false; }
    });
    R("GET", "/api/backups/:name", ({ params, res }) => {
      const name = params[0]!;
      const file = store.p("backups", name);
      if (!/^[\w.-]+\.tar\.gz$/.test(name) || !fs.existsSync(file)) throw new HttpError(404, "no such backup");
      res.writeHead(200, { "content-type": "application/gzip", "content-length": fs.statSync(file).size, "content-disposition": `attachment; filename="${name}"` });
      this.pipe(file, res);
    });
    R("DELETE", "/api/backups/:name", ({ params }) => {
      const name = params[0]!;
      if (!/^[\w.-]+\.tar\.gz$/.test(name) || !fs.existsSync(store.p("backups", name))) throw new HttpError(404, "no such backup");
      fs.rmSync(store.p("backups", name));
      fs.rmSync(summaryFile(store.p("backups", name)), { force: true });
      store.log("backup-deleted", { file: name });
    });
    R("POST", "/api/mail/seen", () => { store.setOwnerSeen(nowIso()); store.log("mail-seen", {}); });

    R("POST", "/api/employees/:id/interrupt", ({ params }) => ({ interrupted: engine.interrupt(this.emp(params[0]!).id) }));
    R("POST", "/api/employees/:id/compact", ({ params }) => { store.setState(this.emp(params[0]!).id, { compactDue: true }); engine.tick(); });
    R("POST", "/api/employees/:id/clear", ({ params }) => { store.setState(this.emp(params[0]!).id, { clearDue: true }); engine.tick(); });

    R("GET", "/api/feed", ({ url }) => {
      const name = (id: string) => (id === "owner" ? "Owner" : id === "office" ? "The Office" : (store.employee(id)?.name ?? id));
      const who = url.searchParams.get("employee");
      const work = url.searchParams.get("work");
      const list = store.messages()
        .filter((m) => (!who || m.from === who || m.to === who) && (!work || m.work === work))
        .reverse().slice(0, Math.min(Number(url.searchParams.get("limit")) || 200, 1000));
      return { messages: list.map((m) => ({ ...m, fromName: name(m.from), toName: name(m.to) })) };
    });

    R("GET", "/api/asks", () => this.openAsks());
    R("POST", "/api/asks/hire/:id/approve", ({ params, body }) => {
      if (body.runtime === "sdk" && !hasToken()) bad(NEEDS_TOKEN);
      const e = approveHire(store, params[0]!, {
        name: body.name || undefined, role: body.role || undefined, model: body.model || undefined,
        reportsTo: body.reportsTo || undefined, instructions: body.instructions || undefined,
        project: body.project ? String(body.project) : undefined,
        runtime: body.runtime === "terminal" ? "terminal" : body.runtime === "sdk" ? "sdk" : undefined,
        permissions: ["ask", "auto", "all"].includes(body.permissions) ? body.permissions : undefined,
      });
      engine.tick();
      return this.view(store.employee(e.id)!);
    });
    R("POST", "/api/asks/hire/:id/decline", ({ params, body }) => { declineHire(store, params[0]!, String(body.reason ?? "")); engine.tick(); });
    R("POST", "/api/asks/ask/:id/answer", ({ params, body }) => {
      if (!String(body.answer ?? "").trim()) bad("the answer is empty");
      answerAsk(store, params[0]!, String(body.answer));
      engine.tick();
    });
    R("POST", "/api/asks/permission/:id/allow", ({ params, body }) => { answerPermission(store, params[0]!, true, { always: Boolean(body.always) }); });
    R("POST", "/api/asks/permission/:id/deny", ({ params, body }) => { answerPermission(store, params[0]!, false, { reason: String(body.reason ?? "") || undefined }); });
    R("POST", "/api/mail/:id/reply", ({ params, body }) => {
      const parent = store.message(params[0]!) ?? bad("no such message");
      const r = sendMessage(store, "owner", { to: parent.from, type: "inform", subject: `Re: ${parent.subject}`.slice(0, 200), body: String(body.text ?? ""), replyTo: parent.id });
      if (!r.ok) bad(r.reason);
      engine.tick();
    });

    R("GET", "/api/tasks", () => ({ tasks: store.tasks().map((t) => ({ ...t, ownerName: t.owner ? (store.employee(t.owner)?.name ?? t.owner) : null })) }));

    // The Claude plan token. It is taken in and never given back.
    R("PUT", "/api/token", ({ body }) => {
      try { saveToken(store, String(body.token ?? "")); } catch (e) { bad((e as Error).message); }
      store.log("token-saved", { by: "owner" });
      engine.tick();
      return { tokenSet: hasToken(), tokenSource: tokenSource(store) };
    });
    R("DELETE", "/api/token", () => {
      clearToken(store);
      store.log("token-removed", { by: "owner" });
      return { tokenSet: hasToken(), tokenSource: tokenSource(store) };
    });

    // Keys and passwords for the employees' work. A value is taken in and never given back.
    R("GET", "/api/secrets", () => ({ secrets: listSecrets(store) }));
    R("PUT", "/api/secrets/:name", ({ params, body }) => {
      try { saveSecret(store, params[0]!, String(body.value ?? ""), String(body.note ?? "")); } catch (e) { bad((e as Error).message); }
      store.log("secret-saved", { by: "owner", name: params[0] });
      return { secrets: listSecrets(store) };
    });
    R("DELETE", "/api/secrets/:name", ({ params }) => {
      if (!dropSecret(store, params[0]!)) bad("no such secret");
      store.log("secret-removed", { by: "owner", name: params[0] });
      return { secrets: listSecrets(store) };
    });

    // Skills: the starters that came with the office and the owner's own. Changed here, then copied to Claude Code's folder.
    const skillsView = () => ({ skills: listSkills(store) });
    // The office's Codex: installed, its sandbox, its login (the plan only), and the models it offers.
    const codex = this.opts.codex ?? { bin: codexBin, sandbox: () => sandboxProblem() };
    R("GET", "/api/codex", () => codexStatus(store.codexHome(), codex.bin(), codex.sandbox));
    R("GET", "/api/codex/models", async () => {
      try { return { models: await codexModels(store.codexHome(), codex.bin()), problem: null }; }
      catch (e) { return { models: [], problem: String((e as Error)?.message ?? e).slice(0, 300) }; }
    });
    // Signing the office in from the browser: Codex gives a link and a one-time code for the owner to enter.
    const login = (this.codexLogin = new CodexLogin(() => store.codexHome(), codex.bin));
    const codexFailed = (e: unknown): never => bad(`Codex: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    R("GET", "/api/codex/login", () => login.get());
    R("POST", "/api/codex/login", async () => {
      const v = await login.start().catch(codexFailed);
      store.log("codex-login", { by: "owner", state: v.state });
      return v;
    });
    R("DELETE", "/api/codex/login", () => login.cancel());
    R("POST", "/api/codex/logout", async () => {
      await login.cancel();
      await codexLogout(store.codexHome(), codex.bin()).catch(codexFailed);
      store.log("codex-logout", { by: "owner" });
      return codexStatus(store.codexHome(), codex.bin(), codex.sandbox);
    });

    // The engines: the versions this release was tried with, what runs now, what is newer on npm. Codex and OpenCode
    // are installed by the office itself, at the tested version, as a job in the background that the page asks about.
    const engineErrors = new Map<ManagedEngine, string>();
    const eo = this.opts.engines ?? {};
    R("GET", "/api/engines", async () => ({ engines: await engineRows({ root: eo.root, fetch: eo.fetch }), errors: Object.fromEntries(engineErrors) }));
    R("POST", "/api/engines/:name/install", ({ params }) => {
      const name = params[0] as ManagedEngine;
      if (!MANAGED_ENGINES.includes(name)) throw new HttpError(400, "no such engine");
      engineErrors.delete(name);
      store.log("engine-install", { engine: name, version: MANAGED[name].version, by: "owner" });
      installEngine(name, { root: eo.root, npm: eo.npm }).then(
        (program) => store.log("engine-installed", { engine: name, version: MANAGED[name].version, program }),
        (e) => {
          const error = String((e as Error)?.message ?? e).slice(0, 500);
          engineErrors.set(name, error);
          store.log("engine-install-failed", { engine: name, version: MANAGED[name].version, error });
        },
      );
      return { started: true };
    });

    // The office's OpenCode: installed at the tried version, the providers its login has, their models and its default
    // model. The owner logs the office in to a provider here with an API key, or on the command line (the commands are
    // in the answer). A key goes from the page through OpenCode into its own auth.json: never logged, kept or sent back.
    const opencode = (this.opencodeInfo = this.opts.opencode ?? new OpenCodeInfo({ servers: new OpenCodeServers(), configDir: () => store.claudeHome() }));
    const opencodeFailed = (e: unknown): never => bad(`OpenCode: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    R("GET", "/api/opencode", ({ url }) => opencode.status(url.searchParams.get("fresh") === "1"));
    R("GET", "/api/opencode/providers", async () => {
      try { return { providers: await opencode.providers(), problem: null }; }
      catch (e) { return { providers: [], problem: String((e as Error)?.message ?? e).slice(0, 300) }; }
    });
    R("POST", "/api/opencode/login", async ({ body }) => {
      const provider = String(body.provider ?? "");
      const st = await opencode.login(provider, body.key).catch(opencodeFailed);
      store.log("opencode-login", { by: "owner", provider });
      return st;
    });
    R("POST", "/api/opencode/logout", async ({ body }) => {
      const provider = String(body.provider ?? "");
      const st = await opencode.logout(provider).catch(opencodeFailed);
      store.log("opencode-logout", { by: "owner", provider });
      return st;
    });

    R("GET", "/api/skills", skillsView);
    R("PUT", "/api/skills/:name", ({ params, body }) => {
      const name = params[0]!;
      if (typeof body.text === "string") {
        try { saveSkill(store, name, body.text); } catch (e) { bad((e as Error).message); }
      } else if (!listSkills(store).some((x) => x.name === name)) bad("no such skill");
      if ("on" in body) setSkillOn(store, name, Boolean(body.on));
      syncSkills(store);
      store.log("skill-saved", { by: "owner", name });
      engine.tick();
      return skillsView();
    });
    R("DELETE", "/api/skills/:name", ({ params }) => {
      if (!dropSkill(store, params[0]!)) bad("no such skill of your own; a starter can only be switched off");
      syncSkills(store);
      store.log("skill-removed", { by: "owner", name: params[0] });
      engine.tick();
      return skillsView();
    });

    // Outside tool servers (MCP). Only the owner adds one; a terminal employee starts again to pick up a change.
    const serversView = () => ({ servers: listToolServers(store), presets: PRESETS });
    R("GET", "/api/tool-servers", serversView);
    R("PUT", "/api/tool-servers/:name", ({ params, body }) => {
      try { saveToolServer(store, params[0]!, body); } catch (e) { bad((e as Error).message); }
      store.log("tool-server-saved", { by: "owner", name: params[0] });
      engine.tick();
      return serversView();
    });
    R("DELETE", "/api/tool-servers/:name", ({ params }) => {
      if (!dropToolServer(store, params[0]!)) bad("no such tool server");
      store.log("tool-server-removed", { by: "owner", name: params[0] });
      engine.tick();
      return serversView();
    });

    R("GET", "/api/settings", () => ({ defaultHouseRules: DEFAULT_HOUSE_RULES, settings: store.settings(), schedules: store.schedules(), scheduleState: store.scheduleState(), username: auth.username() }));
    R("PUT", "/api/settings", ({ body }) => {
      const cur = store.settings() as unknown as Record<string, unknown>;
      for (const k of SETTING_KEYS) {
        if (!(k in body)) continue;
        if (k === "allowedCommands") {
          if (!Array.isArray(body[k]) || body[k].some((c: unknown) => typeof c !== "string" || !/^[\w./-]+$/.test(c))) bad("allowedCommands is a list of command names");
          cur[k] = body[k];
        } else if (k === "backupSkip") {
          // Paths inside employees' folders only: the rules can never take the office's own records out of a backup.
          if (!Array.isArray(body[k]) || body[k].length > 100 || body[k].some((c: unknown) => typeof c !== "string" || c.length > 200 || !/^employees\/[^\s]+$/.test(c.trim()) || c.split("/").includes("..")))
            bad("backupSkip is a list of paths that start with employees/, such as employees/*/tools/pg");
          cur[k] = body[k].map((c: string) => c.trim());
        } else if (k === "defaultModel") cur[k] = String(body[k]);
        else if (k === "heartbeat") cur[k] = Boolean(body[k]);
        else if (k === "houseRules") {
          if (typeof body[k] !== "string" || body[k].length > 8000) bad("houseRules is text of at most 8000 characters");
          cur[k] = body[k];
        }
        else if (k === "permissions") {
          if (!["ask", "auto", "all"].includes(body[k])) bad("permissions is one of ask, auto, all");
          cur[k] = body[k];
        }
        else {
          const n = Number(body[k]);
          if (!Number.isFinite(n) || n < (ZERO_OK.has(k) ? 0 : 1)) bad(`${k} must be a number of ${ZERO_OK.has(k) ? 0 : 1} or more`);
          cur[k] = n;
        }
      }
      store.saveSettings(cur as unknown as OfficeSettings);
      store.log("settings-changed", { by: "owner" });
      return { settings: store.settings() };
    });
    R("POST", "/api/password", ({ body, req }) => {
      const r = auth.login(auth.username(), String(body.current ?? ""), this.client(req));
      if ("error" in r) throw new HttpError(r.locked ? 429 : 403, r.locked ? r.error : "the current password is wrong");
      auth.setOwner(auth.username(), String(body.next ?? ""));
    });

    R("POST", "/api/schedules", ({ body }) => {
      const e = this.emp(String(body.employee ?? ""));
      const every = Number(body.everyMinutes);
      if (!(every >= 1) || !String(body.text ?? "").trim()) bad("a schedule needs minutes (1 or more) and a text");
      const s: Schedule = { id: newId("sch"), employee: e.id, everyMinutes: every, text: String(body.text).trim(), createdAt: nowIso() };
      store.saveSchedules([...store.schedules(), s]);
      return s;
    });
    R("DELETE", "/api/schedules/:id", ({ params }) => { store.saveSchedules(store.schedules().filter((s) => s.id !== params[0])); });
    // The floor manager's stand-up, made again after the owner deleted it.
    R("POST", "/api/standup", () => {
      const fm = store.ensureFloorManager();
      if (!store.schedules().some((s) => s.kind === "standup")) {
        store.saveSchedules([...store.schedules(), { id: "standup", employee: fm.id, everyMinutes: 60, text: STANDUP_TEXT, createdAt: nowIso(), kind: "standup" }]);
      }
    });

    R("POST", "/api/projects", ({ body }) => {
      addProject(store, String(body.name ?? ""), { git: body.git ? String(body.git) : undefined, plain: Boolean(body.plain) });
      return { name: body.name };
    });

    R("GET", "/api/usage", () => {
      const rows = readLines<{ employee: string; costUsd: number; input: number; output: number; cacheRead: number; cacheWrite: number }>(store.p("usage.jsonl"));
      const by: Record<string, { name: string; turns: number; costUsd: number; input: number; output: number; cached: number }> = {};
      for (const r of rows) {
        const x = (by[r.employee] ??= { name: store.employee(r.employee)?.name ?? r.employee, turns: 0, costUsd: 0, input: 0, output: 0, cached: 0 });
        x.turns++; x.costUsd += r.costUsd ?? 0; x.input += r.input ?? 0; x.output += r.output ?? 0; x.cached += (r.cacheRead ?? 0) + (r.cacheWrite ?? 0);
      }
      return { byEmployee: by, note: "Cost is an estimate at API prices. A Claude plan is not billed per token. Terminal employees report tokens only, so they add nothing to the cost." };
    });

    // Open or download a file an employee named, when it is inside the office's folders.
    R("GET", "/api/file", ({ url, res }) => {
      const file = this.dataFile(url.searchParams.get("path") ?? "");
      const type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      // Only kinds that cannot run script are shown in the browser. An SVG can, so it is downloaded like any other file.
      const inline = /^(image\/(png|jpeg|gif|webp|x-icon)|text\/plain|application\/pdf)/.test(type) && !url.searchParams.has("download");
      try { fs.closeSync(fs.openSync(file, "r")); } catch { throw new HttpError(403, "that file cannot be read"); }
      res.writeHead(200, {
        "content-type": type, "content-length": fs.statSync(file).size, "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename="${path.basename(file).replace(/"/g, "")}"`,
      });
      this.pipe(file, res);
    });
    R("GET", "/api/file-exists", ({ url }) => {
      try {
        const file = this.dataFile(url.searchParams.get("path") ?? "", url.searchParams.get("employee") ?? undefined);
        return { exists: true, path: path.relative(fs.realpathSync(store.root), file) };
      } catch { return { exists: false }; }
    });
  }
}
