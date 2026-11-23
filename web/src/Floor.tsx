// The floor: one common room drawn slanted, so the whole office shows at a glance. Every employee is a small
// robot at a desk; the light on its head and the label under its desk say what it is doing. The floor manager
// sits in a cabin at the back. On the back wall hang the task board and the news screen, and the front desk
// (what waits on the owner) stands beside the cabin. Rows of desks are added as the team grows.
//
// What moves follows what happens: an envelope flies when a message is sent, a new temp rolls in from the
// door, and now and then one idle employee rolls to the coffee machine.
// Clicking a desk opens that employee; the front desk, the task board and the news open their own pages.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errorText, when, type Asks, type EmployeeView, type FeedMessage, type Floor, type TaskRow } from "./api.ts";
import { chatHash } from "./App.tsx";
import { backStrip, planFloor, seatAt, sx, sy, type FloorPlan } from "./floor-plan.ts";
import { usePhone } from "./phone.ts";

export type Mood = "work" | "ask" | "idle" | "away";

/** How an employee is drawn for a live state. */
export function moodOf(live: string): Mood {
  if (live === "running") return "work";
  if (live === "waiting on the owner") return "ask";
  if (live === "paused" || live === "stopped") return "away";
  return "idle";
}

const MOOD_TEXT: Record<Mood, string> = { work: "Working", ask: "Needs you", idle: "Idle", away: "" };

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

const colorOf = (e: EmployeeView) => (e.isFloorManager ? "#161B26" : shirtOf(e.id));

type Mat = "wood" | "dark" | "free" | "glass" | "amber";

/** One box standing on the floor: its top, its right side and its front. `z0` lifts it onto another box. */
function Box({ p, x, y, w, d, h, mat, z0 = 0, dashed = false }: { p: FloorPlan; x: number; y: number; w: number; d: number; h: number; mat: Mat; z0?: number; dashed?: boolean }) {
  const up = z0 + h;
  // Whatever stands on another box is drawn after the box under it.
  const zIndex = Math.round(y + d) + (z0 ? 40 : 0);
  const cls = `${mat}${dashed ? " dashed" : ""}`;
  return (
    <>
      <span className={`face top ${cls}`} style={{ left: sx(p, x, y), top: sy(p, x, y, up), width: w, height: d, transform: `matrix(1,0,${-p.k},${p.b},0,0)`, zIndex }} />
      <span className={`face side ${cls}`} style={{ left: sx(p, x + w, y), top: sy(p, x + w, y, up), width: d, height: h, transform: `matrix(${-p.k},${p.b},0,1,0,0)`, zIndex }} />
      <span className={`face front ${cls}`} style={{ left: sx(p, x, y + d), top: sy(p, x, y + d, up), width: w, height: h, zIndex }} />
    </>
  );
}

/** A robot standing at a point of the floor. */
function Bot({ p, x, y, mood, color, rolling = false, name }: { p: FloorPlan; x: number; y: number; mood: Mood; color: string; rolling?: boolean; name?: string }) {
  return (
    <span className={`bot ${mood}${rolling ? " roll" : ""}`} style={{ left: sx(p, x, y) - 20, top: sy(p, x, y) - 66, zIndex: Math.round(y) }}>
      <span className="bot-in">
        <i className="wh" />
        <i className="arm" style={{ background: color }} />
        <i className="bo" style={{ background: color }} />
        <i className="hd" /><i className="vz" /><i className="e1" /><i className="e2" /><i className="an" /><i className="tp" />
      </span>
      {rolling && name && <span className="bot-tag">{name}</span>}
    </span>
  );
}

interface Spot { x: number; y: number }

/** One employee: the desk, the laptop, the robot behind it, and the label under it. */
function Seat({ p, e, desk, at, rolling, coffee = false, tag }: { p: FloorPlan; e: EmployeeView; desk: Spot; at: Spot; rolling: boolean; coffee?: boolean; tag?: string }) {
  const mood = moodOf(e.live);
  const say = coffee && mood === "idle" ? "Getting coffee" : MOOD_TEXT[mood] || e.live.charAt(0).toUpperCase() + e.live.slice(1);
  const trouble = e.failures > 0 || e.guardLevel > 0;
  const { w, d, h } = p.desk;
  return (
    <a className="seat" href={chatHash(e.id)} aria-label={`${e.name}, ${e.role}, ${e.live}${e.waiting ? `, ${e.waiting} waiting` : ""}`}>
      <Box p={p} x={desk.x} y={desk.y} w={w} d={d} h={h} mat="wood" dashed={e.kind === "temp"} />
      <Box p={p} x={desk.x + (w - 24) / 2} y={desk.y + 8} w={24} d={14} h={12} mat="dark" z0={h} />
      <Bot p={p} x={at.x} y={at.y} mood={mood} color={colorOf(e)} rolling={rolling} name={e.name} />
      <span className={`lbl ${mood}`} style={{ left: sx(p, desk.x + w / 2, desk.y + d), top: sy(p, desk.x + w / 2, desk.y + d) + 3 }} title={`${e.role} · ${e.live}`}>
        <b>{e.name}</b>
        <span className="lbl-say"> · {say}</span>
        {tag && <span className="lbl-tag">{tag}</span>}
        {e.waiting > 0 && <span className="lbl-mail" title={`${e.waiting} item${e.waiting === 1 ? "" : "s"} waiting for ${e.name}`}>{e.waiting}</span>}
        {trouble && <span className="lbl-trouble" title={e.lastError ?? "Something went wrong on the last turns"}>!</span>}
      </span>
    </a>
  );
}

interface Flight { id: string; x1: number; y1: number; x2: number; y2: number; amber: boolean }

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function Scene({ floor, tasks, news, boardOpen, onBoard }: { floor: Floor; tasks: TaskRow[] | null; news: FeedMessage[] | null; boardOpen: boolean; onBoard: () => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const manager = floor.employees.find((e) => e.isFloorManager) ?? null;
  // Permanent employees keep their order, so nobody changes desk when a temp comes or goes.
  const seated = useMemo(() => {
    const rest = floor.employees.filter((e) => !e.isFloorManager);
    return [...rest.filter((e) => e.kind !== "temp"), ...rest.filter((e) => e.kind === "temp")];
  }, [floor.employees]);
  const p = useMemo(() => planFloor(width || 1000, seated.length + 1), [width, seated.length]);
  const strip = backStrip(p);
  const { w: dw, d: dd, h: dh } = p.desk;

  const cabinDesk: Spot = { x: strip.cabin.deskX, y: strip.deskY };
  const counterY = strip.deskY;
  const desks = new Map<string, Spot>();
  seated.forEach((e, i) => desks.set(e.id, seatAt(p, i)));
  if (manager) desks.set(manager.id, cabinDesk);
  const chair = (s: Spot): Spot => ({ x: s.x + dw / 2, y: s.y - 16 });
  const coffee: Spot = { x: strip.table.x - 30, y: strip.table.y + strip.table.d - 40 };
  const door: Spot = { x: 14, y: p.aisleY };

  // ---- one idle employee at a time visits the coffee machine ----
  const [visit, setVisit] = useState<{ id: string; there: boolean } | null>(null);
  const idle = useRef<string[]>([]);
  idle.current = seated.filter((e) => moodOf(e.live) === "idle").map((e) => e.id);
  useEffect(() => {
    if (reducedMotion()) return;
    const timers: number[] = [];
    const every = window.setInterval(() => {
      const ids = idle.current;
      if (!ids.length || document.hidden) return;
      const id = ids[Math.floor(Math.random() * ids.length)]!;
      setVisit({ id, there: true });
      timers.push(window.setTimeout(() => setVisit((v) => (v?.id === id ? { id, there: false } : v)), 6500));
      timers.push(window.setTimeout(() => setVisit((v) => (v?.id === id ? null : v)), 10500));
    }, 26000);
    return () => { window.clearInterval(every); timers.forEach((t) => window.clearTimeout(t)); };
  }, []);

  // ---- a temp that was not here a moment ago rolls in from the door ----
  const known = useRef<Set<string> | null>(null);
  const [arriving, setArriving] = useState<Record<string, "door" | "in">>({});
  useEffect(() => {
    const now = new Set(floor.employees.map((e) => e.id));
    const before = known.current;
    known.current = now;
    if (!before || reducedMotion()) return;
    const fresh = floor.employees.filter((e) => e.kind === "temp" && !before.has(e.id)).map((e) => e.id);
    if (!fresh.length) return;
    setArriving((a) => ({ ...a, ...Object.fromEntries(fresh.map((id) => [id, "door" as const])) }));
    const t1 = window.setTimeout(() => setArriving((a) => ({ ...a, ...Object.fromEntries(fresh.map((id) => [id, "in" as const])) })), 60);
    const t2 = window.setTimeout(() => setArriving((a) => Object.fromEntries(Object.entries(a).filter(([id]) => !fresh.includes(id)))), 4200);
    return () => { window.clearTimeout(t1); window.clearTimeout(t2); };
  }, [floor.employees]);

  // ---- an envelope flies for every message that was not there a moment ago ----
  const lastSeen = useRef<string | undefined>(undefined);
  const lines = news ?? [];
  const [flights, setFlights] = useState<Flight[]>([]);
  const geo = useRef({ p, desks, strip });
  geo.current = { p, desks, strip };
  useEffect(() => {
    if (news === null) return; // not loaded yet
    const before = lastSeen.current;
    lastSeen.current = news[0]?.id ?? "";
    // The first answer only says where the feed stands; nothing flies for what was already there.
    if (before === undefined || reducedMotion()) return;
    const at = news.findIndex((m) => m.id === before);
    const fresh = (at < 0 ? news : news.slice(0, at)).slice(0, 3);
    const g = geo.current;
    const head = (id: string): { x: number; y: number } | null => {
      if (id === "owner" || id === "office") {
        // To and from the owner goes over the front desk; on a phone, over the top of the picture.
        const f = g.strip.front;
        return f ? { x: sx(g.p, f.counterX + f.counterW / 2, g.strip.deskY + 15), y: sy(g.p, 0, g.strip.deskY + 15, 48) } : { x: g.p.width / 2, y: 6 };
      }
      const d = g.desks.get(id);
      return d ? { x: sx(g.p, d.x + g.p.desk.w / 2, d.y - 16), y: sy(g.p, 0, d.y - 16, 50) } : null;
    };
    const made = fresh.flatMap((m) => {
      const a = head(m.from);
      const b = head(m.to);
      return a && b ? [{ id: m.id, x1: a.x, y1: a.y, x2: b.x, y2: b.y, amber: m.to === "owner" }] : [];
    });
    if (made.length) setFlights((f) => [...f, ...made].slice(-6));
  }, [news]);

  const waiting = floor.waitingOnOwner;
  const count = (s: TaskRow["status"]) => (tasks ?? []).filter((t) => t.status === s).length;
  const doing = count("doing") + count("blocked");
  const notes = (n: number, cls: string) => Array.from({ length: Math.min(n, 4) }, (_, i) => <i key={i} className={`note ${cls}`} />);
  const roomy = p.fw >= 900;
  const flat = `matrix(1,0,${-p.k},${p.b},0,0)`;

  return (
    <div className="floor-wrap" ref={wrap}>
      {width > 0 && (
        <div className={`scene${p.narrow ? " narrow" : ""}`} style={{ height: p.height }}>
          <div className="wall left" style={{ left: p.ox, top: p.oy - p.wallH, width: p.depth, height: p.wallH, transform: `matrix(${-p.k},${p.b},0,1,0,0)` }}>
            <span className="door" style={{ left: p.aisleY - 40 }} />
          </div>
          <div className="wall back" style={{ left: p.ox, top: p.oy - p.wallH, width: p.fw, height: p.wallH }}>
            {(roomy || p.narrow) && <span className="win" />}
            {roomy && <span className="win" />}
            <span className="sign">THE OFFICE</span>
            {!p.narrow && (
              <button type="button" className="wall-board" onClick={onBoard} aria-expanded={boardOpen} title="Open the task board">
                <span><b>To do · {count("todo")}</b>{notes(count("todo"), "")}</span>
                <span><b>Doing · {doing}</b>{notes(count("doing"), "doing")}{notes(count("blocked"), "blocked")}</span>
                <span><b className="done">Done · {count("done")}</b>{notes(count("done"), "done")}</span>
              </button>
            )}
            {!p.narrow && (
              <a className="wall-news" href="#/feed" title="Open the feed">
                <span className="news-head"><i />NEWS</span>
                {lines.length === 0 && <span className="news-line">No messages yet.</span>}
                {lines.slice(0, 2).map((m, i) => (
                  <span key={m.id} className={`news-line${i ? " old" : ""}`}>{m.fromName} → {m.toName}: {m.subject || m.body.split("\n")[0]}{i ? ` · ${when(m.time)}` : ""}</span>
                ))}
              </a>
            )}
            {p.narrow && <span className="win" />}
          </div>

          <div className="flat" style={{ left: p.ox, top: p.oy, width: p.fw, height: p.depth, transform: flat }}>
            <span className="rug cabin" style={{ left: strip.cabin.x, top: 15, width: strip.cabin.w, height: strip.rugH }}>
              <span className="flab" style={{ left: 10, top: 9 }}>{p.narrow ? "Cabin" : manager ? `${manager.name}'s cabin` : "Manager's cabin"}</span>
            </span>
            {strip.front && <span className={`rug front${waiting ? " has" : ""}`} style={{ left: strip.front.x, top: 15, width: strip.front.w, height: strip.rugH }} />}
            {strip.coffee
              ? <span className="rug coffee" style={{ left: strip.coffee.x, top: 15, width: strip.coffee.w, height: strip.rugH }}><span className="flab" style={{ left: 10, top: 9 }}>Coffee</span></span>
              : <span className="flab" style={{ left: strip.table.x - (p.narrow ? 70 : 96), top: 14 }}>Coffee</span>}
            <span className="aisle" style={{ left: 10, top: p.aisleY, width: p.fw - 20 }} />
          </div>

          {manager
            ? <Seat p={p} e={manager} desk={cabinDesk} at={chair(cabinDesk)} rolling={false} tag="Manager" />
            : <span className="lbl" style={{ left: sx(p, strip.cabin.x + strip.cabin.w / 2, 80), top: sy(p, 0, 80) }}>No floor manager</span>}
          <Box p={p} x={strip.cabin.x + strip.cabin.w + 2} y={15} w={5} d={strip.rugH} h={56} mat="glass" />

          {strip.front && (
            <a className={`seat${waiting ? " ringing" : ""}`} href="#/asks" aria-label={`Front desk, ${waiting} waiting on you`}>
              <Box p={p} x={strip.front.counterX} y={counterY} w={strip.front.counterW} d={30} h={34} mat="wood" />
              <Box p={p} x={strip.front.counterX + strip.front.counterW / 2 - 8} y={counterY + 8} w={16} d={14} h={8} mat="amber" z0={34} />
              <span className="counter-name" style={{ left: sx(p, strip.front.counterX, counterY + 30), top: sy(p, 0, counterY + 30, 34), width: strip.front.counterW }}>FRONT DESK</span>
              <span className={`lbl${waiting ? " ask" : ""}`} style={{ left: sx(p, strip.front.counterX + strip.front.counterW / 2, counterY + 30), top: sy(p, 0, counterY + 30) + 4 }}>
                <b>{waiting ? `${waiting} waiting on you` : "Nothing waiting"}</b>
              </span>
            </a>
          )}

          {strip.coffee?.stand && (
            <>
              <Box p={p} x={strip.coffee.stand.x} y={strip.coffee.stand.y} w={36} d={30} h={30} mat="wood" />
              <Box p={p} x={strip.coffee.stand.x - 26} y={strip.coffee.stand.y + 8} w={14} d={14} h={16} mat="dark" />
              <Box p={p} x={strip.coffee.stand.x + 48} y={strip.coffee.stand.y + 8} w={14} d={14} h={16} mat="dark" />
            </>
          )}
          <Box p={p} x={strip.table.x} y={strip.table.y} w={strip.table.w} d={strip.table.d} h={34} mat="wood" />
          <Box p={p} x={strip.table.x + 4} y={strip.table.y + strip.table.d - 36} w={strip.table.w - 8} d={28} h={26} mat="dark" z0={34} />
          {[0, 1].map((i) => (
            <span key={i} className="steam" style={{ left: sx(p, strip.table.x + strip.table.w / 2, strip.table.y + strip.table.d - 22) - 5 + i * 8, top: sy(p, 0, strip.table.y + strip.table.d - 22, 60) - 18 + i * 2, animationDelay: `${i * 0.9}s` }} />
          ))}
          <span className="plant" style={{ left: sx(p, strip.table.x + 6, strip.table.y + strip.table.d + 22), top: sy(p, 0, strip.table.y + strip.table.d + 22) - 18, zIndex: Math.round(strip.table.y + strip.table.d + 22) }} />
          <span className="lbl door-name" style={{ left: sx(p, 0, p.aisleY) + 4, top: sy(p, 0, p.aisleY, p.wallH) + 2 }}><b>Door</b></span>

          {seated.map((e) => {
            const desk = desks.get(e.id)!;
            const coming = arriving[e.id];
            const out = visit?.id === e.id;
            const at = coming === "door" ? door : out && visit!.there ? coffee : chair(desk);
            return <Seat key={e.id} p={p} e={e} desk={desk} at={at} rolling={Boolean(coming) || out} coffee={out} tag={e.kind === "temp" ? "Temp" : undefined} />;
          })}
          {(() => {
            const s = seatAt(p, seated.length);
            return (
              <a className="seat" href="#/employees/new" aria-label="A free desk: hire an employee">
                <Box p={p} x={s.x} y={s.y} w={dw} d={dd} h={dh} mat="free" dashed />
                <span className="lbl free" style={{ left: sx(p, s.x + dw / 2, s.y + dd), top: sy(p, 0, s.y + dd) + 3 }}><b>Free desk</b><span className="lbl-say"> · Hire</span></span>
              </a>
            );
          })()}

          {flights.map((f) => (
            <span
              key={f.id}
              className={`env${f.amber ? " amber" : ""}`}
              style={{ "--x1": `${f.x1}px`, "--y1": `${f.y1}px`, "--x2": `${f.x2}px`, "--y2": `${f.y2}px` } as React.CSSProperties}
              onAnimationEnd={() => setFlights((all) => all.filter((x) => x.id !== f.id))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** The first permission that waits, with its two answers, so the owner need not leave the floor for it. */
function FrontCard({ asks, refresh }: { asks: Asks; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const first = asks.permissions[0];
  if (!first) return null;
  const answer = async (path: string, body: unknown) => {
    setBusy(true);
    setError("");
    try { await api.post(path, body); await refresh(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <section className="floor-panel has">
      <h2 className="panel-label">Front desk · waiting on you</h2>
      <div className="front-card">
        <span className="front-who">{first.fromName} asks permission · {first.tool}</span>
        <code className="front-what">{first.input}</code>
        <span className="front-actions">
          <button className="primary" disabled={busy} onClick={() => void answer(`/api/asks/permission/${encodeURIComponent(first.id)}/allow`, { always: false })}>Allow once</button>
          <button disabled={busy} onClick={() => void answer(`/api/asks/permission/${encodeURIComponent(first.id)}/deny`, { reason: "" })}>Deny</button>
        </span>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="small"><a href="#/asks">Open the front desk</a></p>
    </section>
  );
}

function TaskPanel({ tasks, onClose }: { tasks: TaskRow[] | null; onClose: () => void }) {
  const open = (tasks ?? []).filter((t) => t.status !== "done");
  const order = { blocked: 0, doing: 1, todo: 2, done: 3 } as const;
  const shown = [...open].sort((a, b) => order[a.status] - order[b.status] || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 12);
  return (
    <section className="floor-panel">
      <h2 className="panel-label">Task board{tasks ? ` · ${open.length} open` : ""}<button type="button" className="link" onClick={onClose}>Close</button></h2>
      {tasks === null
        ? <p className="muted">Loading…</p>
        : open.length === 0
          ? <p className="muted">No open tasks. Employees add them as they plan work.</p>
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

/** The floor on a phone: no picture, one line per employee. */
function PhoneFloor({ floor, tasks, boardOpen, onBoard, onPause }: { floor: Floor; tasks: TaskRow[] | null; boardOpen: boolean; onBoard: () => void; onPause: () => void }) {
  const rest = floor.employees.filter((e) => !e.isFloorManager);
  const list = [...floor.employees.filter((e) => e.isFloorManager), ...rest.filter((e) => e.kind !== "temp"), ...rest.filter((e) => e.kind === "temp")];
  const waiting = floor.waitingOnOwner;
  const open = (tasks ?? []).filter((t) => t.status !== "done").length;
  return (
    <>
      {waiting > 0 && <a className="mrow warn" href="#/asks"><b>Front desk</b><span className="mrow-say">{waiting} waiting on you</span></a>}
      <div className="mlist">
        {list.map((e) => {
          const mood = moodOf(e.live);
          const trouble = e.failures > 0 || e.guardLevel > 0;
          return (
            <a key={e.id} className="mrow" href={chatHash(e.id)}>
              <span className="avatar" style={{ background: colorOf(e) }} aria-hidden="true">{e.name.charAt(0).toUpperCase()}</span>
              <span className="mrow-id">
                <b>{e.name}{e.isFloorManager ? " · Manager" : e.kind === "temp" ? " · Temp" : ""}</b>
                <span className="mrow-role">{e.role}</span>
              </span>
              {e.waiting > 0 && <span className="lbl-mail" title={`${e.waiting} waiting for ${e.name}`}>{e.waiting}</span>}
              {trouble && <span className="lbl-trouble" title={e.lastError ?? "Something went wrong on the last turns"}>!</span>}
              <span className={`mrow-say ${mood}`}>{MOOD_TEXT[mood] || e.live}</span>
            </a>
          );
        })}
      </div>
      <div className="mfoot">
        <a className="button" href="#/employees/new">Hire</a>
        <button type="button" onClick={onBoard} aria-expanded={boardOpen}>Tasks{tasks ? ` · ${open}` : ""}</button>
        <button type="button" onClick={onPause}>{floor.pause ? "Resume" : "Pause"}</button>
      </div>
    </>
  );
}

export function FloorPage({ floor, asks, tick, refresh }: { floor: Floor; asks: Asks; tick: number; refresh: () => Promise<void> }) {
  const [error, setError] = useState("");
  const [tasks, setTasks] = useState<TaskRow[] | null>(null);
  const [news, setNews] = useState<FeedMessage[] | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const phone = usePhone();
  useEffect(() => {
    let live = true;
    api.get<{ tasks: TaskRow[] }>("/api/tasks").then((t) => { if (live) setTasks(t.tasks); }, () => { if (live) setTasks((old) => old ?? []); });
    api.get<{ messages: FeedMessage[] }>("/api/feed?limit=6").then((r) => { if (live) setNews(r.messages); }, () => { /* the news is not worth an error */ });
    return () => { live = false; };
  }, [tick]);

  const all = floor.employees;
  const moods = all.map((e) => moodOf(e.live));
  const n = (m: Mood) => moods.filter((x) => x === m).length;
  const open = (tasks ?? []).filter((t) => t.status !== "done").length;
  const waiting = floor.waitingOnOwner;

  const pause = () => {
    setError("");
    api.post(floor.pause ? "/api/floor/resume" : "/api/floor/pause", {}).then(refresh, (e) => setError(errorText(e)));
  };

  if (phone) {
    return (
      <div className="floor-page phone">
        <div className="floor-top">
          <h1>The floor</h1>
          <span className="floor-chips">
            <span className="fchip ok">{n("work")} working</span>
            {n("ask") > 0 && <span className="fchip warn">{n("ask")} need{n("ask") === 1 ? "s" : ""} you</span>}
          </span>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {all.length === 0 && <p>Nobody works here yet. <a href="#/employees/new">Create the first employee</a>.</p>}
        <FrontCard asks={asks} refresh={refresh} />
        <PhoneFloor floor={floor} tasks={tasks} boardOpen={boardOpen} onBoard={() => setBoardOpen((o) => !o)} onPause={pause} />
        {boardOpen && <TaskPanel tasks={tasks} onClose={() => setBoardOpen(false)} />}
      </div>
    );
  }

  return (
    <div className="floor-page">
      <div className="floor-top">
        <h1>The floor</h1>
        <span className="floor-chips">
          <span className="fchip ok">{n("work")} working</span>
          {n("ask") > 0 && <span className="fchip warn">{n("ask")} need{n("ask") === 1 ? "s" : ""} you</span>}
          <span className="fchip">{n("idle")} idle</span>
          {n("away") > 0 && <span className="fchip">{n("away")} paused</span>}
        </span>
        <span className="floor-actions">
          <button onClick={pause}>{floor.pause ? "Resume the floor" : "Pause the floor"}</button>
          <a className="button primary" href="#/employees/new">Hire</a>
        </span>
      </div>
      {error && <p className="error" role="alert">{error}</p>}

      <div className="floor-widgets">
        <a className={`fwidget${waiting ? " warn" : ""}`} href="#/asks"><b>Front desk</b><span>{waiting ? `${waiting} waiting on you` : "Nothing waiting"}</span></a>
        <button type="button" className="fwidget" onClick={() => setBoardOpen((o) => !o)} aria-expanded={boardOpen}><b>Task board</b><span>{tasks ? `${open} open` : "Loading…"}</span></button>
        <a className="fwidget news" href="#/feed"><b>News</b><span>{news?.[0] ? `${news[0].fromName} → ${news[0].toName}: ${news[0].subject || news[0].body.split("\n")[0]}` : "No messages yet"}</span></a>
      </div>

      {all.length === 0 && <p>Nobody works here yet. <a href="#/employees/new">Create the first employee</a>.</p>}
      <Scene floor={floor} tasks={tasks} news={news} boardOpen={boardOpen} onBoard={() => setBoardOpen((o) => !o)} />
      {boardOpen && <TaskPanel tasks={tasks} onClose={() => setBoardOpen(false)} />}
      <FrontCard asks={asks} refresh={refresh} />
    </div>
  );
}
