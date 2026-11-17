// The feed: every message between employees, the owner and the office, newest first,
// with filters by employee and by work id. The filters live in the address, so a reload keeps them.
import { useEffect, useState } from "react";
import { api, errorText, fullTime, when, type FeedMessage, type Floor } from "./api.ts";
import { go } from "./App.tsx";

function feedHash(employee: string, work: string): string {
  const q = new URLSearchParams();
  if (employee) q.set("employee", employee);
  if (work) q.set("work", work);
  const text = q.toString();
  return `#/feed${text ? `?${text}` : ""}`;
}

export function Feed({ floor, tick, query }: { floor: Floor; tick: number; query: URLSearchParams }) {
  const employee = query.get("employee") ?? "";
  const work = query.get("work") ?? "";
  const [messages, setMessages] = useState<FeedMessage[] | null>(null);
  const [error, setError] = useState("");
  const [workBox, setWorkBox] = useState(work);

  useEffect(() => setWorkBox(work), [work]);

  useEffect(() => {
    let live = true;
    const q = new URLSearchParams({ limit: "500" });
    if (employee) q.set("employee", employee);
    if (work) q.set("work", work);
    api.get<{ messages: FeedMessage[] }>(`/api/feed?${q.toString()}`).then(
      (r) => { if (live) { setMessages(r.messages); setError(""); } },
      (e) => { if (live) setError(`Could not load the feed: ${errorText(e)}`); },
    );
    return () => { live = false; };
  }, [employee, work, tick]);

  const people = [
    ...floor.employees.map((e) => ({ id: e.id, name: e.name })),
    ...floor.archived.map((e) => ({ id: e.id, name: `${e.name} (archived)` })),
  ];
  const workIds = [...new Set((messages ?? []).map((m) => m.work).filter(Boolean))];

  return (
    <div className="page wide">
      <h1>Feed</h1>
      <form
        className="filters"
        onSubmit={(e) => { e.preventDefault(); go(feedHash(employee, workBox.trim())); }}
      >
        <label>
          Employee
          <select value={employee} onChange={(e) => go(feedHash(e.target.value, work))}>
            <option value="">Everyone</option>
            <option value="owner">Owner</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>
          Work id
          <input value={workBox} onChange={(e) => setWorkBox(e.target.value)} list="work-ids" placeholder="any" />
          <datalist id="work-ids">{workIds.map((w) => <option key={w} value={w} />)}</datalist>
        </label>
        <button type="submit">Filter</button>
        {(employee || work) && <button type="button" onClick={() => go("#/feed")}>Show all</button>}
      </form>

      {error && <p className="error" role="alert">{error}</p>}
      {messages === null && !error && <p className="muted">Loading…</p>}
      {messages && messages.length === 0 && <p className="muted">No messages{employee || work ? " match these filters" : " yet"}.</p>}
      {messages && messages.length >= 500 && <p className="muted small">Showing the newest 500 messages.</p>}

      <ul className="feed">
        {(messages ?? []).map((m) => (
          <li key={m.id} className="msg">
            <div className="msg-head">
              <span className="msg-who">{m.fromName} <span className="muted">to</span> {m.toName}</span>
              <span className={`type ${m.type}`}>{m.type}</span>
              {m.work && (
                <a className="work" href={feedHash(employee, m.work)} title="Show only this piece of work">{m.work}</a>
              )}
              <span className="muted small" title="How many messages deep this thread is">depth {m.hops}</span>
              <time className="muted small" title={fullTime(m.time)}>{when(m.time)}</time>
            </div>
            {m.subject && <div className="msg-subject">{m.subject}</div>}
            {m.body && <div className="msg-body">{m.body}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}
