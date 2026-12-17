// The frame of the app: login check, the top bar, the team column, banners, and which page shows in the main area.
// It owns the two things every page needs fresh (the floor and what waits on the owner) and refetches them
// when the server says something changed.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText, setLoggedOutHandler, when, type Asks, type Floor } from "./api.ts";
import { onLive, startLive, stopLive } from "./live.ts";
import { Tree } from "./Tree.tsx";
import { Chat } from "./Chat.tsx";
import { Feed } from "./Feed.tsx";
import { FloorPage } from "./Floor.tsx";
import { usePhone } from "./phone.ts";
import { AsksPage } from "./Asks.tsx";
import { EmployeesPage } from "./Employees.tsx";
import { SettingsPage } from "./Settings.tsx";

// ---- the address after the # says which page shows, so a reload shows the same thing ----

export interface Route {
  page: "floor" | "chat" | "feed" | "asks" | "employees" | "settings";
  /** The parts after the page name, e.g. an employee id and a session id. */
  parts: string[];
  query: URLSearchParams;
}

function readRoute(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pathPart = "", queryPart = ""] = raw.split("?");
  const parts = pathPart.split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const first = parts[0];
  const page = first === "chat" || first === "feed" || first === "asks" || first === "employees" || first === "settings" ? first : "floor";
  if (page === "floor") return { page, parts: [], query: new URLSearchParams(queryPart) };
  return { page, parts: parts.slice(1), query: new URLSearchParams(queryPart) };
}

export function go(hash: string): void {
  location.hash = hash;
}

export function chatHash(employee: string, session?: string | null): string {
  return `#/chat/${encodeURIComponent(employee)}${session ? `/${encodeURIComponent(session)}` : ""}`;
}

// ---- login ----

function Login({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ownerSet, setOwnerSet] = useState(true);

  useEffect(() => {
    api.get<{ ownerSet: boolean }>("/api/me").then((m) => setOwnerSet(m.ownerSet)).catch(() => {});
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post("/api/login", { username, password });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="login-box" onSubmit={submit}>
        <h1>The Office</h1>
        {!ownerSet && <p className="note warn">No owner login is set up yet. Start the server once with OFFICE_USER and OFFICE_PASSWORD set.</p>}
        <label>
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus required />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" type="submit" disabled={busy}>{busy ? "Logging in…" : "Log in"}</button>
      </form>
    </div>
  );
}

// ---- the app ----

export function App() {
  const [auth, setAuth] = useState<"checking" | "out" | "in">("checking");
  const [floor, setFloor] = useState<Floor | null>(null);
  const [asks, setAsks] = useState<Asks | null>(null);
  const [loadError, setLoadError] = useState("");
  const [connected, setConnected] = useState(false);
  /** Goes up by one each time the server says something changed; pages refetch their own data when it does. */
  const [tick, setTick] = useState(0);
  const [route, setRoute] = useState<Route>(readRoute);
  const [drawer, setDrawer] = useState(false);
  const [actionError, setActionError] = useState("");
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const onHash = () => { setRoute(readRoute()); setDrawer(false); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    setLoggedOutHandler(() => setAuth("out"));
    api.get<{ loggedIn: boolean }>("/api/me")
      .then((m) => setAuth(m.loggedIn ? "in" : "out"))
      .catch(() => setAuth("out"));
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [f, a] = await Promise.all([api.get<Floor>("/api/floor"), api.get<Asks>("/api/asks")]);
      setFloor(f);
      setAsks(a);
      setLoadError("");
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, []);

  useEffect(() => {
    if (auth !== "in") return;
    const refetch = () => { void refresh(); setTick((t) => t + 1); };
    const off = onLive((m) => {
      if (m.type === "open") { setConnected(true); refetch(); }
      else if (m.type === "closed") setConnected(false);
      else if (m.type === "changed" && timer.current === undefined) {
        // Many changes close together make one refetch, about 300 ms after the first.
        timer.current = window.setTimeout(() => { timer.current = undefined; refetch(); }, 300);
      }
    });
    void refresh();
    startLive();
    return () => {
      off();
      stopLive();
      window.clearTimeout(timer.current);
      timer.current = undefined;
      setConnected(false);
    };
  }, [auth, refresh]);

  const logout = async () => {
    setActionError("");
    try {
      await api.post("/api/logout");
      setFloor(null);
      setAsks(null);
      setAuth("out");
    } catch (e) {
      setActionError(`Could not log out: ${errorText(e)}`);
    }
  };

  const phone = usePhone();
  if (auth === "checking") return <div className="center muted">Loading…</div>;
  if (auth === "out") return <Login onDone={() => setAuth("in")} />;

  const employees = floor?.employees ?? [];
  const chosen = route.page === "chat"
    ? (route.parts[0] ?? employees.find((e) => e.isFloorManager)?.id ?? employees[0]?.id ?? null)
    : null;
  const chosenEmployee = chosen ? [...employees, ...(floor?.archived ?? [])].find((e) => e.id === chosen) ?? null : null;
  const waiting = floor?.waitingOnOwner ?? 0;
  const working = employees.filter((e) => e.live === "running").length;
  const onDesk = route.page === "chat";
  // On a phone an employee's page takes the whole screen; its own header leads back to the floor.

  const link = (page: Route["page"], label: string, badge?: number) => (
    <a href={page === "floor" ? "#/" : `#/${page}`} className={route.page === page || (page === "floor" && onDesk) ? "on" : ""} aria-current={route.page === page ? "page" : undefined}>
      {label}
      {badge ? <span className="badge" aria-label={`${badge} waiting`}>{badge}</span> : null}
    </a>
  );

  let main: React.ReactNode;
  if (!floor || !asks) {
    main = <div className="page"><p className="muted">{loadError ? "" : "Loading…"}</p></div>;
  } else if (route.page === "floor") {
    main = <FloorPage floor={floor} asks={asks} tick={tick} refresh={refresh} />;
  } else if (route.page === "feed") {
    main = <Feed floor={floor} tick={tick} query={route.query} />;
  } else if (route.page === "asks") {
    main = <AsksPage floor={floor} asks={asks} refresh={refresh} />;
  } else if (route.page === "employees") {
    main = <EmployeesPage floor={floor} editing={route.parts[0] ?? null} refresh={refresh} />;
  } else if (route.page === "settings") {
    main = <SettingsPage floor={floor} tick={tick} refresh={refresh} />;
  } else if (chosenEmployee) {
    const session = route.parts[1] ?? null;
    main = (
      <Chat
        key={`${chosenEmployee.id}|${session ?? ""}`}
        employee={chosenEmployee}
        session={session && session !== chosenEmployee.sessionId ? session : null}
        floor={floor}
        refresh={refresh}
      />
    );
  } else if (chosen) {
    main = (
      <div className="page">
        <p>There is no employee “{chosen}” on the floor. It may be archived.</p>
        <p><a href="#/employees">See all employees</a></p>
      </div>
    );
  } else {
    main = (
      <div className="page">
        <h1>Nobody works here yet</h1>
        <p>Create the first employee to start.</p>
        <p><a className="button primary" href="#/employees/new">Create an employee</a></p>
      </div>
    );
  }

  return (
    <div className={`app${phone && onDesk ? " desk-phone" : ""}`}>
      <header className="topbar">
        {onDesk && <button className="menu-btn" onClick={() => setDrawer((d) => !d)} aria-expanded={drawer} aria-controls="team">Desks</button>}
        <a className="brand" href="#/">
          <svg aria-hidden="true" width="24" height="24" viewBox="0 0 26 26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"><path d="M3 23V8l10-5 10 5v15" /><path d="M9 23v-7h8v7" /><path d="M3 23h20" /></svg>
          The Office
        </a>
        <nav>
          {link("floor", "Floor")}
          {link("feed", "Feed")}
          {link("asks", "Front desk", waiting)}
          {link("employees", "Team")}
          {link("settings", "Settings")}
        </nav>
        {floor && <span className="pulse-count"><span className="dot running" aria-hidden="true" />{working} working</span>}
        {waiting > 0 && <a className="pulse-count waiting" href="#/asks"><span className="dot waiting" aria-hidden="true" />{waiting} waiting on you</a>}
        <span className={`conn ${connected ? "ok" : "off"}`} title={connected ? "Live updates are on" : "Trying to reconnect to the server"}>
          {connected ? "Live" : "Reconnecting…"}
        </span>
        <button onClick={logout}>Log out</button>
      </header>

      {loadError && <div className="banner bad" role="alert">Could not load the floor: {loadError}</div>}
      {actionError && <div className="banner bad" role="alert">{actionError}</div>}
      {floor && floor.budget.limit > 0 && floor.budget.used >= floor.budget.limit && (
        <div className="banner warn" role="status">
          The office reached its token budget for 24 hours ({floor.budget.used.toLocaleString()} of {floor.budget.limit.toLocaleString()}). No turn starts unless you write to an employee yourself. <a href="#/settings">Change the budget in Settings</a>.
        </div>
      )}
      {floor?.pause && (
        <div className="banner warn" role="status">
          {floor.pause.by === "owner"
            ? <>You paused the floor{floor.pause.reason && floor.pause.reason !== "paused by the owner" ? `: ${floor.pause.reason}` : "."} No turns start until you resume it.</>
            : <>The floor is paused until {when(floor.pause.until)}{floor.pause.reason ? `: ${floor.pause.reason}` : "."} No turns start until then.</>}
          {" "}
          <button
            onClick={() => {
              api.post("/api/floor/resume").then(refresh, (e) => setActionError(`Could not resume the floor: ${errorText(e)}`));
            }}
          >Resume now</button>
        </div>
      )}
      {floor?.limits?.map((l) => (
        <div key={l.engine} className="banner warn" role="status">
          {l.who} wait until {when(l.until)}: {l.reason}. Their mail is kept; everyone else works on.
          {" "}
          <button
            onClick={() => {
              api.post("/api/floor/lift", { engine: l.engine }).then(refresh, (e) => setActionError(`Could not end the hold: ${errorText(e)}`));
            }}
          >Try now</button>
        </div>
      ))}
      {floor && !floor.tokenSet && employees.length > 0 && employees.every((e) => e.turns === 0) && (
        <div className="banner" role="status">
          First time here? Open <a href={chatHash(employees.find((e) => e.isFloorManager)?.id ?? employees[0]!.id)}>Michael</a>, switch to Terminal and run <code>/login</code> once. Every terminal employee then works on your Claude plan.
        </div>
      )}
      {floor && !floor.tokenSet && employees.some((e) => e.runtime !== "terminal" && (e.engine ?? "claude") === "claude" && e.status === "active") && (
        <div className="banner warn" role="status">
          No Claude token is set, so employees that run as SDK cannot work. Switch them to Terminal on the Team page, or <a href="#/settings">save a token in Settings</a>.
        </div>
      )}

      <div className="body">
        {onDesk && (
          <aside id="team" className={`team${drawer ? " open" : ""}`}>
            <a className="button back" href="#/">
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3L5 8l5 5" /></svg>
              Back to the floor
            </a>
            {floor ? <Tree floor={floor} selected={chosen} /> : <p className="muted pad">Loading…</p>}
            {waiting > 0 && (
              <a className="rail-front" href="#/asks">
                <strong>Front desk</strong>
                <span>{waiting} waiting on you</span>
              </a>
            )}
          </aside>
        )}
        {onDesk && drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
        <main>{main}</main>
      </div>
    </div>
  );
}
