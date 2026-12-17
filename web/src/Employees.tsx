// The employees page: the list, the form to create or edit one, and the folded list of archived employees.
// The form is also used by the Asks page to approve a hire request.
import { useEffect, useState } from "react";
import { ModelPicker } from "./ModelPicker.tsx";
import { api, errorText, when, type CodexModel, type CodexStatus, type EmployeeView, type Floor, type OpenCodeStatus } from "./api.ts";
import { chatHash, go } from "./App.tsx";
import { StateDot } from "./Tree.tsx";

export interface EmployeeValues {
  name: string;
  role: string;
  instructions: string;
  model: string;
  reportsTo: string;
  project: string;
  isFloorManager: boolean;
  /** Set at hire, never changed after. */
  engine: "claude" | "codex" | "opencode";
  runtime: "sdk" | "terminal";
  /** "" is the office setting. */
  permissions: "" | "ask" | "auto" | "all";
  /** "" is the office's number for every employee. */
  tokensPerDay: string;
  status: string;
}

function PermissionsPicker({ value, onChange, engine = "claude" }: { value: EmployeeValues["permissions"]; onChange: (v: EmployeeValues["permissions"]) => void; engine?: EmployeeValues["engine"] }) {
  return (
    <label>
      Permissions
      <select value={value} onChange={(e) => onChange(e.target.value as EmployeeValues["permissions"])}>
        <option value="">Same as the office setting</option>
        <option value="ask">Ask: risky tool calls become a question to you</option>
        <option value="auto">{engine === "codex" ? "Auto: commands run in Codex's sandbox; a step outside it is a question to you"
          : engine === "opencode" ? "Auto: everything runs, except leaving the working copy, which is a question to you"
          : "Auto: Claude Code's own checker decides"}</option>
        <option value="all">All: no checks</option>
      </select>
    </label>
  );
}

const ENGINE_NAME: Record<EmployeeValues["engine"], string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };
const engineOf = (v: string | undefined): EmployeeValues["engine"] => (v === "codex" || v === "opencode" ? v : "claude");

export const EMPTY_EMPLOYEE: EmployeeValues = {
  name: "", role: "", instructions: "", model: "", reportsTo: "owner", project: "", isFloorManager: false, engine: "claude", runtime: "terminal", permissions: "", tokensPerDay: "", status: "active",
};

export function EmployeeForm({ mode, initial, selfId, floor, saveLabel, onSave, onCancel }: {
  /** "create" a new one, "edit" an existing one, or "hire" (approve a hire request). */
  mode: "create" | "edit" | "hire";
  initial: EmployeeValues;
  /** The employee being edited, so it is not offered as its own manager. */
  selfId?: string;
  floor: Floor;
  saveLabel: string;
  /** Does the save. Whatever it throws is shown on the form. */
  onSave: (v: EmployeeValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [v, setV] = useState<EmployeeValues>(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof EmployeeValues>(k: K, value: EmployeeValues[K]) => setV((old) => ({ ...old, [k]: value }));
  const managers = floor.employees.filter((e) => e.id !== selfId && e.kind !== "temp");
  const codex = v.engine === "codex";
  // Codex's models and whether the office's Codex is ready, asked only when the form is about Codex.
  const [codexModels, setCodexModels] = useState<CodexModel[] | null>(null);
  const [codexState, setCodexState] = useState<CodexStatus | null>(null);
  useEffect(() => {
    if (!codex || codexModels) return;
    api.get<{ models: CodexModel[] }>("/api/codex/models").then((r) => setCodexModels(r.models)).catch(() => setCodexModels([]));
    api.get<CodexStatus>("/api/codex").then(setCodexState).catch(() => {});
  }, [codex, codexModels]);
  const codexDefault = codexModels?.find((m) => m.isDefault);
  const codexNotReady = codexState && (!codexState.installed ? "Codex is not installed on the server's machine."
    : !codexState.loggedIn ? "The office is not logged in to Codex yet." : codexState.sandbox);
  // OpenCode's state and models (its connected providers'), asked only when the form is about OpenCode.
  const opencode = v.engine === "opencode";
  const claude = v.engine === "claude";
  const [ocState, setOcState] = useState<OpenCodeStatus | null>(null);
  useEffect(() => {
    if (!opencode || ocState) return;
    api.get<OpenCodeStatus>("/api/opencode").then(setOcState).catch(() => {});
  }, [opencode, ocState]);
  const ocNotReady = ocState && (!ocState.installed ? "OpenCode is not installed on the server's machine."
    : ocState.problem ? ocState.problem : !ocState.defaultModel ? "The office is not logged in to OpenCode yet." : null);
  // With no login OpenCode still offers its own free models: usable, but said.
  const ocFreeOnly = !!ocState && !ocNotReady && !ocState.loggedIn;
  const ocMany = (ocState?.providers.length ?? 0) > 1;
  const ocChoices = (ocState?.providers ?? []).flatMap((p) => p.models.map((m) => ({ value: m.model, label: ocMany ? `${p.name}${p.free ? " (free)" : ""}: ${m.name}` : m.name })));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === "edit" && v.status === "archived" && initial.status !== "archived"
      && !window.confirm(`Archive ${v.name}? It leaves the floor and takes no more turns. You can bring it back from the archived list.`)) return;
    setBusy(true);
    setError("");
    try {
      await onSave(v);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (v.isFloorManager) {
    // The floor manager comes with the office and is fixed. Only its model is the owner's to change.
    return (
      <form className="form" onSubmit={submit}>
        <p className="muted">{v.name} is the floor manager. It comes with the office: its name, role and instructions are fixed, and it cannot be deleted. You can change its model, how it runs and its permissions.</p>
        <div className="form-grid">
          <label>
            Model
            <ModelPicker value={v.model} onChange={(m) => set("model", m)} autoFocus />
          </label>
          <label>
          Runs as
          <select value={v.runtime} onChange={(e) => set("runtime", e.target.value === "terminal" ? "terminal" : "sdk")}>
            <option value="terminal">Terminal (a live Claude Code terminal you can watch and type into)</option>
            <option value="sdk">SDK (in the background; needs the Claude token)</option>
          </select>
          {v.runtime === "sdk" && !floor.tokenSet && <span className="error">SDK needs the Claude token, and none is set. <a href="#/settings">Save one in Settings</a>, or choose Terminal.</span>}
        </label>
          <PermissionsPicker value={v.permissions} onChange={(p) => set("permissions", p)} />
          <label>
            Token budget per 24 hours
            <input type="number" min="0" value={v.tokensPerDay} placeholder="the office setting" onChange={(e) => set("tokensPerDay", e.target.value)} />
            <span className="help">Empty: the office's number for every employee. 0: no limit.</span>
          </label>
        </div>
        <label>
          Role
          <input value={v.role} readOnly disabled />
        </label>
        <label>
          Instructions
          <textarea className="big" rows={12} value={v.instructions} readOnly disabled />
        </label>
        <p className="muted small">A change reaches {v.name} on its next turn.</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button className="primary" type="submit" disabled={busy}>{busy ? "Saving…" : saveLabel}</button>
          <button type="button" onClick={onCancel}>Cancel</button>
        </div>
      </form>
    );
  }

  return (
    <form className="form" onSubmit={submit}>
      <div className="form-grid">
        <label>
          Name
          <input value={v.name} onChange={(e) => set("name", e.target.value)} required autoFocus />
        </label>
        <label>
          Role
          <input value={v.role} onChange={(e) => set("role", e.target.value)} required placeholder="What this employee does, in a few words" />
        </label>
        <label>
          Engine
          {mode === "create" ? (
            <select value={v.engine} onChange={(e) => { const engine = engineOf(e.target.value); setV((old) => ({ ...old, engine, model: "", runtime: engine === "claude" ? "terminal" : "sdk" })); }}>
              <option value="claude">Claude</option>
              <option value="codex">Codex (OpenAI)</option>
              <option value="opencode">OpenCode</option>
            </select>
          ) : <input value={ENGINE_NAME[v.engine]} readOnly disabled />}
          <span className="help">{mode === "create" ? "Chosen now for good: a conversation cannot move to another engine." : "Set at hire; it cannot be changed."}{codex ? " Codex runs on the office's ChatGPT login." : opencode ? " OpenCode runs on the office's OpenCode login." : ""}</span>
          {codex && codexNotReady && <span className="error">{codexNotReady} See <a href="#/settings">Settings</a>, Codex.</span>}
          {opencode && ocNotReady && <span className="error">{ocNotReady} See <a href="#/settings">Settings</a>, OpenCode.</span>}
          {opencode && ocFreeOnly && <span className="help">The office has no OpenCode login: only OpenCode's free models are offered. See <a href="#/settings">Settings</a>, OpenCode.</span>}
        </label>
        <label>
          Model
          {codex ? (
            <ModelPicker
              key={codexModels ? "codex" : "codex-loading"}
              value={v.model}
              onChange={(m) => set("model", m)}
              allowDefault
              defaultLabel={codexDefault ? `Codex's default (${codexDefault.name})` : "Codex's default"}
              choices={(codexModels ?? []).map((m) => ({ value: m.model, label: m.name }))}
            />
          ) : opencode ? (
            <ModelPicker
              key={ocState ? "opencode" : "opencode-loading"}
              value={v.model}
              onChange={(m) => set("model", m)}
              allowDefault
              defaultLabel={ocState?.defaultModel ? `OpenCode's default (${ocState.defaultModel})` : "OpenCode's default"}
              choices={ocChoices}
            />
          ) : <ModelPicker key="claude" value={v.model} onChange={(m) => set("model", m)} allowDefault={mode !== "edit"} />}
        </label>
        <label>
          Runs as
          {!claude ? (
            <select value={v.runtime} onChange={(e) => set("runtime", e.target.value === "terminal" ? "terminal" : "sdk")}>
              <option value="sdk">In the background</option>
              <option value="terminal">Terminal ({ENGINE_NAME[v.engine]}'s terminal app, which you can watch and type into)</option>
            </select>
          ) : (
            <select value={v.runtime} onChange={(e) => set("runtime", e.target.value === "terminal" ? "terminal" : "sdk")}>
              <option value="terminal">Terminal (a live Claude Code terminal you can watch and type into)</option>
              <option value="sdk">SDK (in the background; needs the Claude token)</option>
            </select>
          )}
          {claude && v.runtime === "sdk" && !floor.tokenSet && <span className="error">SDK needs the Claude token, and none is set. <a href="#/settings">Save one in Settings</a>, or choose Terminal.</span>}
        </label>
          <PermissionsPicker value={v.permissions} onChange={(p) => set("permissions", p)} engine={v.engine} />
          <label>
            Token budget per 24 hours
            <input type="number" min="0" value={v.tokensPerDay} placeholder="the office setting" onChange={(e) => set("tokensPerDay", e.target.value)} />
            <span className="help">Empty: the office's number for every employee. 0: no limit.</span>
          </label>
        <label>
          Reports to
          <select value={v.reportsTo} onChange={(e) => set("reportsTo", e.target.value)}>
            <option value="owner">Owner (you)</option>
            {managers.map((m) => <option key={m.id} value={m.id}>{m.name}{m.isFloorManager ? " (floor manager)" : ""}</option>)}
            {v.reportsTo !== "owner" && !managers.some((m) => m.id === v.reportsTo) && <option value={v.reportsTo}>{v.reportsTo} (not on the floor)</option>}
          </select>
        </label>
        <label>
          Project
          <select value={v.project} onChange={(e) => set("project", e.target.value)}>
            <option value="">None</option>
            {floor.projects.map((p) => <option key={p.name} value={p.name}>{p.name}{p.git ? "" : " (plain folder)"}</option>)}
            {v.project && !floor.projects.some((p) => p.name === v.project) && <option value={v.project}>{v.project}</option>}
          </select>
        </label>
        {mode === "edit" && (
          <label>
            Status
            <select value={v.status} onChange={(e) => set("status", e.target.value)}>
              <option value="active">Active</option>
              <option value="paused">Paused</option>
              <option value="stopped">Stopped</option>
              <option value="archived">Archived</option>
            </select>
          </label>
        )}
      </div>
      <label>
        Instructions
        <textarea className="big" rows={12} value={v.instructions} onChange={(e) => set("instructions", e.target.value)} placeholder="Anything this employee should always know or do." />
      </label>
      {mode === "edit" && <p className="muted small">Changes reach the employee on its next turn.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy}>{busy ? "Saving…" : saveLabel}</button>
        <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function valuesOf(e: EmployeeView): EmployeeValues {
  return {
    name: e.name, role: e.role, instructions: e.instructions, model: e.model, reportsTo: e.reportsTo,
    project: e.project ?? "", isFloorManager: e.isFloorManager, engine: engineOf(e.engine), runtime: e.runtime ?? "sdk", permissions: e.permissions ?? "", tokensPerDay: e.tokensPerDay == null ? "" : String(e.tokensPerDay), status: e.status,
  };
}

export function EmployeesPage({ floor, editing, refresh }: {
  floor: Floor;
  /** From the address: "new", an employee id, or null for the list. */
  editing: string | null;
  refresh: () => Promise<void>;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const nameOf = (id: string) => (id === "owner" ? "Owner" : floor.employees.find((e) => e.id === id)?.name ?? id);

  if (editing === "new") {
    return (
      <div className="page">
        <h1>New employee</h1>
        <EmployeeForm
          mode="create"
          initial={EMPTY_EMPLOYEE}
          floor={floor}
          saveLabel="Create"
          onCancel={() => go("#/employees")}
          onSave={async (v) => {
            const made = await api.post<EmployeeView>("/api/employees", {
              name: v.name, role: v.role, instructions: v.instructions, model: v.model.trim(), reportsTo: v.reportsTo,
              project: v.project || null, runtime: v.runtime, ...(v.engine !== "claude" ? { engine: v.engine } : {}), permissions: v.permissions || undefined, ...(v.tokensPerDay.trim() ? { tokensPerDay: Number(v.tokensPerDay) } : {}),
            });
            await refresh();
            go(chatHash(made.id));
          }}
        />
      </div>
    );
  }

  if (editing) {
    const e = floor.employees.find((x) => x.id === editing);
    if (!e) {
      return (
        <div className="page">
          <p>There is no employee “{editing}” on the floor. It may be archived.</p>
          <p><a href="#/employees">Back to the list</a></p>
        </div>
      );
    }
    const before = valuesOf(e);
    return (
      <div className="page">
        <h1>Edit {e.name}</h1>
        <EmployeeForm
          key={e.id}
          mode="edit"
          initial={before}
          selfId={e.id}
          floor={floor}
          saveLabel="Save"
          onCancel={() => go("#/employees")}
          onSave={async (v) => {
            // Send only what changed, so nothing else is touched.
            const change: Record<string, unknown> = {};
            if (v.name.trim() !== before.name) change.name = v.name.trim();
            if (v.role.trim() !== before.role) change.role = v.role.trim();
            if (v.instructions !== before.instructions) change.instructions = v.instructions;
            // A Codex or OpenCode employee may go back to its engine's default (no model).
            if ((v.model.trim() || v.engine !== "claude") && v.model.trim() !== before.model) change.model = v.model.trim();
            if (v.reportsTo !== before.reportsTo) change.reportsTo = v.reportsTo;
            if (v.project !== before.project) change.project = v.project || null;
            if (v.status !== before.status) change.status = v.status;
            if (v.runtime !== before.runtime) change.runtime = v.runtime;
            if (v.permissions !== before.permissions) change.permissions = v.permissions || "office";
            if (v.tokensPerDay.trim() !== before.tokensPerDay) change.tokensPerDay = v.tokensPerDay.trim() === "" ? null : Number(v.tokensPerDay);
            if (Object.keys(change).length) await api.patch(`/api/employees/${encodeURIComponent(e.id)}`, change);
            await refresh();
            go("#/employees");
          }}
        />
      </div>
    );
  }

  const remove = async (id: string, name: string) => {
    if (!window.confirm(`Delete ${name} for good? Its memory, notes and whole conversation are removed and cannot be brought back. Commits in its working copy are kept on its git branch. To keep everything, archive it instead.`)) return;
    setBusy(id);
    setError("");
    try {
      const r = await api.del<{ deleted: string; branch: string | null }>(`/api/employees/${encodeURIComponent(id)}`);
      await refresh();
      if (r.branch) window.alert(`${name} is deleted. Its work is kept on the git branch ${r.branch}.`);
    } catch (e) {
      setError(`Could not delete ${name}: ${errorText(e)}`);
    } finally {
      setBusy("");
    }
  };

  const bringBack = async (id: string, name: string) => {
    setBusy(id);
    setError("");
    try {
      await api.patch(`/api/employees/${encodeURIComponent(id)}`, { status: "active" });
      await refresh();
    } catch (e) {
      setError(`Could not bring ${name} back: ${errorText(e)}`);
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="page wide">
      <div className="page-head">
        <h1>Employees</h1>
        <a className="button primary" href="#/employees/new">New employee</a>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {floor.employees.length === 0 ? <p className="muted">No employees yet.</p> : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Name</th><th>Role</th><th>State</th><th>Reports to</th><th>Model</th><th>Project</th><th>Turns</th><th>Last turn</th><th /></tr>
            </thead>
            <tbody>
              {floor.employees.map((e) => (
                <tr key={e.id}>
                  <td>
                    <a href={chatHash(e.id)}>{e.name}</a>
                    {e.isFloorManager && <span className="tag">manager</span>}
                    {e.kind === "temp" && <span className="tag">temp</span>}
                    {e.engine && e.engine !== "claude" && <span className="tag">{e.engine}</span>}{e.runtime === "terminal" && <span className="tag">terminal</span>}
                    {e.permissions && <span className="tag">{e.permissions}</span>}
                  </td>
                  <td>{e.role}</td>
                  <td className="nowrap"><StateDot live={e.live} /> {e.live}</td>
                  <td>{nameOf(e.reportsTo)}</td>
                  <td>{e.model || (e.engine === "codex" ? "Codex's default" : e.engine === "opencode" ? "OpenCode's default" : "")}</td>
                  <td>{e.project ?? <span className="muted">none</span>}</td>
                  <td className="num">{e.turns}</td>
                  <td className="nowrap">{e.lastTurnAt ? when(e.lastTurnAt) : <span className="muted">never</span>}</td>
                  <td className="nowrap">
                    <a href={`#/employees/${encodeURIComponent(e.id)}`}>Edit</a>{" "}
                    {!e.isFloorManager && <button className="danger small" disabled={busy === e.id} onClick={() => void remove(e.id, e.name)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <details className="fold">
        <summary>Archived ({floor.archived.length})</summary>
        {floor.archived.length === 0 ? <p className="muted">Nobody is archived.</p> : (
          <ul className="plain-list">
            {floor.archived.map((a) => (
              <li key={a.id}>
                <span>
                  <a href={chatHash(a.id)}>{a.name}</a>{a.kind === "temp" && <span className="tag">temp</span>}{" "}
                  <span className="muted small">{a.role} · {a.turns} turn{a.turns === 1 ? "" : "s"}{a.lastTurnAt ? ` · last ${when(a.lastTurnAt)}` : ""}</span>
                </span>
                <span className="nowrap">
                  <button disabled={busy === a.id} onClick={() => void bringBack(a.id, a.name)}>Bring back</button>{" "}
                  <button className="danger small" disabled={busy === a.id} onClick={() => void remove(a.id, a.name)}>Delete</button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}
