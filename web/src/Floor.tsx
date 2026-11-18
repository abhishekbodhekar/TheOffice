// The floor: the office drawn as rooms, so the whole organisation shows at a glance. The manager's office is on
// top with the front desk (what waits on the owner) and the task board beside it; below, one room per team with
// the lead at the head desk and their reports in the row beneath. Dashed lines show who reports to whom.
// Clicking a desk opens that employee.
import { useEffect, useState } from "react";
import { api, errorText, type Asks, type EmployeeView, type Floor, type TaskRow } from "./api.ts";
import { chatHash } from "./App.tsx";

export type Mood = "work" | "ask" | "idle" | "away";

/** How a person is drawn for a live state. */
export function moodOf(live: string): Mood {
  if (live === "running") return "work";
  if (live === "waiting on the owner") return "ask";
  if (live === "paused" || live === "stopped") return "away";
  return "idle";
}

const MOOD_TEXT: Record<Mood, string> = { work: "Working", ask: "Needs you", idle: "Idle", away: "" };

const SKIN = ["#E8B98F", "#C98F62", "#D9A77B", "#E3B38A", "#B97F55", "#D09A6E"];
const HAIR = ["#3B2A1E", "#1D1D22", "#2B1C12", "#4A2A16", "#111318", "#5A3418", "#6B6F78"];
const SHIRT = ["#2456D6", "#0E7A6C", "#8A3FB8", "#B4530A", "#56607A", "#B0305C", "#3F6B1F", "#1F6F9E"];

/** A number from an id, so the same employee always looks the same. */
function seed(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function shirtOf(id: string): string {
  return SHIRT[(seed(id) >>> 6) % SHIRT.length]!;
}

/** One person sitting at a desk with a laptop. What moves depends on the mood. */
export function Person({ id, mood, manager = false, size = 96 }: { id: string; mood: Mood; manager?: boolean; size?: number }) {
  const n = seed(id);
  const skin = SKIN[n % SKIN.length]!;
  const hair = HAIR[(n >>> 3) % HAIR.length]!;
  const shirt = manager ? "#161B26" : shirtOf(id);
  const light = mood === "work" ? "#6EE7B7" : mood === "ask" ? "#F0B36B" : "#56607A";
  return (
    <svg className={`person ${mood}`} aria-hidden="true" width={size} height={size} viewBox="0 0 92 96" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
      <rect x="27" y="28" width="38" height="46" rx="10" fill="#C5CCD8" />
      {mood === "ask" && (
        <g className="person-arm">
          <path d="M64 60L75 32" stroke={shirt} strokeWidth="9" />
          <circle cx="76" cy="27" r="5.5" fill={skin} />
        </g>
      )}
      <g className="person-body">
        <path d="M23 80q0-30 23-30q23 0 23 30z" fill={shirt} />
        <circle cx="46" cy="34" r="14" fill={skin} />
        <path d="M32 33q1-18 14-18q13 0 14 18q-5-9-14-9q-9 0-14 9z" fill={hair} stroke="none" />
        <circle cx="41" cy="36" r="1.4" fill="#161B26" stroke="none" />
        <circle cx="51" cy="36" r="1.4" fill="#161B26" stroke="none" />
        <path d={mood === "away" ? "M43 42h6" : "M42.5 41.5q3.5 2.5 7 0"} strokeWidth="1.6" stroke="#161B26" />
      </g>
      <rect x="3" y="70" width="86" height="23" rx="5" fill="#EBDCC4" />
      <rect x="31" y="54" width="30" height="19" rx="3" fill="#161B26" stroke="#161B26" />
      <circle className="person-light" cx="46" cy="63.5" r="3" stroke="none" fill={light} />
      {mood === "idle" && (
        <>
          <rect x="70" y="60" width="9" height="10" rx="2" fill="#FFFFFF" />
          <path className="person-steam" d="M72.5 56v-4M76.5 56v-4" stroke="#A9B2C2" />
        </>
      )}
    </svg>
  );
}

function Desk({ e, tag }: { e: EmployeeView; tag?: string }) {
  const mood = moodOf(e.live);
  const say = MOOD_TEXT[mood] || e.live.charAt(0).toUpperCase() + e.live.slice(1);
  const trouble = e.failures > 0 || e.guardLevel > 0;
  return (
    <a className={`desk ${mood}`} href={chatHash(e.id)} aria-label={`${e.name}, ${e.role}, ${e.live}${e.waiting ? `, ${e.waiting} waiting` : ""}`}>
      <span className="bubble">
        {say}
        {mood === "work" && <span className="dots" aria-hidden="true"><i /><i /><i /></span>}
      </span>
      <span className="desk-art">
        <Person id={e.id} mood={mood} manager={e.isFloorManager} />
        {e.waiting > 0 && <span className="desk-mail" title={`${e.waiting} item${e.waiting === 1 ? "" : "s"} waiting for ${e.name}`}>{e.waiting}</span>}
        {trouble && <span className="desk-trouble" title={e.lastError ?? "Something went wrong on the last turns"}>!</span>}
      </span>
      <span className="plate">
        {e.name}
        {tag && <span className="plate-tag">{tag}</span>}
      </span>
      <span className="desk-role">{e.role}</span>
    </a>
  );
}

function Room({ label, head, people, kids }: { label: string; head?: EmployeeView; people: EmployeeView[]; kids: Map<string, EmployeeView[]> }) {
  const busy = [head, ...people].some((e) => e && e.live === "running");
  return (
    <section className={`room team-room${busy ? " live" : ""}`}>
      <h2 className="room-label">{label}</h2>
      {head && <div className="room-head"><Desk e={head} tag="Lead" /></div>}
      {people.length > 0
        ? (
          <div className={`reports${head ? " under" : ""}${people.length === 1 ? " one" : ""}`}>
            {people.map((e) => <Desk key={e.id} e={e} tag={kids.has(e.id) ? "Lead" : e.kind === "temp" ? "Temp" : undefined} />)}
          </div>
        )
        : <p className="muted small room-empty">Nobody reports to {head?.name ?? "this desk"} yet.</p>}
    </section>
  );
}

function FrontDesk({ asks, floor, refresh }: { asks: Asks; floor: Floor; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const first = asks.permissions[0];
  const answer = async (path: string, body: unknown) => {
    setBusy(true);
    setError("");
    try { await api.post(path, body); await refresh(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const others = [
    asks.asks.length ? `${asks.asks.length} question${asks.asks.length === 1 ? "" : "s"}` : "",
    asks.hires.length ? `${asks.hires.length} hire request${asks.hires.length === 1 ? "" : "s"}` : "",
    asks.unreadMail ? `${asks.unreadMail} new mail` : "",
    asks.permissions.length > 1 ? `${asks.permissions.length - 1} more permission${asks.permissions.length === 2 ? "" : "s"}` : "",
  ].filter(Boolean);
  const waiting = floor.waitingOnOwner;
  return (
    <section className={`room front-desk${waiting ? " has" : ""}`}>
      <h2 className="room-label">Front desk · waiting on you</h2>
      {first && (
        <div className="front-card">
          <span className="front-who">{first.fromName} asks permission · {first.tool}</span>
          <code className="front-what">{first.input}</code>
          <span className="front-actions">
            <button className="primary" disabled={busy} onClick={() => void answer(`/api/asks/permission/${encodeURIComponent(first.id)}/allow`, { always: false })}>Allow once</button>
            <button disabled={busy} onClick={() => void answer(`/api/asks/permission/${encodeURIComponent(first.id)}/deny`, { reason: "" })}>Deny</button>
          </span>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {others.length > 0 && <p className="front-more"><a href="#/asks">{others.join(" · ")}</a></p>}
      {!waiting && <p className="muted room-empty">Nothing is waiting on you.</p>}
      {waiting > 0 && <p className="small"><a href="#/asks">Open the front desk</a></p>}
    </section>
  );
}

function TaskBoard({ tick }: { tick: number }) {
  const [tasks, setTasks] = useState<TaskRow[] | null>(null);
  useEffect(() => {
    let live = true;
    api.get<{ tasks: TaskRow[] }>("/api/tasks").then((t) => { if (live) setTasks(t.tasks); }, () => { if (live) setTasks((old) => old ?? []); });
    return () => { live = false; };
  }, [tick]);
  const open = (tasks ?? []).filter((t) => t.status !== "done");
  const order = { blocked: 0, doing: 1, todo: 2, done: 3 } as const;
  const shown = [...open].sort((a, b) => order[a.status] - order[b.status] || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5);
  return (
    <section className="room task-board">
      <h2 className="room-label">Task board{tasks ? ` · ${open.length} open` : ""}</h2>
      {tasks === null
        ? <p className="muted room-empty">Loading…</p>
        : open.length === 0
          ? <p className="muted room-empty">No open tasks. Employees add them as they plan work.</p>
          : (
            <ul className="task-list">
              {shown.map((t) => (
                <li key={t.id} title={t.note || t.title}>
                  <span className={`task-mark ${t.status}`} aria-label={t.status} />
                  <span className="task-title">{t.title}</span>
                  <span className="task-owner">{t.ownerName ?? "nobody yet"}</span>
                </li>
              ))}
            </ul>
          )}
      {open.length > shown.length && <p className="small muted">and {open.length - shown.length} more</p>}
      {tasks !== null && (
        <p className="task-key small muted">
          <span className="task-mark doing" /> in progress <span className="task-mark blocked" /> held up <span className="task-mark todo" /> not started
        </p>
      )}
    </section>
  );
}

export function FloorPage({ floor, asks, tick, refresh }: { floor: Floor; asks: Asks; tick: number; refresh: () => Promise<void> }) {
  const [error, setError] = useState("");
  const all = floor.employees;
  const ids = new Set(all.map((e) => e.id));
  const manager = all.find((e) => e.isFloorManager) ?? null;
  // Who reports to whom. Someone whose manager is not on the floor counts as reporting to the owner.
  const kids = new Map<string, EmployeeView[]>();
  for (const e of all) {
    if (e === manager) continue;
    const parent = e.reportsTo !== "owner" && ids.has(e.reportsTo) && e.reportsTo !== e.id ? e.reportsTo : "owner";
    kids.set(parent, [...(kids.get(parent) ?? []), e]);
  }
  const byName = (a: EmployeeView, b: EmployeeView) => a.name.localeCompare(b.name);
  const leads = all.filter((e) => e !== manager && kids.has(e.id)).sort(byName);
  // People with no team of their own who answer straight to the manager or to the owner share one room each.
  const loose = (parent: string) => (kids.get(parent) ?? []).filter((e) => !kids.has(e.id)).sort(byName);
  const underManager = manager ? loose(manager.id) : [];
  const underOwner = loose("owner");
  const rooms = leads.length + (underManager.length ? 1 : 0) + (underOwner.length ? 1 : 0);
  const working = all.filter((e) => e.live === "running").length;

  const pause = () => {
    setError("");
    api.post(floor.pause ? "/api/floor/resume" : "/api/floor/pause", {}).then(refresh, (e) => setError(errorText(e)));
  };

  return (
    <div className="floor-page">
      <div className="floor-top">
        <h1>The floor</h1>
        <span className="muted">
          {all.length} {all.length === 1 ? "person" : "people"} · {working} working · the dashed lines show who reports to whom
        </span>
        <span className="floor-actions">
          <button onClick={pause}>{floor.pause ? "Resume the floor" : "Pause the floor"}</button>
          <a className="button primary" href="#/employees/new">Hire</a>
        </span>
      </div>
      {error && <p className="error" role="alert">{error}</p>}

      <div className={`floor${working ? " live" : ""}`}>
        <div className="floor-row top">
          <FrontDesk asks={asks} floor={floor} refresh={refresh} />
          <section className="room manager-room">
            <h2 className="room-label">Manager's office</h2>
            {manager ? <Desk e={manager} tag="Manager" /> : <p className="muted room-empty">No floor manager.</p>}
          </section>
          <TaskBoard tick={tick} />
        </div>
        {rooms > 0 && <div className="corridor" aria-hidden="true" style={{ "--rooms": Math.min(rooms, 3) } as React.CSSProperties} />}
        <div className="floor-row rooms">
          {leads.map((l) => <Room key={l.id} label={`${l.name}'s team`} head={l} people={[...(kids.get(l.id) ?? [])].sort(byName)} kids={kids} />)}
          {underManager.length > 0 && <Room label={`Reports to ${manager!.name}`} people={underManager} kids={kids} />}
          {underOwner.length > 0 && <Room label="Reports to you" people={underOwner} kids={kids} />}
        </div>
        {all.length === 0 && (
          <p className="room-empty">Nobody works here yet. <a href="#/employees/new">Create the first employee</a>.</p>
        )}
      </div>
    </div>
  );
}
