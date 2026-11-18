// What waits on the owner: hire requests, questions, permission questions, and mail sent to the owner.
// Each has its answer buttons; a failed answer shows the server's reason next to it.
import { useEffect, useState } from "react";
import {
  api, errorText, fullTime, when,
  type Asks, type Floor, type HireAsk, type OwnerMail, type PermissionAsk, type QuestionAsk,
} from "./api.ts";
import { chatHash } from "./App.tsx";
import { EMPTY_EMPLOYEE, EmployeeForm } from "./Employees.tsx";

/** Runs one answer, shows its error, and refetches when it worked. */
function useAction(refresh: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      await fn();
      await refresh();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function From({ id, name, time }: { id: string; name: string; time: string }) {
  return (
    <div className="ask-from">
      {id === "office" ? <span>{name}</span> : <a href={chatHash(id)}>{name}</a>}
      <time className="muted small" title={fullTime(time)}>{when(time)}</time>
    </div>
  );
}

function HireCard({ h, floor, refresh }: { h: HireAsk; floor: Floor; refresh: () => Promise<void> }) {
  const [mode, setMode] = useState<"closed" | "approve" | "decline">("closed");
  const [reason, setReason] = useState("");
  const { busy, error, run } = useAction(refresh);
  const path = `/api/asks/hire/${encodeURIComponent(h.id)}`;

  return (
    <li className="ask">
      <From id={h.from} name={h.fromName} time={h.time} />
      <div className="ask-main">
        <p><strong>{h.fromName}</strong> asks for a new colleague: <strong>{h.role}</strong>{h.name ? <> (suggested name: {h.name})</> : null}, reporting to {h.reportsToName}.</p>
        <p className="quote">{h.reason}</p>
      </div>
      {mode === "closed" && (
        <div className="ask-actions">
          <button className="primary" onClick={() => setMode("approve")}>Approve…</button>
          <button onClick={() => setMode("decline")}>Decline…</button>
        </div>
      )}
      {mode === "approve" && (
        <div className="ask-form">
          <p className="muted small">Check the new employee, change what you like, then create it.</p>
          <EmployeeForm
            mode="hire"
            initial={{ ...EMPTY_EMPLOYEE, name: h.name ?? "", role: h.role, reportsTo: h.reportsTo }}
            floor={floor}
            saveLabel="Approve and create"
            onCancel={() => setMode("closed")}
            onSave={async (v) => {
              await api.post(`${path}/approve`, {
                name: v.name.trim(), role: v.role.trim(), model: v.model.trim(), reportsTo: v.reportsTo,
                instructions: v.instructions, project: v.project, runtime: v.runtime, permissions: v.permissions || undefined,
              });
              await refresh();
            }}
          />
        </div>
      )}
      {mode === "decline" && (
        <form
          className="ask-form inline"
          onSubmit={(e) => { e.preventDefault(); void run(() => api.post(`${path}/decline`, { reason: reason.trim() })); }}
        >
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={`Why not? ${h.fromName} is told.`} aria-label="Reason for declining" autoFocus />
          <button type="submit" disabled={busy}>Decline</button>
          <button type="button" onClick={() => setMode("closed")} disabled={busy}>Cancel</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </li>
  );
}

function QuestionCard({ q, refresh }: { q: QuestionAsk; refresh: () => Promise<void> }) {
  const [text, setText] = useState("");
  const { busy, error, run } = useAction(refresh);
  const answer = (a: string) => run(() => api.post(`/api/asks/ask/${encodeURIComponent(q.id)}/answer`, { answer: a }));
  return (
    <li className="ask">
      <From id={q.from} name={q.fromName} time={q.time} />
      <div className="ask-main"><p className="question">{q.question}</p></div>
      {q.choices.length > 0 && (
        <div className="ask-actions">
          {q.choices.map((c) => <button key={c} disabled={busy} onClick={() => void answer(c)}>{c}</button>)}
        </div>
      )}
      <form className="ask-form inline" onSubmit={(e) => { e.preventDefault(); void answer(text.trim()); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={q.choices.length ? "Or answer in your own words" : "Your answer"} aria-label="Your answer" />
        <button className="primary" type="submit" disabled={busy || !text.trim()}>Answer</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </li>
  );
}

function PermissionCard({ p, refresh }: { p: PermissionAsk; refresh: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const { busy, error, run } = useAction(refresh);
  const path = `/api/asks/permission/${encodeURIComponent(p.id)}`;
  return (
    <li className="ask">
      <From id={p.from} name={p.fromName} time={p.time} />
      <div className="ask-main">
        <p><strong>{p.fromName}</strong> wants to use <strong>{p.tool}</strong> with:</p>
        <pre className="mono-box">{p.input}</pre>
      </div>
      <div className="ask-actions">
        <button className="primary" disabled={busy} onClick={() => void run(() => api.post(`${path}/allow`, { always: false }))}>Allow once</button>
        <button disabled={busy} onClick={() => void run(() => api.post(`${path}/allow`, { always: true }))} title="Adds this rule to the employee, so it does not ask again">
          Allow always <code>{p.rule}</code>
        </button>
      </div>
      <form className="ask-form inline" onSubmit={(e) => { e.preventDefault(); void run(() => api.post(`${path}/deny`, { reason: reason.trim() })); }}>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" aria-label="Reason for denying" />
        <button className="danger" type="submit" disabled={busy}>Deny</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </li>
  );
}

function MailCard({ m, refresh }: { m: OwnerMail; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const { busy, error, run } = useAction(refresh);
  const canReply = m.from !== "office";
  return (
    <li className="ask">
      <From id={m.from} name={m.fromName} time={m.time} />
      <div className="ask-main">
        <p>
          <span className={`type ${m.type}`}>{m.type}</span> <strong>{m.subject}</strong>
          {m.work && <a className="work" href={`#/feed?work=${encodeURIComponent(m.work)}`}>{m.work}</a>}
        </p>
        {m.body && <div className="msg-body">{m.body}</div>}
      </div>
      {sent && <p className="ok small" role="status">Reply sent.</p>}
      {canReply && !open && <div className="ask-actions"><button onClick={() => { setOpen(true); setSent(false); }}>Reply</button></div>}
      {open && (
        <form
          className="ask-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await run(() => api.post(`/api/mail/${encodeURIComponent(m.id)}/reply`, { text: text.trim() }));
            if (ok) { setText(""); setOpen(false); setSent(true); }
          }}
        >
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={`Reply to ${m.fromName}`} aria-label={`Reply to ${m.fromName}`} autoFocus />
          <div className="form-actions">
            <button className="primary" type="submit" disabled={busy || !text.trim()}>{busy ? "Sending…" : "Send reply"}</button>
            <button type="button" onClick={() => setOpen(false)} disabled={busy}>Cancel</button>
          </div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </li>
  );
}

export function AsksPage({ floor, asks, refresh }: { floor: Floor; asks: Asks; refresh: () => Promise<void> }) {
  const [mailShown, setMailShown] = useState(30);
  const nothing = asks.hires.length + asks.asks.length + asks.permissions.length === 0;
  // Opening this page is reading the mail: the badge stops counting it.
  const unread = asks.unreadMail;
  useEffect(() => {
    if (unread > 0) api.post("/api/mail/seen").then(refresh, () => { /* the badge stays; nothing is lost */ });
  }, [unread, refresh]);
  return (
    <div className="page">
      <h1>Asks</h1>
      {nothing && <p className="muted">Nothing is waiting for an answer.</p>}

      {asks.permissions.length > 0 && (
        <section>
          <h2>Permission questions <span className="count">{asks.permissions.length}</span></h2>
          <p className="muted small">An employee is held on each of these. One left unanswered is denied after the time limit in Settings.</p>
          <ul className="asks">{asks.permissions.map((p) => <PermissionCard key={p.id} p={p} refresh={refresh} />)}</ul>
        </section>
      )}
      {asks.asks.length > 0 && (
        <section>
          <h2>Questions <span className="count">{asks.asks.length}</span></h2>
          <ul className="asks">{asks.asks.map((q) => <QuestionCard key={q.id} q={q} refresh={refresh} />)}</ul>
        </section>
      )}
      {asks.hires.length > 0 && (
        <section>
          <h2>Hire requests <span className="count">{asks.hires.length}</span></h2>
          <ul className="asks">{asks.hires.map((h) => <HireCard key={h.id} h={h} floor={floor} refresh={refresh} />)}</ul>
        </section>
      )}

      <section>
        <h2>Mail to you</h2>
        {asks.mail.length === 0 ? <p className="muted">No mail.</p> : (
          <>
            <ul className="asks">{asks.mail.slice(0, mailShown).map((m) => <MailCard key={m.id} m={m} refresh={refresh} />)}</ul>
            {asks.mail.length > mailShown && (
              <button onClick={() => setMailShown((n) => n + 30)}>Show older mail ({asks.mail.length - mailShown} more)</button>
            )}
          </>
        )}
      </section>
    </div>
  );
}
