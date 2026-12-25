// The settings page: limits, the everyday command list, schedules, projects, the password, the Claude token state, Codex, OpenCode,
// usage per employee, and the shared task list (read-only).
import { useCallback, useEffect, useState } from "react";
import { ModelPicker } from "./ModelPicker.tsx";
import {
  api, cost, errorText, fullTime, tokens, when,
  type BackupMade, type BackupsView, type CodexLoginView, type CodexStatus, type EnginesView, type Floor, type OpenCodeChoice, type OpenCodeStatus, type OfficeSettings, type SettingsView, type TaskRow, type UsageView,
} from "./api.ts";

// ---- limits ----

/** The settings that are plain numbers. */
type NumberKey = { [K in keyof OfficeSettings]-?: OfficeSettings[K] extends number ? K : never }[keyof OfficeSettings];
interface Field { key: NumberKey; label: string; help?: string; unit?: "minutes" | "megabytes"; zero?: boolean }

const GROUPS: { title: string; fields: Field[] }[] = [
  { title: "Running", fields: [
    { key: "runSlots", label: "Run slots", help: "Most turns that may run at the same time." },
    { key: "maxUploadBytes", label: "Largest attached file (MB)", unit: "megabytes" },
  ] },
  { title: "Guardrails", fields: [
    { key: "loopLimit", label: "Same tool call in a row", help: "This many identical calls in a row trips the guardrail." },
    { key: "errorLimit", label: "Failed tool calls in a row" },
    { key: "outputTokensPerMinute", label: "Output tokens in one minute" },
    { key: "stallMs", label: "Silent turn is cut after (minutes)", unit: "minutes", help: "A running turn with nothing happening for this long is stopped." },
  ] },
  { title: "Temps", fields: [
    { key: "tempsPerEmployee", label: "Temps per employee", help: "Most temps one employee may have at once." },
    { key: "tempsFloor", label: "Temps on the whole floor" },
    { key: "tempIdleMs", label: "Remove a quiet temp after (minutes)", unit: "minutes", help: "A temp that does nothing for this long without reporting done is removed. Its work is kept on its branch and its starter is told." },
    { key: "tempMaxTokens", label: "Most tokens for one temp", zero: true, help: "0 means no limit." },
  ] },
  { title: "Token budgets (per 24 hours)", fields: [
    { key: "budgetOfficeTokens", label: "The whole office", zero: true, help: "Input, output and cache-write tokens; cache reads are not counted. 0 means no limit. Over the budget, no turn starts unless you write to an employee yourself." },
    { key: "budgetEmployeeTokens", label: "Each employee", zero: true, help: "0 means no limit. One employee can have its own number on the Team page." },
  ] },
  { title: "Notes and tasks", fields: [
    { key: "handoffKeep", label: "Sections kept in handoff.md", help: "Older sections move, word for word, to handoff-archive.md in the employee's folder." },
    { key: "memoryCapKb", label: "Largest memory.md, Rules not counted (KB)", help: "Past this, the oldest notes move, word for word, to memory-archive.md. The Rules section never moves." },
    { key: "rulesCapKb", label: "Largest Rules part (KB)", help: "Rules are read at the start of every session and are never moved. Past this, the employee is told once a day to tidy them." },
    { key: "taskDoneKeepDays", label: "Done tasks stay on the list (days)" },
  ] },
  { title: "Backups on a schedule", fields: [
    { key: "backupEveryHours", label: "Make a backup every (hours)", zero: true, help: "0 means only when you ask. A backup waits for a quiet floor; if the floor is never quiet it is made after twice this time, and running turns are then cut and resumed." },
    { key: "backupsKeep", label: "Backups kept", help: "The newest backups on the server are kept, up to this number, and older ones are deleted after each new backup. That counts every backup: scheduled, made with Back up now, or with the office backup command. Download one first if you want to keep it for good. At least 1." },
    { key: "backupMaxFileMb", label: "Leave out files larger than (MB)", zero: true, help: "A file this large in an employee's folder is left out of a backup and named in the list under the backup. Notes, mail, uploads and conversations are never left out. 0 means no limit." },
  ] },
  { title: "Compacting", fields: [
    { key: "compactAt200k", label: "Compact at (tokens, 200k window)", help: "Compact when a turn ends with the context at or over this." },
    { key: "compactAt1m", label: "Compact at (tokens, 1M window)" },
    { key: "compactEveryMs", label: "At most one compact every (minutes)", unit: "minutes" },
  ] },
  { title: "Floor heartbeat", fields: [
    { key: "heartbeatQuietMs", label: "Quiet for (minutes)", unit: "minutes", help: "Michael is woken with a summary when the floor has been quiet this long after work was done, or sits quiet with tasks still open." },
  ] },
  { title: "Permission questions", fields: [
    { key: "permissionTimeoutMs", label: "Time limit (minutes)", unit: "minutes", help: "A permission question left unanswered this long is denied." },
  ] },
];

const FACTOR = { minutes: 60_000, megabytes: 1024 * 1024 } as const;

function toBox(value: number, unit?: Field["unit"]): string {
  return unit ? String(Math.round((value / FACTOR[unit]) * 100) / 100) : String(value);
}

function Limits({ view, onSaved }: { view: SettingsView; onSaved: () => Promise<void> }) {
  const start = () => {
    const boxes: Record<string, string> = {};
    for (const g of GROUPS) for (const f of g.fields) boxes[f.key] = toBox(view.settings[f.key], f.unit);
    return boxes;
  };
  const [boxes, setBoxes] = useState<Record<string, string>>(start);
  const [model, setModel] = useState(view.settings.defaultModel);
  const [level, setLevel] = useState(view.settings.permissions);
  const [beat, setBeat] = useState(view.settings.heartbeat);
  const rulesNow = view.settings.houseRules ?? view.defaultHouseRules;
  const [rules, setRules] = useState(rulesNow);
  const [commands, setCommands] = useState(view.settings.allowedCommands.join("\n"));
  const [skip, setSkip] = useState(view.settings.backupSkip.join("\n"));
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSaved(false);
    const body: Record<string, unknown> = {};
    for (const g of GROUPS) {
      for (const f of g.fields) {
        // Only what was changed is sent, so a value shown rounded (minutes) is not saved back rounded.
        if (boxes[f.key] === toBox(view.settings[f.key], f.unit)) continue;
        const n = Number(boxes[f.key]);
        if (!Number.isFinite(n) || n < 0 || (n === 0 && !f.zero)) { setError(`“${f.label}” must be a number ${f.zero ? "of 0 or more" : "above 0"}.`); return; }
        body[f.key] = f.unit ? Math.round(n * FACTOR[f.unit]) : n;
      }
    }
    if (!model.trim()) { setError("The default model cannot be empty."); return; }
    if (model.trim() !== view.settings.defaultModel) body.defaultModel = model.trim();
    if (level !== view.settings.permissions) {
      if (level === "all" && !window.confirm("Run every employee with no permission checks? They can then run any command the server's user can, without asking you.")) return;
      body.permissions = level;
    }
    if (beat !== view.settings.heartbeat) body.heartbeat = beat;
    if (rules !== rulesNow) body.houseRules = rules;
    const list = commands.split("\n").map((c) => c.trim()).filter(Boolean);
    if (list.join("\n") !== view.settings.allowedCommands.join("\n")) body.allowedCommands = list;
    const skips = skip.split("\n").map((c) => c.trim()).filter(Boolean);
    if (skips.join("\n") !== view.settings.backupSkip.join("\n")) body.backupSkip = skips;
    setBusy(true);
    try {
      await api.put("/api/settings", body);
      await onSaved();
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={save}>
      {GROUPS.map((g) => (
        <fieldset key={g.title}>
          <legend>{g.title}</legend>
          <div className="form-grid">
            {g.fields.map((f) => (
              <label key={f.key}>
                {f.label}
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={boxes[f.key] ?? ""}
                  onChange={(e) => { setBoxes((b) => ({ ...b, [f.key]: e.target.value })); setSaved(false); }}
                />
                {f.help && <span className="help">{f.help}</span>}
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      <fieldset>
        <legend>House rules: how every employee works</legend>
        <label>
          Rules
          <textarea className="big" value={rules} onChange={(e) => { setRules(e.target.value); setSaved(false); }} />
        </label>
        <p className="help">
          Every employee gets these rules for every job, whether code, research or design. A change reaches each employee on its next turn.{" "}
          <button type="button" className="link" onClick={() => { setRules(view.defaultHouseRules); setSaved(false); }}>Put the built-in rules back</button>
        </p>
      </fieldset>
      <fieldset>
        <legend>Left out of backups</legend>
        <label>
          More paths to leave out, one per line
          <textarea value={skip} onChange={(e) => { setSkip(e.target.value); setSaved(false); }} placeholder="employees/*/tools/pg" />
        </label>
        <p className="help">
          Paths in employees' folders, starting with <code>employees/</code>. <code>*</code> is any part of one name, <code>**</code> any number of folders.
          Always left out, without a line here: <code>node_modules</code>, <code>.cache</code>, Playwright browsers, Python caches and environments, and build caches,
          because a tool makes them again. Each backup lists what it left out.
        </p>
      </fieldset>
      <fieldset>
        <legend>Floor heartbeat on or off</legend>
        <label>
          Heartbeat
          <select value={beat ? "on" : "off"} onChange={(e) => { setBeat(e.target.value === "on"); setSaved(false); }}>
            <option value="on">On: wake Michael when the floor goes quiet</option>
            <option value="off">Off</option>
          </select>
        </label>
      </fieldset>
      <fieldset>
        <legend>Permissions</legend>
        <label>
          How tool calls are checked
          <select value={level} onChange={(e) => { setLevel(e.target.value as typeof level); setSaved(false); }}>
            <option value="ask">Ask me: everyday commands run, anything else is a question to me</option>
            <option value="auto">Auto: Claude Code's own classifier decides, and asks me only when unsure</option>
            <option value="all">All: no checks and no questions</option>
          </select>
          <span className="help">Applies to every employee from its next turn. With “All”, an employee can run any command the server's user can.</span>
        </label>
      </fieldset>
      <fieldset>
        <legend>Defaults</legend>
        <div className="form-grid">
          <label>
            Default model
            <ModelPicker value={model} onChange={(m) => { setModel(m); setSaved(false); }} />
            <span className="help">Used for a new employee when no model is given.</span>
          </label>
        </div>
        <label>
          Everyday commands (one per line)
          <textarea className="mono" rows={8} value={commands} onChange={(e) => { setCommands(e.target.value); setSaved(false); }} spellCheck={false} />
          <span className="help">Commands every employee may run without asking. Names only, such as git or npm.</span>
        </label>
      </fieldset>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save settings"}</button>
        {saved && <span className="ok" role="status">Saved.</span>}
      </div>
    </form>
  );
}

// ---- schedules ----

function Schedules({ view, floor, reload }: { view: SettingsView; floor: Floor; reload: () => Promise<void> }) {
  const [employee, setEmployee] = useState("");
  const [every, setEvery] = useState("60");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const nameOf = (id: string) => floor.employees.find((e) => e.id === id)?.name ?? floor.archived.find((e) => e.id === id)?.name ?? id;
  const chosen = employee || floor.employees[0]?.id || "";

  const run = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      after?.();
      await reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {view.schedules.length === 0 ? <p className="muted">No schedules.</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Employee</th><th>Every</th><th>Text</th><th>Last sent</th><th /></tr></thead>
            <tbody>
              {view.schedules.map((s) => (
                <tr key={s.id}>
                  <td>{nameOf(s.employee)}</td>
                  <td className="nowrap">{s.everyMinutes} min</td>
                  <td className="wrap">{s.kind === "standup" && <span className="tag">stand-up</span>}{s.createdBy && <span className="tag">made by {nameOf(s.createdBy)}</span>} {s.text}</td>
                  <td className="nowrap" title={fullTime(view.scheduleState[s.id])}>{view.scheduleState[s.id] ? when(view.scheduleState[s.id]) : <span className="muted">not yet</span>}</td>
                  <td>
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`Delete this schedule for ${nameOf(s.employee)}?`)) void run(() => api.del(`/api/schedules/${encodeURIComponent(s.id)}`));
                      }}
                    >Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form
        className="form add"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => api.post("/api/schedules", { employee: chosen, everyMinutes: Number(every), text: text.trim() }), () => setText(""));
        }}
      >
        <div className="form-grid">
          <label>
            Employee
            <select value={chosen} onChange={(e) => setEmployee(e.target.value)} required>
              {floor.employees.length === 0 && <option value="">No employees</option>}
              {floor.employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
          </label>
          <label>
            Every (minutes)
            <input type="number" min="1" step="1" value={every} onChange={(e) => setEvery(e.target.value)} required />
          </label>
        </div>
        <label>
          Text sent each time
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} required placeholder="For example: Check on your team and tell me what is stuck." />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions"><button type="submit" disabled={busy || !chosen}>Add schedule</button></div>
      </form>
    </>
  );
}

// ---- projects ----

function Projects({ floor, refresh }: { floor: Floor; refresh: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"git" | "plain">("git");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post("/api/projects", { name: name.trim(), git: kind === "git" && url.trim() ? url.trim() : undefined, plain: kind === "plain" });
      setName("");
      setUrl("");
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {floor.projects.length === 0 ? <p className="muted">No projects.</p> : (
        <ul className="plain-list">
          {floor.projects.map((p) => <li key={p.name}><span>{p.name}</span><span className="muted small">{p.git ? "git" : "plain folder"}</span></li>)}
        </ul>
      )}
      <form className="form add" onSubmit={add}>
        <div className="form-grid">
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required placeholder="lower-case letters, digits, dot, dash" />
          </label>
          <label>
            Kind
            <select value={kind} onChange={(e) => setKind(e.target.value === "plain" ? "plain" : "git")}>
              <option value="git">Git (each employee gets its own working copy)</option>
              <option value="plain">Plain folder (shared, no git)</option>
            </select>
          </label>
          {kind === "git" && (
            <label>
              Git URL (optional)
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="leave empty to start a new, empty one" />
            </label>
          )}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions"><button type="submit" disabled={busy}>{busy ? "Adding…" : "Add project"}</button></div>
      </form>
    </>
  );
}

// ---- password ----

function Password({ username }: { username: string }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const change = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (next !== again) { setError("The two new passwords are not the same."); return; }
    setBusy(true);
    try {
      await api.post("/api/password", { current, next });
      // The server ends every login when the password changes; go back to the login page.
      window.location.reload();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={change}>
      <p className="muted small">You are logged in as {username}. After a change you log in again with the new password.</p>
      <div className="form-grid">
        <label>
          Current password
          <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
        </label>
        <label>
          New password
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required />
        </label>
        <label>
          New password again
          <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required />
        </label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions"><button type="submit" disabled={busy}>Change password</button></div>
    </form>
  );
}

// ---- the floor and backups ----

function FloorSwitch({ floor, refresh }: { floor: Floor; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (path: string, body?: unknown) => {
    setBusy(true);
    setError("");
    try { await api.post(path, body); await refresh(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <>
      {floor.pause
        ? <p><span className="dot paused" aria-hidden="true" /> The floor is paused{floor.pause.by === "owner" ? " by you" : ` until ${when(floor.pause.until)}`}: {floor.pause.reason}.</p>
        : <p><span className="dot idle" aria-hidden="true" /> The floor is running. {floor.running.length} turn{floor.running.length === 1 ? "" : "s"} in progress.</p>}
      {floor.limits?.map((l) => (
        <p key={l.engine}>
          <span className="dot paused" aria-hidden="true" /> {l.who} wait until {when(l.until)}: {l.reason}.{" "}
          <button disabled={busy} onClick={() => void act("/api/floor/lift", { engine: l.engine })}>Try now</button>
        </p>
      ))}
      <p className="muted small">While the floor is paused no employee starts a turn. Mail and your messages wait and are delivered when you resume. When a plan reaches its usage limit, only the employees on that plan wait, until the limit resets; Resume ends that wait too.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        {floor.pause
          ? <button className="primary" disabled={busy} onClick={() => void act("/api/floor/resume")}>Resume the floor</button>
          : (
            <>
              <button disabled={busy} onClick={() => void act("/api/floor/pause", {})}>Pause the floor</button>
              <button
                className="danger"
                disabled={busy}
                onClick={() => { if (window.confirm("Pause the floor and cut every running turn now? Each employee picks its work up again when you resume.")) void act("/api/floor/pause", { cut: true }); }}
              >Pause and cut running turns</button>
            </>
          )}
      </div>
    </>
  );
}

function Backups() {
  const [view, setView] = useState<BackupsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const load = useCallback(async () => {
    try { setView(await api.get<BackupsView>("/api/backups")); } catch (e) { setError(`Could not list the backups: ${errorText(e)}`); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const make = async () => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const r = await api.post<BackupMade>("/api/backups", {});
      const left = r.skipped.reduce((n, x) => n + x.bytes, 0);
      setNote(`Backup made: ${r.counts.employees} employees, ${r.counts.messages} messages, ${r.counts.sessions} sessions, ${size(r.bytes)}.${r.skipped.length ? ` Left out: ${r.skipped.length} folder(s) or file(s), ${size(left)}.` : ""}${r.interrupted.length ? ` ${r.interrupted.length} running turn(s) were cut for it and carry on by themselves.` : ""}`);
      await load();
    } catch (e) {
      setError(`The backup failed: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="muted small">
        One file holds the office: employees, memories, conversations, mail, tasks and settings. Download it and keep it
        on another machine. To restore: <code>office restore FILE</code> on the new machine. The Claude login token is never in a backup.
        Project code is not in a backup either: a restore clones each project again from its remote address, so work that was
        not pushed there, and a project with no remote, do not come back.
        Running turns get up to two minutes to end, then are cut and carry on afterwards.
      </p>
      <div className="form-actions"><button className="primary" disabled={busy} onClick={() => void make()}>{busy ? "Making the backup…" : "Back up now"}</button></div>
      {note && <p role="status">{note}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {view && (view.backups.length === 0 ? <p className="muted">No backups yet.</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>File</th><th>Made</th><th className="num">Size</th><th>Left out</th><th /></tr></thead>
            <tbody>
              {view.backups.map((b) => (
                <tr key={b.name}>
                  <td>{b.name}</td>
                  <td className="nowrap" title={fullTime(b.time)}>{when(b.time)}</td>
                  <td className="num">{size(b.bytes)}</td>
                  <td className="small">
                    {!b.skipped ? <span className="muted">not listed</span> : b.skipped.count === 0 ? <span className="muted">nothing</span> : (
                      <details>
                        <summary>{b.skipped.count} item{b.skipped.count === 1 ? "" : "s"}, {size(b.skipped.bytes)}</summary>
                        <ul>
                          {b.skipped.largest.map((x) => <li key={x.path}><code>{x.path}</code> {size(x.bytes)}: {x.why}</li>)}
                          {b.skipped.count > b.skipped.largest.length && <li>and {b.skipped.count - b.skipped.largest.length} more (all are named in the backup's manifest)</li>}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td className="nowrap">
                    <a className="button" href={`/api/backups/${encodeURIComponent(b.name)}`} download={b.name}>Download</a>{" "}
                    <button
                      className="danger small"
                      onClick={() => {
                        if (!window.confirm(`Delete the backup ${b.name} from the server?`)) return;
                        api.del(`/api/backups/${encodeURIComponent(b.name)}`).then(load, (e) => setError(errorText(e)));
                      }}
                    >Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`);

// ---- the page ----

interface SkillRow { name: string; description: string; source: "starter" | "own"; replacesStarter: boolean; on: boolean; text: string }
const NEW_SKILL = (name: string) => `---\nname: ${name || "my-skill"}\ndescription: What it does, and when an employee should use it.\n---\n# Title\n\nThe steps, in order.\n`;

/** Skills: instruction packs an employee loads when a job fits. The starters come with the office; the owner adds more. */
function SkillsBox({ floor, refresh }: { floor: Floor; refresh: () => Promise<void> }) {
  const [rows, setRows] = useState<SkillRow[] | null>(null);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setRows((await api.get<{ skills: SkillRow[] }>("/api/skills")).skills); } catch (e) { setError(`Could not list the skills: ${errorText(e)}`); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, done?: () => void) => {
    setBusy(true);
    setError("");
    try { const r = await fn(); if (r && typeof r === "object" && "skills" in r) setRows((r as { skills: SkillRow[] }).skills); else await refresh(); done?.(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const people = floor.employees.filter((e) => e.kind !== "temp");
  const onFor = (e: Floor["employees"][number], r: SkillRow) => e.skills?.[r.name] ?? r.on;
  const at = (n: string) => `/api/skills/${encodeURIComponent(n)}`;
  return (
    <div>
      <p className="help">
        A skill is a page of instructions for one kind of job. Claude Code shows each employee the names and descriptions, and the employee opens the one that fits.
        The starters come with the office; changing one makes it your own, and removing your own brings the starter back. An employee that runs as a terminal starts again to pick up a switch.
      </p>
      {rows && rows.map((r) => (
        <div key={r.name} className="form">
          <p>
            <span className={`dot ${r.on ? "idle" : "stopped"}`} aria-hidden="true" /> <strong>{r.name}</strong>{" "}
            <span className="tag">{r.source === "starter" ? "starter" : r.replacesStarter ? "yours, in place of the starter" : "yours"}</span> {r.description}
          </p>
          <div className="form-actions">
            <button type="button" disabled={busy} onClick={() => void run(() => api.put(at(r.name), { on: !r.on }))}>{r.on ? "On for everyone: switch off" : "Off for everyone: switch on"}</button>
            <button type="button" disabled={busy} onClick={() => { setName(r.name); setText(r.text); setOpen(true); }}>Read or change</button>
            {r.source === "own" && <button type="button" className="danger" disabled={busy} onClick={() => { if (window.confirm(r.replacesStarter ? `Remove your ${r.name}? The starter comes back.` : `Remove the skill ${r.name}?`)) void run(() => api.del(at(r.name))); }}>Remove</button>}
          </div>
          <details>
            <summary>Per employee ({people.filter((e) => onFor(e, r)).length} of {people.length} have it)</summary>
            {people.map((e) => (
              <label key={e.id} className="tick">
                <input type="checkbox" checked={onFor(e, r)} disabled={busy} onChange={(ev) => void run(() => api.patch(`/api/employees/${encodeURIComponent(e.id)}`, { skills: { [r.name]: ev.target.checked === r.on ? null : ev.target.checked } }))} />{" "}
                {e.name}{e.skills?.[r.name] !== undefined && <span className="muted"> (set for this employee)</span>}
              </label>
            ))}
          </details>
        </div>
      ))}
      {error && <p className="error" role="alert">{error}</p>}
      {!open && <div className="form-actions"><button type="button" onClick={() => { setName(""); setText(NEW_SKILL("")); setOpen(true); }}>Add a skill</button></div>}
      {open && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); void run(() => api.put(at(name.trim()), { text }), () => setOpen(false)); }}>
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" placeholder="deploy-check" />
            <span className="help">Small letters, digits and hyphens. It must be the same as the <code>name:</code> line in the text.</span>
          </label>
          <label>
            The skill (SKILL.md)
            <textarea rows={18} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
            <span className="help">The description decides when an employee reaches for it: say what it does and when to use it.</span>
          </label>
          <div className="form-actions">
            <button className="primary" type="submit" disabled={busy || !name.trim() || !text.trim()}>Save the skill</button>
            <button type="button" disabled={busy} onClick={() => setOpen(false)}>Close</button>
          </div>
        </form>
      )}
    </div>
  );
}

interface ServerRow { name: string; kind: "command" | "url"; command: string[]; url: string; vars: Record<string, string>; note: string; on: boolean; missing: string[] }
interface ServersView { servers: ServerRow[]; presets: { name: string; note: string; kind: "command"; command: string }[] }
const quote = (w: string) => (/[\s"']/.test(w) ? JSON.stringify(w) : w);

/** Outside tool servers (MCP): added by the owner, on for everyone or set per employee. */
function ToolServersBox({ floor, refresh }: { floor: Floor; refresh: () => Promise<void> }) {
  const [view, setView] = useState<ServersView | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"command" | "url">("command");
  const [line, setLine] = useState("");
  const [vars, setVars] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setView(await api.get<ServersView>("/api/tool-servers")); } catch (e) { setError(`Could not list the tool servers: ${errorText(e)}`); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, done?: () => void) => {
    setBusy(true);
    setError("");
    try { const r = await fn(); if (r && typeof r === "object" && "servers" in r) setView(r as ServersView); else await refresh(); done?.(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const fill = (r: { name: string; kind: "command" | "url"; note: string; command: string | string[]; url?: string; vars?: Record<string, string> }) => {
    setName(r.name); setKind(r.kind); setNote(r.note);
    setLine(r.kind === "url" ? r.url ?? "" : Array.isArray(r.command) ? r.command.map(quote).join(" ") : r.command);
    setVars(Object.entries(r.vars ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"));
  };
  const save = () => {
    const pairs: Record<string, string> = {};
    for (const l of vars.split("\n").map((x) => x.trim()).filter(Boolean)) {
      const at = l.indexOf("=");
      if (at < 1) { setError(`"${l}" is not NAME=value`); return; }
      pairs[l.slice(0, at).trim()] = l.slice(at + 1).trim();
    }
    void run(() => api.put(`/api/tool-servers/${encodeURIComponent(name.trim())}`, { kind, ...(kind === "url" ? { url: line } : { command: line }), vars: pairs, note }), () => { setName(""); setLine(""); setVars(""); setNote(""); });
  };
  const people = floor.employees.filter((e) => e.kind !== "temp");
  const onFor = (e: Floor["employees"][number], r: ServerRow) => e.toolServers?.[r.name] ?? r.on;
  const unused = (view?.presets ?? []).filter((p) => !view!.servers.some((r) => r.name === p.name));
  return (
    <div>
      <p className="help">
        A tool server gives employees tools made by others: current library documentation, a browser, a service's API. Only you can add one.
        A key it needs is written as <code>{"${SECRET_NAME}"}</code> and filled in from Secrets above. An employee that runs as a terminal starts again to pick up a change.
        The office's file boundaries do not see inside a tool server: one that reads or writes files reaches wherever its own program can. Add only servers you trust.
      </p>
      {view && view.servers.map((r) => (
        <div key={r.name} className="form">
          <p>
            <span className={`dot ${r.on && !r.missing.length ? "idle" : "stopped"}`} aria-hidden="true" /> <strong>{r.name}</strong>{r.note ? `: ${r.note}` : ""}{" "}
            <code>{r.kind === "url" ? r.url : r.command.map(quote).join(" ")}</code>
            {r.missing.length > 0 && <span className="error"> Not started: no value for {r.missing.join(", ")} in Secrets.</span>}
          </p>
          <div className="form-actions">
            <button type="button" disabled={busy} onClick={() => void run(() => api.put(`/api/tool-servers/${encodeURIComponent(r.name)}`, { kind: r.kind, command: r.command, url: r.url, vars: r.vars, note: r.note, on: !r.on }))}>{r.on ? "On for everyone: switch off" : "Off for everyone: switch on"}</button>
            <button type="button" disabled={busy} onClick={() => fill(r)}>Change</button>
            <button type="button" className="danger" disabled={busy} onClick={() => { if (window.confirm(`Remove the tool server ${r.name}?`)) void run(() => api.del(`/api/tool-servers/${encodeURIComponent(r.name)}`)); }}>Remove</button>
          </div>
          <details>
            <summary>Per employee ({people.filter((e) => onFor(e, r)).length} of {people.length} have it)</summary>
            {people.map((e) => (
              <label key={e.id} className="tick">
                <input type="checkbox" checked={onFor(e, r)} disabled={busy} onChange={(ev) => void run(() => api.patch(`/api/employees/${encodeURIComponent(e.id)}`, { toolServers: { [r.name]: ev.target.checked === r.on ? null : ev.target.checked } }))} />{" "}
                {e.name}{e.toolServers?.[r.name] !== undefined && <span className="muted"> (set for this employee)</span>}
              </label>
            ))}
          </details>
        </div>
      ))}
      {view && view.servers.length === 0 && <p>No tool servers are added.</p>}
      {unused.length > 0 && (
        <p>
          Ready to add:{" "}
          {unused.map((p) => <button key={p.name} type="button" disabled={busy} title={p.note} onClick={() => fill(p)}>{p.name}</button>)}
          <span className="help"> Fills the form below; nothing is added until you save.</span>
        </p>
      )}
      <form className="form" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" placeholder="context7" />
        </label>
        <label>
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value === "url" ? "url" : "command")}>
            <option value="command">A program the session starts</option>
            <option value="url">An address the session calls</option>
          </select>
        </label>
        <label>
          {kind === "url" ? "Address" : "Command"}
          <input value={line} onChange={(e) => setLine(e.target.value)} autoComplete="off" placeholder={kind === "url" ? "https://example.com/mcp" : "npx -y @upstash/context7-mcp"} />
        </label>
        <label>
          {kind === "url" ? "Headers" : "Environment"} (one NAME=value per line)
          <textarea rows={2} value={vars} onChange={(e) => setVars(e.target.value)} placeholder={kind === "url" ? "Authorization=Bearer ${SERVICE_KEY}" : "API_KEY=${SERVICE_KEY}"} />
        </label>
        <label>
          What it is for
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button className="primary" type="submit" disabled={busy || !name.trim() || !line.trim()}>Save the tool server</button>
        </div>
      </form>
    </div>
  );
}

interface SecretRow { name: string; note: string; savedAt: string; set: boolean }

/** Keys and passwords the employees use by name and never see. */
function SecretsBox() {
  const [rows, setRows] = useState<SecretRow[] | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setRows((await api.get<{ secrets: SecretRow[] }>("/api/secrets")).secrets); } catch (e) { setError(`Could not list the secrets: ${errorText(e)}`); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<{ secrets: SecretRow[] }>, done?: () => void) => {
    setBusy(true);
    setError("");
    try { setRows((await fn()).secrets); done?.(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const key = name.trim().toUpperCase();
  return (
    <div>
      <p className="help">
        A key or password an employee needs for its work: a deploy key, an API key. Every employee can use it by name with{" "}
        <code>office-secret run NAME -- command</code>; the command gets the value, the employee does not see it, and the value is taken out of what the command prints.
        Values are kept on the server in a file only the server's user can read, are never shown again, and are left out of backups.
      </p>
      {rows && rows.length > 0 && (
        <table>
          <thead><tr><th>Name</th><th>What it is for</th><th>Saved</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <td><code>{r.name}</code></td>
                <td>{r.note}{!r.set && <span className="error"> No value on this machine: save it again.</span>}</td>
                <td title={fullTime(r.savedAt)}>{when(r.savedAt)}</td>
                <td>
                  <button type="button" disabled={busy} onClick={() => { setName(r.name); setNote(r.note); setValue(""); }}>Replace</button>{" "}
                  <button type="button" className="danger" disabled={busy} onClick={() => { if (window.confirm(`Remove ${r.name}? Commands that use it stop working.`)) void run(() => api.del(`/api/secrets/${encodeURIComponent(r.name)}`)); }}>Remove</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {rows && rows.length === 0 && <p>No secrets are saved.</p>}
      <form className="form" onSubmit={(e) => { e.preventDefault(); void run(() => api.put(`/api/secrets/${encodeURIComponent(key)}`, { value, note }), () => { setName(""); setValue(""); setNote(""); }); }}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" placeholder="DEPLOY_KEY" />
        </label>
        <label>
          Value
          <input type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" />
        </label>
        <label>
          What it is for
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Optional. Employees see this beside the name." />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button className="primary" type="submit" disabled={busy || !key || !value}>Save the secret</button>
        </div>
      </form>
    </div>
  );
}

/** Save or remove the Claude plan token. Only employees that run as SDK need it. */
function TokenBox({ floor, refresh }: { floor: Floor; refresh: () => Promise<void> }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await fn(); setToken(""); await refresh(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); void run(() => api.put("/api/token", { token })); }}>
      <p>
        <span className={`dot ${floor.tokenSet ? "idle" : "stopped"}`} aria-hidden="true" />{" "}
        {floor.tokenSource === "saved" ? "A token is saved here." : floor.tokenSource === "server" ? "A token is set in the server's environment." : "No token is set."}{" "}
        Only employees that run as SDK need it. Terminal employees use the office's own Claude login.
      </p>
      <label>
        {floor.tokenSet ? "Replace the token" : "Token"}
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" placeholder="Paste what `claude setup-token` printed" />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy || !token.trim()}>Save the token</button>
        {floor.tokenSource === "saved" && (
          <button type="button" className="danger" disabled={busy} onClick={() => { if (window.confirm("Remove the saved token? Employees that run as SDK stop working unless the server has its own.")) void run(() => api.del("/api/token")); }}>Remove it</button>
        )}
      </div>
      <p className="help">It is kept on the server in a file only the server's user can read, is never shown again, and is left out of backups.</p>
    </form>
  );
}

/**
 * The office's OpenCode: installed at the version the office was tried with, the providers its login has and the
 * model OpenCode takes by default. The owner logs the office in to a provider with its API key, and out again; the
 * key goes through the server into OpenCode's own login file and is never shown again. Sign-ins that are not a key
 * (ChatGPT, GitHub) are on the server's command line. Asking starts a short-lived OpenCode server, so the answer is
 * kept a minute unless Check again is pressed.
 */
function OpenCodeBox() {
  const [st, setSt] = useState<OpenCodeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async (fresh: boolean) => {
    setBusy(true);
    setError("");
    try { setSt(await api.get<OpenCodeStatus>(`/api/opencode${fresh ? "?fresh=1" : ""}`)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(false); }, [load]);
  const tried = !!st && st.installed && st.version === st.tested;
  const ready = tried && !!st.defaultModel && !st.problem;
  const logins = st ? st.providers.filter((p) => !p.free) : [];
  const freeOnes = st ? st.providers.filter((p) => p.free) : [];
  const count = (ps: OpenCodeStatus["providers"]) => { const n = ps.reduce((k, p) => k + p.models.length, 0); return `${n} model${n === 1 ? "" : "s"}`; };
  // Logging in: OpenCode's providers are asked for once the office's OpenCode is known to be there.
  const [choices, setChoices] = useState<OpenCodeChoice[] | null>(null);
  const [provider, setProvider] = useState("opencode-go");
  const [key, setKey] = useState("");
  const usable = tried && !st?.problem;
  useEffect(() => {
    if (!usable || choices) return;
    api.get<{ providers: OpenCodeChoice[]; problem: string | null }>("/api/opencode/providers").then((r) => {
      setChoices(r.providers);
      if (r.providers.length && !r.providers.some((p) => p.id === "opencode-go")) setProvider(r.providers[0]!.id);
    }, () => setChoices([]));
  }, [usable, choices]);
  const chosen = choices?.find((p) => p.id === provider) ?? null;
  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await run(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const logIn = (e: React.FormEvent) => {
    e.preventDefault();
    void act(async () => { setSt(await api.post<OpenCodeStatus>("/api/opencode/login", { provider, key: key.trim() })); setKey(""); });
  };
  const logOut = (p: OpenCodeStatus["providers"][number]) => {
    if (!confirm(`Log the office out of ${p.name}? OpenCode employees on its models cannot work until the office logs in to it again.`)) return;
    void act(async () => { setSt(await api.post<OpenCodeStatus>("/api/opencode/logout", { provider: p.id })); });
  };
  return (
    <div className="form">
      <p className="muted">Only employees hired on OpenCode need it. OpenCode runs on the office's own login, kept apart from any personal OpenCode login on the machine.</p>
      {!st ? <p className="muted">{busy ? "Asking OpenCode…" : ""}</p> : (
        <ul className="codex-status">
          <li>
            <span className={`dot ${tried ? "idle" : "stopped"}`} aria-hidden="true" />{" "}
            {st.installed ? `Installed${st.version ? `: version ${st.version}` : ""}. The office was tested with ${st.tested}.` : "OpenCode is not installed on the server's machine (no `opencode` program found)."}
          </li>
          {tried && !st.problem && (
            <li>
              <span className={`dot ${st.loggedIn ? "idle" : freeOnes.length ? "waiting" : "stopped"}`} aria-hidden="true" />{" "}
              {st.loggedIn
                ? <>The office is logged in: {logins.map((p) => p.name).join(", ")} ({count(logins)}){freeOnes.length ? <>, and OpenCode's free models are offered too</> : null}.</>
                : freeOnes.length
                  ? <>The office has no OpenCode login: only OpenCode's free models are offered ({count(freeOnes)}).</>
                  : "The office is not logged in to any provider."}
              {st.defaultModel && <> OpenCode's default model: <code>{st.defaultModel}</code></>}
            </li>
          )}
          {st.problem && <li className="error">{st.problem}</li>}
        </ul>
      )}
      {ready && <p className="help">Ready: hire an employee with the engine OpenCode.</p>}
      {usable && logins.length > 0 && (
        <ul className="plain-list">
          {logins.map((p) => (
            <li key={p.id}>
              <span>{p.name} <span className="muted small">({p.id})</span></span>
              <button type="button" disabled={busy} onClick={() => logOut(p)}>Log out</button>
            </li>
          ))}
        </ul>
      )}
      {usable && (
        <form className="opencode-login" onSubmit={logIn}>
          <label>
            {st?.loggedIn ? "Log in to another provider" : "Log the office in to"}
            <select value={provider} onChange={(e) => setProvider(e.target.value)} disabled={!choices?.length}>
              {!choices && <option value={provider}>Asking OpenCode for its providers…</option>}
              {choices?.map((p) => <option key={p.id} value={p.id}>{p.name}{p.apiKey ? "" : " (not by key)"}</option>)}
            </select>
          </label>
          <label>
            API key
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder={chosen ? `${chosen.name}'s API key` : "the provider's API key"} disabled={!!chosen && !chosen.apiKey} />
          </label>
          {chosen && !chosen.apiKey && <span className="help">{chosen.name} signs in another way ({chosen.other.join(", ")}): use the command line below.</span>}
          {chosen && chosen.apiKey && chosen.other.length > 0 && <span className="help">By key here; {chosen.other.join(", ")} on the command line below.</span>}
          <span className="help">The key goes into OpenCode's own login file in the office's data folder. It is never shown again and never in a backup.</span>
          <div className="form-actions">
            <button type="submit" className="primary" disabled={busy || !key.trim() || !chosen?.apiKey}>Log in</button>
          </div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" disabled={busy} onClick={() => void load(true)}>{busy && st ? "Checking…" : "Check again"}</button>
      </div>
      {st?.installed && (
        <details className="help">
          <summary>Or on the server's command line (also for ChatGPT or GitHub sign-ins)</summary>
          <p>Log in (OpenCode asks which provider, then its key or sign-in):</p>
          <code className="cmd">{st.loginCommand}</code>
          <p>Log out:</p>
          <code className="cmd">{st.logoutCommand}</code>
          <p>Then press Check again.</p>
        </details>
      )}
      <p className="help">More: docs/opencode-plan.md in the office's code.</p>
    </div>
  );
}

/** The office's Codex: what is missing before an employee can run on it, and the owner's sign-in and log-out by a one-time code. Installing it and its sandbox are fixed on the server. */
// ---- engines ----

const ENGINE_NAME = { claude: "Claude", codex: "Codex", opencode: "OpenCode" } as const;

function EnginesBox() {
  const [view, setView] = useState<EnginesView | null>(null);
  const [error, setError] = useState("");
  const [asked, setAsked] = useState<string[]>([]);
  const load = useCallback(async () => {
    try { setView(await api.get<EnginesView>("/api/engines")); setError(""); } catch (e) { setError(errorText(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const busy = !!view?.engines.some((r) => r.installing) || asked.length > 0;
  // While an install runs, ask every few seconds how it went.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => {
      api.get<EnginesView>("/api/engines").then((v) => {
        setView(v);
        setAsked((a) => a.filter((n) => v.engines.some((r) => r.engine === n && r.installing)));
      }, () => {});
    }, 3000);
    return () => clearInterval(t);
  }, [busy]);
  const install = async (name: "codex" | "opencode") => {
    setError("");
    try {
      await api.post(`/api/engines/${name}/install`);
      setAsked((a) => [...a, name]);
      setView((v) => v && { ...v, engines: v.engines.map((r) => (r.engine === name ? { ...r, installing: true } : r)) });
    } catch (e) { setError(errorText(e)); }
  };
  const inUse = (r: EnginesView["engines"][number]) =>
    r.engine === "claude" ? `${r.version} (comes with the office)`
      : !r.program ? "Not installed"
      : `${r.version ?? "unknown version"}, ${r.from === "office" ? "the office's own copy" : r.from === "env" ? "named in the environment" : `on the machine (${r.program})`}`;
  return (
    <div className="form">
      <p className="muted">
        The versions this release of the office was tried with. The office installs Codex and OpenCode itself, each version in a folder of its own,
        so nothing else on the machine changes what it runs. A newer version comes with a newer release of the office (office update), after it was tried.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {!view ? <p className="muted">Looking…</p> : (
        <div className="table-wrap">
        <table className="engines">
          <thead><tr><th>Engine</th><th>Tried with</th><th>In use</th><th>Newer on npm</th></tr></thead>
          <tbody>
            {view.engines.map((r) => {
              const managed = r.engine !== "claude" ? r.engine : null;
              const failed = managed ? view.errors[managed] : undefined;
              return (
                <tr key={r.engine}>
                  <td>{ENGINE_NAME[r.engine]}</td>
                  <td>{r.tested}</td>
                  <td>
                    {inUse(r)}
                    {r.note && <div className="help">{r.note}</div>}
                    {r.kept.length > 0 && <div className="help">Older versions kept: {r.kept.join(", ")}</div>}
                    {failed && <div className="error">The install failed: {failed}</div>}
                    {managed && !r.installed && (
                      <div>
                        <button type="button" onClick={() => void install(managed)} disabled={r.installing}>
                          {r.installing ? "Installing…" : `Install ${r.tested}`}
                        </button>
                      </div>
                    )}
                  </td>
                  <td>{r.newer ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      )}
    </div>
  );
}

function CodexBox() {
  const [st, setSt] = useState<CodexStatus | null>(null);
  const [login, setLogin] = useState<CodexLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    try { setSt(await api.get<CodexStatus>("/api/codex")); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // A sign-in started before this page was opened is still shown.
  useEffect(() => { api.get<CodexLoginView>("/api/codex/login").then(setLogin, () => {}); }, []);
  const waiting = login?.state === "waiting";
  // While a code waits, ask every few seconds whether it was entered.
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      api.get<CodexLoginView>("/api/codex/login").then((v) => {
        setLogin(v);
        if (v.state === "done") void load();
      }, () => {});
    }, 3000);
    return () => clearInterval(t);
  }, [waiting, load]);
  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await run(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const startLogin = () => act(async () => { setLogin(await api.post<CodexLoginView>("/api/codex/login")); });
  const cancelLogin = () => act(async () => { setLogin(await api.del<CodexLoginView>("/api/codex/login")); });
  const logout = () => {
    if (!confirm("Log the office out of Codex? Employees hired on Codex cannot work until it logs in again.")) return;
    void act(async () => { setSt(await api.post<CodexStatus>("/api/codex/logout")); setLogin(null); });
  };
  const ready = !!st && st.installed && st.loggedIn && !st.sandbox && !st.problem;
  return (
    <div className="form">
      <p className="muted">Only employees hired on Codex need it. Codex runs on the office's own ChatGPT login, kept apart from any personal Codex login on the machine.</p>
      {!st ? <p className="muted">{busy ? "Asking Codex…" : ""}</p> : (
        <ul className="codex-status">
          <li>
            <span className={`dot ${st.installed ? "idle" : "stopped"}`} aria-hidden="true" />{" "}
            {st.installed ? `Installed${st.version ? `: version ${st.version}` : ""}. The office was tested with ${st.tested}.` : "Codex is not installed on the server's machine (no `codex` program found)."}
          </li>
          {st.installed && (
            <li>
              <span className={`dot ${st.sandbox ? "stopped" : "idle"}`} aria-hidden="true" />{" "}
              {st.sandbox ?? "Its sandbox can run here."}
            </li>
          )}
          {st.installed && (
            <li>
              <span className={`dot ${st.loggedIn ? "idle" : "stopped"}`} aria-hidden="true" />{" "}
              {st.loggedIn ? `The office is logged in${st.plan ? ` with ChatGPT (plan: ${st.plan})` : ""}.` : "The office is not logged in."}
            </li>
          )}
          {st.problem && <li className="error">Codex could not be asked: {st.problem}</li>}
        </ul>
      )}
      {waiting && login && (
        <div className="codex-login" role="status">
          <p>1. Open <a href={login.url ?? undefined} target="_blank" rel="noreferrer">{login.url}</a> on any device and sign in to ChatGPT.</p>
          <p>2. Enter this code: <code className="code">{login.code}</code></p>
          <p className="help">This page notices by itself when it is done. The code works until {login.until ? new Date(login.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "it runs out"}.</p>
        </div>
      )}
      {login?.state === "failed" && login.error && login.error !== "Cancelled." && <p className="error" role="alert">The sign-in did not work: {login.error}</p>}
      {ready && <p className="help">Ready: hire an employee with the engine Codex.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        {st?.installed && !st.loggedIn && !waiting && <button type="button" className="primary" disabled={busy} onClick={() => void startLogin()}>Log in with ChatGPT</button>}
        {waiting && <button type="button" disabled={busy} onClick={() => void cancelLogin()}>Cancel the sign-in</button>}
        <button type="button" disabled={busy} onClick={() => void load()}>{busy && !waiting ? "Checking…" : "Check again"}</button>
        {st?.loggedIn && <button type="button" disabled={busy} onClick={logout}>Log Codex out</button>}
      </div>
      {st?.installed && !st.loggedIn && (
        <details className="help">
          <summary>Or log in on the server's command line</summary>
          <code className="cmd">{st.loginCommand}</code>
        </details>
      )}
      <p className="help">More: docs/codex.md in the office's code.</p>
    </div>
  );
}

export function SettingsPage({ floor, tick, refresh }: { floor: Floor; tick: number; refresh: () => Promise<void> }) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [usage, setUsage] = useState<UsageView | null>(null);
  const [tasks, setTasks] = useState<TaskRow[] | null>(null);
  const [error, setError] = useState("");

  const loadSettings = useCallback(async () => {
    try {
      setView(await api.get<SettingsView>("/api/settings"));
      setError("");
    } catch (e) {
      setError(`Could not load the settings: ${errorText(e)}`);
    }
  }, []);

  useEffect(() => { void loadSettings(); }, [loadSettings, tick]);

  useEffect(() => {
    let live = true;
    Promise.all([api.get<UsageView>("/api/usage"), api.get<{ tasks: TaskRow[] }>("/api/tasks")]).then(
      ([u, t]) => { if (live) { setUsage(u); setTasks(t.tasks); } },
      (e) => { if (live) setError(`Could not load usage and tasks: ${errorText(e)}`); },
    );
    return () => { live = false; };
  }, [tick]);

  const usageRows = Object.entries(usage?.byEmployee ?? {});
  const total = usageRows.reduce((sum, [, u]) => sum + u.costUsd, 0);

  return (
    <div className="page wide">
      <h1>Settings</h1>
      {error && <p className="error" role="alert">{error}</p>}

      <section>
        <h2>Claude token</h2>
        <TokenBox floor={floor} refresh={refresh} />
      </section>

      <section>
        <h2>Engines</h2>
        <EnginesBox />
      </section>

      <section>
        <h2>Codex</h2>
        <CodexBox />
      </section>

      <section>
        <h2>OpenCode</h2>
        <OpenCodeBox />
      </section>

      <section>
        <h2>Secrets</h2>
        <SecretsBox />
      </section>

      <section>
        <h2>Skills</h2>
        <SkillsBox floor={floor} refresh={refresh} />
      </section>

      <section>
        <h2>Tool servers</h2>
        <ToolServersBox floor={floor} refresh={refresh} />
      </section>

      <section>
        <h2>The floor</h2>
        <FloorSwitch floor={floor} refresh={refresh} />
      </section>

      <section>
        <h2>Backups</h2>
        <Backups />
      </section>

      <section>
        <h2>Limits</h2>
        {/* The form keeps what is being typed; it starts again only when the page is opened. */}
        {view ? <Limits view={view} onSaved={loadSettings} /> : <p className="muted">Loading…</p>}
      </section>

      <section>
        <h2>Schedules</h2>
        <p className="muted small">A schedule sends the same text to an employee every so many minutes. Michael's hourly stand-up comes with the office: it adds a summary of the floor and is skipped when nobody has worked since the last one. Delete it to switch it off.</p>
        {view && !view.schedules.some((s) => s.kind === "standup") && (
          <p><button type="button" onClick={() => void api.post("/api/standup", {}).then(loadSettings)}>Add Michael's hourly stand-up back</button></p>
        )}
        {view ? <Schedules view={view} floor={floor} reload={loadSettings} /> : <p className="muted">Loading…</p>}
      </section>

      <section>
        <h2>Projects</h2>
        <Projects floor={floor} refresh={refresh} />
      </section>

      <section>
        <h2>Password</h2>
        {view ? <Password username={view.username} /> : <p className="muted">Loading…</p>}
      </section>

      <section>
        <h2>Usage</h2>
        {usage && <p className="muted small">{usage.note}</p>}
        {usage === null ? <p className="muted">Loading…</p> : usageRows.length === 0 ? <p className="muted">No turns have run yet.</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Employee</th><th className="num">Turns</th><th className="num">Input tokens</th><th className="num">Output tokens</th><th className="num">Cached tokens</th><th className="num">Estimated cost</th></tr></thead>
              <tbody>
                {usageRows.map(([id, u]) => (
                  <tr key={id}>
                    <td>{u.name}</td>
                    <td className="num">{u.turns}</td>
                    <td className="num">{tokens(u.input)}</td>
                    <td className="num">{tokens(u.output)}</td>
                    <td className="num">{tokens(u.cached)}</td>
                    <td className="num">{u.costUsd > 0 || u.input + u.output === 0 ? cost(u.costUsd) : "not reported"}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td colSpan={5}>Total</td><td className="num">{cost(total)}</td></tr></tfoot>
            </table>
          </div>
        )}
      </section>

      <section>
        <h2>Shared task list</h2>
        <p className="muted small">The employees keep this list themselves. It is shown here to read only.</p>
        {tasks === null ? <p className="muted">Loading…</p> : tasks.length === 0 ? <p className="muted">No tasks.</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Id</th><th>Title</th><th>Status</th><th>Owner</th><th>Note</th><th>Updated</th></tr></thead>
              <tbody>
                {tasks.map((t) => (
                  <tr key={t.id}>
                    <td className="nowrap muted">{t.id}</td>
                    <td className="wrap">{t.title}</td>
                    <td className="nowrap"><span className={`type task-${t.status}`}>{t.status}</span></td>
                    <td>{t.ownerName ?? <span className="muted">nobody</span>}</td>
                    <td className="wrap">{t.note}</td>
                    <td className="nowrap" title={fullTime(t.updatedAt)}>{when(t.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
