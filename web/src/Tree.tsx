// The team column: every employee as a tree by who they report to, with the owner at the root.
// Each row shows live state, how full the context is, mail waiting, and a mark when something went wrong.
import { fullTime, tokens, when, type EmployeeView, type Floor } from "./api.ts";
import { chatHash } from "./App.tsx";

/** The colour class of a live state. */
export function stateClass(live: string): string {
  if (live === "running") return "running";
  if (live === "waiting on the owner") return "waiting";
  if (live === "paused") return "paused";
  if (live === "stopped") return "stopped";
  return "idle";
}

export function StateDot({ live }: { live: string }) {
  return <span className={`dot ${stateClass(live)}`} aria-hidden="true" />;
}

function Row({ e, depth, selected }: { e: EmployeeView; depth: number; selected: boolean }) {
  const fill = e.contextTokens && e.contextWindow ? Math.min(1, e.contextTokens / e.contextWindow) : 0;
  const percent = Math.round(fill * 100);
  const trouble = e.failures > 0 || e.guardLevel > 0;
  const troubleText = [
    e.failures > 0 ? `${e.failures} failed turn${e.failures === 1 ? "" : "s"} in a row${e.lastError ? `: ${e.lastError}` : ""}` : "",
    e.guardLevel > 0 ? `Guardrail level ${e.guardLevel} (${e.guardLevel === 1 ? "warned" : "restricted"})` : "",
  ].filter(Boolean).join("\n");
  return (
    <a
      className={`row${selected ? " selected" : ""}`}
      href={chatHash(e.id)}
      style={{ paddingLeft: 10 + depth * 14 }}
      aria-current={selected ? "page" : undefined}
    >
      <span className="row-top">
        <StateDot live={e.live} />
        <span className="row-name">{e.name}</span>
        {e.isFloorManager && <span className="tag" title="The floor manager">manager</span>}
        {e.kind === "temp" && <span className="tag" title="A temp: here for one job">temp</span>}
        {e.waiting > 0 && <span className="mail" title={`${e.waiting} item${e.waiting === 1 ? "" : "s"} waiting for this employee`}>{e.waiting} waiting</span>}
        {trouble && <span className="trouble" title={troubleText} aria-label={troubleText}>!</span>}
      </span>
      <span className="row-role">{e.role}</span>
      <span className="row-bottom">
        <span className={`state-text ${stateClass(e.live)}`}>{e.live}</span>
        <span className="ctx" title={`Context: ${tokens(e.contextTokens)} of ${tokens(e.contextWindow)} tokens (${percent}%)`}>
          <span className="ctx-bar"><span className={`ctx-fill${fill > 0.8 ? " high" : ""}`} style={{ width: `${percent}%` }} /></span>
          <span className="ctx-num">{percent}%</span>
        </span>
        {e.lastTurnAt && <span className="last" title={`Last turn: ${fullTime(e.lastTurnAt)}`}>{when(e.lastTurnAt)}</span>}
      </span>
    </a>
  );
}

export function Tree({ floor, selected }: { floor: Floor; selected: string | null }) {
  const ids = new Set(floor.employees.map((e) => e.id));
  const children = new Map<string, EmployeeView[]>();
  for (const e of floor.employees) {
    // Someone whose manager is not on the floor (archived) is shown under the owner.
    const parent = e.reportsTo !== "owner" && ids.has(e.reportsTo) ? e.reportsTo : "owner";
    const list = children.get(parent) ?? [];
    list.push(e);
    children.set(parent, list);
  }
  const rows: React.ReactNode[] = [];
  const seen = new Set<string>();
  const walk = (parent: string, depth: number) => {
    const kids = [...(children.get(parent) ?? [])].sort((a, b) => Number(b.isFloorManager) - Number(a.isFloorManager) || a.name.localeCompare(b.name));
    for (const e of kids) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      rows.push(<Row key={e.id} e={e} depth={depth} selected={e.id === selected} />);
      walk(e.id, depth + 1);
    }
  };
  walk("owner", 1);
  // Anyone not reached (a reporting circle in old data) still gets a row.
  for (const e of floor.employees) {
    if (!seen.has(e.id)) rows.push(<Row key={e.id} e={e} depth={1} selected={e.id === selected} />);
  }

  return (
    <nav className="tree" aria-label="Team">
      <div className="row owner">
        <span className="row-top"><span className="row-name">Owner</span><span className="tag">you</span></span>
      </div>
      {rows}
      {floor.employees.length === 0 && <p className="muted pad">No employees yet.</p>}
    </nav>
  );
}
