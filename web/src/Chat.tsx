// The chat with one employee: the whole conversation of a session (wakes, words, tool calls, status lines),
// live while a turn runs, older parts loaded on scrolling up; the box to type in with file attach; and the
// buttons to step in (interrupt, stop, pause, compact, clear).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  api, cost, duration, errorText, fileSize, fileUrl, fullTime, newMessageId, shortId, tokens, when,
  type Attachment, type EmployeeView, type Floor, type RecordEvent, type RecordPage,
} from "./api.ts";
import { onLive } from "./live.ts";
import { chatHash, go } from "./App.tsx";
import { RichText } from "./RichText.tsx";
import { TerminalView } from "./TerminalView.tsx";
import { StateDot, stateClass } from "./Tree.tsx";
import { shirtOf } from "./Floor.tsx";
import { usePhone } from "./phone.ts";

// ---- keeping the list of events right ----

type ToolUse = Extract<RecordEvent, { type: "tool_use" }>;
type ToolResult = Extract<RecordEvent, { type: "tool_result" }>;
type Wake = Extract<RecordEvent, { type: "wake" }>;

/** What makes an event the same event: its turn, time, type and id. */
function keyOf(e: RecordEvent): string {
  const id = e.type === "tool_use" || e.type === "tool_result" ? e.id : e.type === "text" ? String(e.text.length) : "";
  return `${e.turn}|${e.t}|${e.type}|${id}`;
}

interface Loaded { events: RecordEvent[]; start: number }

/** Put a freshly fetched newest part together with what is already shown, adding nothing twice. */
function mergeLatest(old: Loaded, page: RecordPage): Loaded {
  const fresh = page.events;
  if (!old.events.length) return { events: fresh, start: page.start };
  const freshKeys = new Set(fresh.map(keyOf));
  const firstShared = old.events.findIndex((e) => freshKeys.has(keyOf(e)));
  if (firstShared === -1) {
    // Nothing in common: either what is shown arrived live after the fetch was answered, or a lot was missed.
    const last = fresh[fresh.length - 1];
    const allNewer = !last || old.events.every((e) => e.t >= last.t);
    return { events: allNewer ? [...fresh, ...old.events] : fresh, start: page.start };
  }
  const older = old.events.slice(0, firstShared);
  const newer = old.events.slice(firstShared).filter((e) => !freshKeys.has(keyOf(e)));
  return { events: [...older, ...fresh, ...newer], start: older.length ? old.start : page.start };
}

function appendLive(old: Loaded, e: RecordEvent): Loaded {
  const key = keyOf(e);
  for (let i = old.events.length - 1; i >= Math.max(0, old.events.length - 500); i--) {
    if (keyOf(old.events[i]!) === key) return old;
  }
  return { events: [...old.events, e], start: old.start };
}

// ---- one row per thing that happened ----

const SOURCE_NAMES: Record<string, string> = { owner: "Owner", mail: "Mail", schedule: "Schedule", recovery: "Recovery", office: "The Office" };

function oneLine(input: unknown): string {
  let s: string;
  if (typeof input === "string") s = input;
  else if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    const pick = ["command", "file_path", "path", "pattern", "url", "query", "description", "subject", "prompt", "to"].find((k) => typeof o[k] === "string" && o[k]);
    const firstString = Object.values(o).find((v) => typeof v === "string" && v);
    s = pick ? String(o[pick]) : typeof firstString === "string" ? firstString : JSON.stringify(input);
  } else s = input === undefined ? "" : JSON.stringify(input);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 160 ? `${s.slice(0, 160)}…` : s;
}

function ToolRow({ use, result }: { use: ToolUse | null; result: ToolResult | null }) {
  const [open, setOpen] = useState(false);
  const failed = result?.isError === true;
  const input = use ? (typeof use.input === "string" ? use.input : JSON.stringify(use.input, null, 2)) : "";
  return (
    <div className={`tool${failed ? " failed" : ""}${open ? " open" : ""}`}>
      <button className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span className="tool-name">{use ? use.name : "Tool result"}</span>
        <span className="tool-sum">{use ? oneLine(use.input) : "its call is further up, in an older part"}</span>
        {failed && <span className="tool-mark bad">error</span>}
        {!result && <span className="tool-mark">no result yet</span>}
      </button>
      {open && (
        <div className="tool-body">
          {use && (
            <>
              <div className="tool-label">Input</div>
              <pre className="mono-box">{input}</pre>
            </>
          )}
          <div className="tool-label">{failed ? "Result (error)" : "Result"}</div>
          {result
            ? <pre className={`mono-box${failed ? " bad" : ""}`}>{result.content || "(empty)"}</pre>
            : <p className="muted small">No result yet.</p>}
          {result?.truncated && <p className="muted small">The result was long and has been cut.</p>}
        </div>
      )}
    </div>
  );
}

function AttachmentLinks({ employee, list }: { employee: string; list: Attachment[] }) {
  if (!list.length) return null;
  return (
    <ul className="files">
      {list.map((a) => {
        const path = `employees/${employee}/${a.path}`;
        return (
          <li key={a.path}>
            <a href={fileUrl(path)} target="_blank" rel="noreferrer">{a.name}</a>
            <span className="muted small"> {fileSize(a.size)} </span>
            <a className="file-dl" href={fileUrl(path, true)} aria-label={`Download ${a.name}`}>download</a>
          </li>
        );
      })}
    </ul>
  );
}

function WakeBlock({ e, employee, dataRoot }: { e: Wake; employee: string; dataRoot: string }) {
  const fromOwner = e.sources.includes("owner");
  return (
    <div className={`wake${fromOwner ? " from-owner" : ""}`}>
      <div className="wake-head">
        {e.sources.map((s) => <span key={s} className={`source ${s}`}>{SOURCE_NAMES[s] ?? s}</span>)}
        <time title={fullTime(e.t)}>{when(e.t)}</time>
      </div>
      {e.text && <RichText text={e.text} employee={employee} dataRoot={dataRoot} />}
      <AttachmentLinks employee={employee} list={e.attachments ?? []} />
    </div>
  );
}

function StatusLine({ kind, children, t }: { kind: string; children: React.ReactNode; t: string }) {
  return (
    <div className={`status ${kind}`}>
      <span className="status-text">{children}</span>
      <time title={fullTime(t)}>{when(t)}</time>
    </div>
  );
}

function EventRow({ e, employee, dataRoot }: { e: RecordEvent; employee: string; dataRoot: string }) {
  switch (e.type) {
    case "wake":
      return <WakeBlock e={e} employee={employee} dataRoot={dataRoot} />;
    case "text":
      return <div className="said"><RichText text={e.text} employee={employee} dataRoot={dataRoot} /></div>;
    case "turn_started":
      return <StatusLine kind="quiet" t={e.t}>Turn started · {e.model} · {e.resumed ? "same session" : "new session"}</StatusLine>;
    case "turn_ended":
      return (
        <StatusLine kind="quiet" t={e.t}>
          Turn ended · took {duration(e.durationMs)}
          {e.contextTokens != null && <> · context {tokens(e.contextTokens)} tokens</>}{e.costUsd > 0 && <> · about {cost(e.costUsd)}</>}
        </StatusLine>
      );
    case "turn_failed":
      return <StatusLine kind={e.interrupted ? "warn" : "bad"} t={e.t}>{e.interrupted ? "Turn interrupted" : "Turn failed"}{e.error ? `: ${e.error}` : ""}</StatusLine>;
    case "compacted":
      return <StatusLine kind="quiet" t={e.t}>Context made smaller: {tokens(e.preTokens)}{e.postTokens != null ? ` → ${tokens(e.postTokens)}` : ""} tokens</StatusLine>;
    case "guard":
      return <StatusLine kind="warn" t={e.t}>Guardrail ({e.rule}, level {e.level}): {e.text}</StatusLine>;
    default:
      return null;
  }
}

type Item =
  | { key: string; kind: "event"; e: RecordEvent }
  | { key: string; kind: "tool"; use: ToolUse | null; result: ToolResult | null };

function toItems(events: RecordEvent[]): Item[] {
  const results = new Map<string, ToolResult>();
  const uses = new Set<string>();
  for (const e of events) {
    if (e.type === "tool_result") results.set(e.id, e);
    else if (e.type === "tool_use") uses.add(e.id);
  }
  const seen = new Map<string, number>();
  const items: Item[] = [];
  for (const e of events) {
    if (e.type === "tool_result" && uses.has(e.id)) continue; // shown inside its call's row
    const base = keyOf(e);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const key = n ? `${base}#${n}` : base;
    if (e.type === "tool_use") items.push({ key, kind: "tool", use: e, result: results.get(e.id) ?? null });
    else if (e.type === "tool_result") items.push({ key, kind: "tool", use: null, result: e });
    else items.push({ key, kind: "event", e });
  }
  return items;
}

/** On a phone the steps of a turn (tool calls, and the lines that say a turn began or ended) fold into one line. */
type Row = Item | { key: string; kind: "steps"; items: Item[]; tools: number; failed: number };

const QUIET = new Set(["turn_started", "turn_ended", "compacted"]);

function foldSteps(items: Item[]): Row[] {
  const rows: Row[] = [];
  let run: Item[] = [];
  const close = () => {
    if (!run.length) return;
    const tools = run.filter((i) => i.kind === "tool");
    // A run with no tool call in it is only "turn started, turn ended": nothing worth a line.
    if (tools.length) rows.push({ key: `steps|${run[0]!.key}`, kind: "steps", items: run, tools: tools.length, failed: tools.filter((i) => i.kind === "tool" && i.result?.isError === true).length });
    run = [];
  };
  for (const it of items) {
    if (it.kind === "tool" || QUIET.has(it.e.type)) run.push(it);
    else { close(); rows.push(it); }
  }
  close();
  return rows;
}

function StepsRow({ row, employee, dataRoot }: { row: Extract<Row, { kind: "steps" }>; employee: string; dataRoot: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`steps${open ? " open" : ""}`}>
      <button className="steps-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
        {row.tools} step{row.tools === 1 ? "" : "s"}
        {row.failed > 0 && <span className="tool-mark bad">{row.failed} error{row.failed === 1 ? "" : "s"}</span>}
      </button>
      {open && row.items.map((it) =>
        it.kind === "tool"
          ? <ToolRow key={it.key} use={it.use} result={it.result} />
          : <EventRow key={it.key} e={it.e} employee={employee} dataRoot={dataRoot} />,
      )}
    </div>
  );
}

// ---- the box to type in ----

interface Chip {
  key: string;
  name: string;
  size: number;
  state: "uploading" | "done" | "failed";
  attachment?: Attachment;
  error?: string;
}

function Composer({ employee, addFilesRef, onSent, phone = false }: {
  employee: EmployeeView;
  /** A phone: a shorter box, with a plus for files. */
  phone?: boolean;
  /** The chat hands dropped files to the composer through this. */
  addFilesRef: React.MutableRefObject<((files: File[]) => void) | null>;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [chips, setChips] = useState<Chip[]>([]);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const draftId = useRef(newMessageId());
  const fileInput = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const counter = useRef(0);

  const addFiles = useCallback((files: File[]) => {
    const message = draftId.current;
    for (const original of files) {
      const key = `f${counter.current++}`;
      // A pasted picture is always called "image.png"; give each its own name.
      const file = /^image\.\w+$/.test(original.name) || !original.name
        ? new File([original], `pasted-${Date.now()}-${key}.${(original.type.split("/")[1] ?? "png").replace(/[^\w]/g, "")}`, { type: original.type })
        : original;
      setChips((c) => [...c, { key, name: file.name, size: file.size, state: "uploading" }]);
      api.upload(employee.id, message, file).then(
        (attachment) => setChips((c) => c.map((x) => (x.key === key ? { ...x, state: "done", attachment } : x))),
        (e) => setChips((c) => c.map((x) => (x.key === key ? { ...x, state: "failed", error: errorText(e) } : x))),
      );
    }
  }, [employee.id]);

  useEffect(() => {
    addFilesRef.current = addFiles;
    return () => { addFilesRef.current = null; };
  }, [addFiles, addFilesRef]);

  // The box grows with what is typed, up to a limit set in the styles.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [text]);

  const uploading = chips.some((c) => c.state === "uploading");
  const failed = chips.some((c) => c.state === "failed");
  const canSend = !sending && !uploading && !failed && (text.trim() !== "" || chips.length > 0);

  const send = async () => {
    if (!canSend) {
      if (uploading) setError("Wait for the files to finish uploading.");
      else if (failed) setError("Remove the file that failed, then send.");
      return;
    }
    setSending(true);
    setError("");
    try {
      const attachments = chips.flatMap((c) => (c.attachment ? [c.attachment] : []));
      await api.post(`/api/employees/${encodeURIComponent(employee.id)}/say`, { id: draftId.current, text, attachments });
      setText("");
      setChips([]);
      draftId.current = newMessageId();
      onSent();
    } catch (e) {
      setError(`Not sent: ${errorText(e)}`);
    } finally {
      setSending(false);
      box.current?.focus();
    }
  };

  const hint = employee.live === "stopped" || employee.live === "paused"
    ? `${employee.name} is ${employee.live}. A message waits until you start it again.`
    : employee.live === "running"
      ? `${employee.name} is working. A message is taken up when this turn ends.`
      : "";

  return (
    <div className="composer">
      {chips.length > 0 && (
        <ul className="chips">
          {chips.map((c) => (
            <li key={c.key} className={`chip ${c.state}`} title={c.error ?? ""}>
              <span className="chip-name">{c.name}</span>
              <span className="chip-note">
                {c.state === "uploading" ? "uploading…" : c.state === "failed" ? `failed: ${c.error ?? ""}` : fileSize(c.size)}
              </span>
              <button className="chip-x" onClick={() => setChips((list) => list.filter((x) => x.key !== c.key))} aria-label={`Remove ${c.name}`}>×</button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="composer-row">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button className={phone ? "attach-plus" : ""} onClick={() => fileInput.current?.click()} aria-label="Attach files" title="Attach files (you can also drop them here or paste a picture)">{phone ? "+" : "Attach"}</button>
        <textarea
          ref={box}
          rows={1}
          value={text}
          placeholder={phone ? `Message ${employee.name}` : `Write to ${employee.name}. Enter sends, Shift+Enter makes a new line.`}
          aria-label={`Message to ${employee.name}`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // On a phone Enter makes a new line; the Send button sends.
            if (e.key === "Enter" && !phone && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
        />
        <button className="primary" onClick={() => void send()} disabled={!canSend}>{sending ? "Sending…" : "Send"}</button>
      </div>
      {hint && <p className="muted small hint">{hint}</p>}
    </div>
  );
}

// ---- what the employee remembers ----

type View = "term" | "talk" | "notes";

const MEMORY_FILES = [
  { file: "memory.md", title: "Memory", what: "Durable facts and rules. It lasts across sessions; the employee writes it." },
  { file: "handoff.md", title: "Handoff", what: "Work in flight: the spec, the state and what is next for each job. A fresh session starts from this." },
  { file: "identity.md", title: "Identity", what: "Who the employee is. The app writes it from the employee's settings." },
];

/** The employee's own notes, read from its folder: what it carries from one session to the next. */
function MemoryView({ employee, dataRoot }: { employee: EmployeeView; dataRoot: string }) {
  const [texts, setTexts] = useState<Record<string, string | null>>({});
  const [stamp, setStamp] = useState(0);
  useEffect(() => {
    let live = true;
    for (const { file } of MEMORY_FILES) {
      fetch(`${fileUrl(`employees/${employee.id}/${file}`)}&t=${stamp}`, { credentials: "same-origin" })
        .then((r) => (r.ok ? r.text() : null), () => null)
        .then((t) => { if (live) setTexts((old) => ({ ...old, [file]: t })); });
    }
    return () => { live = false; };
  }, [employee.id, employee.lastTurnAt, stamp]);
  return (
    <div className="notes">
      <p className="muted notes-top">
        What {employee.name} carries from one session to the next. Read-only here; it changes as {employee.name} works.{" "}
        <button className="link" onClick={() => setStamp((s) => s + 1)}>Reload</button>
      </p>
      {MEMORY_FILES.map(({ file, title, what }) => {
        const text = texts[file];
        return (
          <section key={file} className="note-card">
            <h2>{title} <code>{file}</code></h2>
            <p className="muted small">{what}</p>
            {text === undefined
              ? <p className="muted">Loading…</p>
              : text === null
                ? <p className="muted">Could not read this file.</p>
                : text.trim() ? <RichText text={text} employee={employee.id} dataRoot={dataRoot} /> : <p className="muted">Empty.</p>}
          </section>
        );
      })}
    </div>
  );
}

// ---- the chat ----

export function Chat({ employee, session, floor, refresh }: {
  employee: EmployeeView;
  /** A past session to read, or null for the current one. */
  session: string | null;
  floor: Floor;
  refresh: () => Promise<void>;
}) {
  const id = employee.id;
  const readOnly = session !== null;
  const [loaded, setLoaded] = useState<Loaded>({ events: [], start: 0 });
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const [dragging, setDragging] = useState(false);

  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** The height of the list before older events were put on top, to keep the view where it was. */
  const heightBefore = useRef<number | null>(null);
  /** The session the shown events belong to, as far as we know. */
  const known = useRef<string | null>(employee.sessionId);
  const loadSeq = useRef(0);
  const olderBusy = useRef(false);
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);

  const recordPath = useCallback((extra = "") => {
    const q = [session ? `session=${encodeURIComponent(session)}` : "", extra].filter(Boolean).join("&");
    return `/api/employees/${encodeURIComponent(id)}/record${q ? `?${q}` : ""}`;
  }, [id, session]);

  /** Fetch the newest part. `reset` throws away what is shown (the session changed). */
  const load = useCallback(async (reset: boolean) => {
    const seq = ++loadSeq.current;
    if (reset) setLoaded({ events: [], start: 0 });
    try {
      const page = await api.get<RecordPage>(recordPath());
      if (seq !== loadSeq.current) return;
      if (!session) known.current = page.sessionId;
      setLoaded((old) => mergeLatest(old, page));
      setError("");
    } catch (e) {
      if (seq === loadSeq.current) setError(`Could not load the conversation: ${errorText(e)}`);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [recordPath, session]);

  useEffect(() => { void load(false); }, [load]);

  // Live events of the shown employee, and a refetch each time the connection comes back.
  useEffect(() => {
    if (readOnly) return;
    return onLive((m) => {
      if (m.type === "open") void load(false);
      if (m.type !== "record" || m.employee !== id) return;
      if (known.current !== null && m.session !== known.current) {
        // A new session began: start the view again from what the server has.
        known.current = m.session;
        void load(true);
        return;
      }
      known.current = m.session;
      setLoaded((old) => appendLive(old, m.event));
    });
  }, [id, readOnly, load]);

  // The floor says the session changed (cleared, or a first session got its id).
  useEffect(() => {
    if (readOnly || employee.sessionId === known.current) return;
    const reset = known.current !== null;
    known.current = employee.sessionId;
    void load(reset);
  }, [employee.sessionId, readOnly, load]);

  const loadOlder = useCallback(async () => {
    if (olderBusy.current || loaded.start <= 0) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    try {
      const page = await api.get<RecordPage>(recordPath(`before=${loaded.start}`));
      heightBefore.current = scroller.current?.scrollHeight ?? null;
      setLoaded((old) => {
        if (old.start !== loaded.start) return old; // the list was replaced meanwhile
        const have = new Set(old.events.map(keyOf));
        return { events: [...page.events.filter((e) => !have.has(keyOf(e))), ...old.events], start: page.start };
      });
      setError("");
    } catch (e) {
      setError(`Could not load older parts: ${errorText(e)}`);
    } finally {
      olderBusy.current = false;
      setLoadingOlder(false);
    }
  }, [loaded.start, recordPath]);

  // After the list changes: stay where the owner was reading, or follow the newest when at the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (heightBefore.current !== null) {
      el.scrollTop += el.scrollHeight - heightBefore.current;
      heightBefore.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [loaded]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    stick.current = bottom;
    setAtBottom(bottom);
    if (el.scrollTop < 150 && loaded.start > 0) void loadOlder();
  };

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setAtBottom(true);
    el.scrollTop = el.scrollHeight;
  };

  const items = useMemo(() => toItems(loaded.events), [loaded.events]);
  const phone = usePhone();
  const rows = useMemo<Row[]>(() => (phone ? foldSteps(items) : items), [phone, items]);
  // A phone opens on the conversation every time; the terminal and the rest are behind "More".
  const [phoneView, setPhoneView] = useState<View>("talk");
  const [menu, setMenu] = useState(false);

  // What a terminal employee's page shows: its terminal or its conversation, one at a time. The choice is kept.
  const [picked, setViewState] = useState<View>(() => {
    try { return localStorage.getItem("office.view") === "talk" ? "talk" : "term"; } catch { return "term"; }
  });
  const setView = (v: View) => {
    setViewState(v);
    // Memory is a look, not a way of working: only the choice between the other two is kept.
    if (v !== "notes") { try { localStorage.setItem("office.view", v); } catch { /* the choice just is not kept */ } }
  };

  // ---- the buttons ----

  const act = async (label: string, fn: () => Promise<string | void>) => {
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const said = await fn();
      if (said) setNotice(said);
      await refresh();
    } catch (e) {
      setError(`${label} did not work: ${errorText(e)}`);
    } finally {
      setBusy("");
    }
  };
  const base = `/api/employees/${encodeURIComponent(id)}`;
  const setStatus = (status: string) => api.patch(base, { status }).then(() => undefined);
  const running = floor.running.includes(id) || employee.live === "running";

  const sessions = [...employee.pastSessions].reverse();
  // An employee that runs as a terminal has it one click away from its conversation.
  const hasTerminal = employee.runtime === "terminal" && !readOnly && employee.status === "active";
  const want = phone ? phoneView : picked;
  const view: View = want === "term" && !hasTerminal ? "talk" : want;
  const show = (v: View) => { if (phone) { setPhoneView(v); setMenu(false); } else setView(v); };
  const viewName = (v: View) => (v === "term" ? "Terminal" : v === "notes" ? "Memory" : "Conversation");
  const views: View[] = hasTerminal ? ["talk", "term", "notes"] : ["talk", "notes"];

  return (
    <section
      className="chat"
      onDragOver={(e) => {
        if (readOnly || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (readOnly || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(false);
        addFilesRef.current?.(Array.from(e.dataTransfer.files));
      }}
    >
      {phone ? (
        <>
          <header className="chat-head phone">
            <a className="button back-btn" href="#/" aria-label="Back to the floor">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3L5 8l5 5" /></svg>
            </a>
            <span className="chat-name">{employee.name}</span>
            <span className={`pill ${stateClass(employee.live)}`}><StateDot live={employee.live} />{employee.live}</span>
            {running && (
              <button
                disabled={busy !== ""}
                onClick={() => act("Interrupt", async () => {
                  const r = await api.post<{ interrupted: boolean }>(`${base}/interrupt`);
                  return r.interrupted ? "" : "Nothing was running.";
                })}
              >Interrupt</button>
            )}
            <button className="more-btn" onClick={() => setMenu((m) => !m)} aria-expanded={menu}>More</button>
          </header>
          {view !== "talk" && (
            <div className="chat-note">
              <span>{viewName(view)}</span>
              <button className="link" onClick={() => show("talk")}>Back to the conversation</button>
            </div>
          )}
          {menu && (
            <>
              <div className="sheet-scrim" onClick={() => setMenu(false)} />
              <div className="sheet" role="dialog" aria-label={`More for ${employee.name}`}>
                <p className="muted small sheet-role">{employee.role}</p>
                {!readOnly && views.filter((v) => v !== view).map((v) => (
                  <button key={v} onClick={() => show(v)}>{viewName(v)}</button>
                ))}
                <label className="session-pick">
                  <span className="sr-only">Session</span>
                  <select value={session ?? ""} onChange={(e) => go(chatHash(id, e.target.value || null))}>
                    <option value="">Current session</option>
                    {sessions.map((s, i) => (
                      <option key={s} value={s}>Past session {sessions.length - i} ({shortId(s)})</option>
                    ))}
                  </select>
                </label>
                <div className="sheet-row" onClick={() => setMenu(false)}>
                  {employee.status === "stopped"
                    ? <button disabled={busy !== ""} onClick={() => act("Start", () => setStatus("active"))}>Start</button>
                    : <button disabled={busy !== ""} onClick={() => act("Stop", () => setStatus("stopped"))} title="Take no more turns until started again">Stop</button>}
                  {employee.status === "paused"
                    ? <button disabled={busy !== ""} onClick={() => act("Resume", () => setStatus("active"))}>Resume</button>
                    : employee.status === "active" && <button disabled={busy !== ""} onClick={() => act("Pause", () => setStatus("paused"))}>Pause</button>}
                  <button
                    disabled={busy !== ""}
                    title="Shrink the context, keeping a summary"
                    onClick={() => act("Compact", async () => { await api.post(`${base}/compact`); return "Compact asked for. It happens before the next turn."; })}
                  >Compact</button>
                  <button
                    disabled={busy !== ""}
                    title="End this session and start a fresh one that reads the handoff notes"
                    onClick={() => {
                      if (!window.confirm(`Clear ${employee.name}'s session? It ends this conversation and starts a fresh one from the handoff notes. The old one stays readable under past sessions.`)) return;
                      void act("Clear", async () => { await api.post(`${base}/clear`); return "Clear asked for. The handoff notes are brought up to date first."; });
                    }}
                  >Clear</button>
                  <a className="button" href={`#/employees/${encodeURIComponent(id)}`}>Edit</a>
                </div>
                <button className="link sheet-close" onClick={() => setMenu(false)}>Close</button>
              </div>
            </>
          )}
        </>
      ) : (
      <header className="chat-head">
        <div className="chat-who">
          <span className="avatar" style={{ background: employee.isFloorManager ? "#161B26" : shirtOf(id) }} aria-hidden="true">{employee.name.charAt(0).toUpperCase()}</span>
          <span className="chat-id">
            <span className="chat-name">{employee.name}</span>
            <span className="muted chat-role">{employee.role}</span>
          </span>
          <span className={`pill ${stateClass(employee.live)}`}><StateDot live={employee.live} />{employee.live}</span>
        </div>
        <div className="chat-tools">
          {!readOnly && (
            <span className="seg" role="group" aria-label="What to show">
              {views.map((v) => (
                <button key={v} className={view === v ? "on" : ""} aria-pressed={view === v} onClick={() => show(v)}>{viewName(v)}</button>
              ))}
            </span>
          )}
          <label className="session-pick">
            <span className="sr-only">Session</span>
            <select value={session ?? ""} onChange={(e) => go(chatHash(id, e.target.value || null))}>
              <option value="">Current session</option>
              {sessions.map((s, i) => (
                <option key={s} value={s}>Past session {sessions.length - i} ({shortId(s)})</option>
              ))}
            </select>
          </label>
          {running && (
            <button
              disabled={busy !== ""}
              onClick={() => act("Interrupt", async () => {
                const r = await api.post<{ interrupted: boolean }>(`${base}/interrupt`);
                return r.interrupted ? "" : "Nothing was running.";
              })}
            >Interrupt</button>
          )}
          {employee.status === "stopped"
            ? <button disabled={busy !== ""} onClick={() => act("Start", () => setStatus("active"))}>Start</button>
            : <button disabled={busy !== ""} onClick={() => act("Stop", () => setStatus("stopped"))} title="Take no more turns until started again">Stop</button>}
          {employee.status === "paused"
            ? <button disabled={busy !== ""} onClick={() => act("Resume", () => setStatus("active"))}>Resume</button>
            : employee.status === "active" && <button disabled={busy !== ""} onClick={() => act("Pause", () => setStatus("paused"))}>Pause</button>}
          <button
            disabled={busy !== ""}
            title="Shrink the context, keeping a summary"
            onClick={() => act("Compact", async () => { await api.post(`${base}/compact`); return "Compact asked for. It happens before the next turn."; })}
          >Compact</button>
          <button
            disabled={busy !== ""}
            title="End this session and start a fresh one that reads the handoff notes"
            onClick={() => {
              if (!window.confirm(`Clear ${employee.name}'s session? It ends this conversation and starts a fresh one from the handoff notes. The old one stays readable under past sessions.`)) return;
              void act("Clear", async () => { await api.post(`${base}/clear`); return "Clear asked for. The handoff notes are brought up to date first."; });
            }}
          >Clear</button>
          <a className="button" href={`#/employees/${encodeURIComponent(id)}`}>Edit</a>
        </div>
      </header>
      )}

      {(error || notice) && (
        <div className={`chat-note ${error ? "bad" : ""}`} role={error ? "alert" : "status"}>
          <span>{error || notice}</span>
          <button className="link" onClick={() => { setError(""); setNotice(""); }}>dismiss</button>
        </div>
      )}
      {readOnly && (
        <div className="chat-note">
          <span>You are reading a past session. It cannot be written to.</span>
          <a href={chatHash(id)}>Back to the current session</a>
        </div>
      )}

      <div className={`chat-mid view-${view}${hasTerminal ? " with-term" : ""}`}>
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat-top">
          {loading
            ? "Loading…"
            : loaded.start > 0
              ? <button className="link" onClick={() => void loadOlder()} disabled={loadingOlder}>{loadingOlder ? "Loading older parts…" : "Load older parts"}</button>
              : loaded.events.length > 0 ? "Start of the session" : readOnly ? "This session has nothing recorded." : `Nothing yet. Write to ${employee.name} below.`}
        </div>
        {rows.map((it) =>
          it.kind === "steps"
            ? <StepsRow key={it.key} row={it} employee={id} dataRoot={floor.dataRoot} />
            : it.kind === "tool"
              ? <ToolRow key={it.key} use={it.use} result={it.result} />
              : <EventRow key={it.key} e={it.e} employee={id} dataRoot={floor.dataRoot} />,
        )}
      </div>
      {!atBottom && <button className="to-bottom" onClick={toBottom}>Jump to newest</button>}
      {hasTerminal && <TerminalView key={id} employee={id} name={employee.name} />}
      {view === "notes" && <MemoryView employee={employee} dataRoot={floor.dataRoot} />}
      </div>

      {!readOnly && view === "talk" && <Composer employee={employee} addFilesRef={addFilesRef} onSent={toBottom} phone={phone} />}
      {hasTerminal && view === "term" && !phone && (
        <p className="term-hint">You are typing straight into {employee.name}'s session. Esc interrupts. To send a message with files, switch to Conversation.</p>
      )}
      {dragging && <div className="drop-veil">Drop files to attach them</div>}
    </section>
  );
}
