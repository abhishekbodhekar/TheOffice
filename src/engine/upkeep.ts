// Upkeep of an employee's notes: handoff.md keeps its newest sections, memory.md stays under a size,
// and what is taken out is moved word for word into an archive file beside it. Nothing is ever deleted
// and no model is involved. A search tool reads the notes and both archives.
import fs from "node:fs";
import path from "node:path";
import { nowIso, writeAtomic } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { Employee } from "../types.ts";
import type { OfficeTool } from "../runtime/types.ts";

interface Section { head: string; text: string }

/** A notes file as the text before its first `## ` heading, then one section per heading. */
export function sections(text: string): { top: string; list: Section[] } {
  const lines = text.split("\n");
  const top: string[] = [];
  const list: Section[] = [];
  let cur: string[] | null = null;
  for (const line of lines) {
    if (/^## /.test(line)) { cur = [line]; list.push({ head: line.slice(3).trim(), text: "" }); list.at(-1)!.text = line; continue; }
    if (cur) { cur.push(line); list.at(-1)!.text = cur.join("\n"); } else top.push(line);
  }
  return { top: top.join("\n"), list };
}

const join = (top: string, list: Section[]) => `${[top.replace(/\n+$/, ""), ...list.map((s) => s.text.replace(/\n+$/, ""))].filter((x) => x !== "").join("\n\n")}\n`;
const read = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

function archive(file: string, moved: Section[], from: string): void {
  const start = read(file) || `# Archive of ${from}\n\nMoved here word for word by The Office when ${from} grew. Search it with the memory_search tool.\n`;
  writeAtomic(file, `${start.replace(/\n+$/, "")}\n\n<!-- moved ${nowIso()} -->\n\n${moved.map((s) => s.text.replace(/\n+$/, "")).join("\n\n")}\n`);
}

const touched = (s: Section) => /_touched:\s*([^_\s]+)_/.exec(s.text)?.[1] ?? "";

/** Keep the newest sections of handoff.md; move the rest to handoff-archive.md. Returns how many moved. */
export function trimHandoff(store: Store, id: string): number {
  const keep = store.settings().handoffKeep;
  const file = path.join(store.employeeDir(id), "handoff.md");
  const { top, list } = sections(read(file));
  if (list.length <= keep) return 0;
  // Newest by the touched line; a section without one counts by its place in the file (later is newer).
  const order = list.map((s, i) => ({ s, i, t: touched(s) })).sort((a, b) => a.t.localeCompare(b.t) || a.i - b.i); // a section with no touched line counts as the oldest
  const out = new Set(order.slice(0, list.length - keep).map((o) => o.s));
  archive(path.join(store.employeeDir(id), "handoff-archive.md"), list.filter((s) => out.has(s)), "handoff.md");
  writeAtomic(file, join(top, list.filter((s) => !out.has(s))));
  store.log("handoff-trimmed", { employee: id, moved: out.size });
  return out.size;
}

/**
 * Keep memory.md under its cap. The Rules section never moves. The oldest other sections (the first in the
 * file) move to memory-archive.md until the file is two thirds of the cap; one section that is too big by
 * itself gives up its oldest lines. Returns the bytes moved.
 */
export function trimMemory(store: Store, id: string): number {
  const cap = store.settings().memoryCapKb * 1024;
  const file = path.join(store.employeeDir(id), "memory.md");
  const text = read(file);
  if (Buffer.byteLength(text) <= cap) return 0;
  const { top, list } = sections(text);
  const rules = (s: Section) => /rules/i.test(s.head);
  const target = Math.floor((cap * 2) / 3);
  // Rules have their own cap and never move, so they do not use up the room of the other notes.
  const size = () => Buffer.byteLength(join(top, list.filter((s) => !rules(s))));
  if (size() <= cap) return 0;
  const moved: Section[] = [];
  // Whole sections first, oldest first, always leaving the three newest.
  while (size() > target) {
    const free = list.filter((s) => !rules(s));
    if (free.length <= 3) break;
    const s = free[0]!;
    list.splice(list.indexOf(s), 1);
    moved.push(s);
  }
  // Still too big: the largest section gives up its oldest lines.
  for (let n = 0; n < 20 && size() > target; n++) {
    const free = list.filter((s) => !rules(s)).sort((a, b) => b.text.length - a.text.length);
    const big = free[0];
    if (!big) break;
    const lines = big.text.split("\n");
    if (lines.length < 6) break;
    const cut = Math.max(1, Math.floor((lines.length - 1) / 2));
    moved.push({ head: big.head, text: [lines[0], ...lines.slice(1, 1 + cut)].join("\n") });
    big.text = [lines[0], ...lines.slice(1 + cut)].join("\n");
  }
  if (!moved.length) return 0;
  const bytes = Buffer.byteLength(text) - Buffer.byteLength(join(top, list));
  archive(path.join(store.employeeDir(id), "memory-archive.md"), moved, "memory.md");
  writeAtomic(file, join(top, list));
  store.log("memory-trimmed", { employee: id, bytes });
  return bytes;
}

/** The size of the Rules part of an employee's memory.md, in bytes. */
export function rulesBytes(store: Store, id: string): number {
  const { list } = sections(read(path.join(store.employeeDir(id), "memory.md")));
  return list.filter((s) => /rules/i.test(s.head)).reduce((n, s) => n + Buffer.byteLength(s.text), 0);
}

/**
 * Rules are read at the start of every session, so they must stay short enough to read. The office never
 * moves or cuts them: when they pass their cap it tells the employee, at most once a day, to tidy them itself.
 */
export function checkRules(store: Store, id: string, now = Date.now()): boolean {
  const cap = store.settings().rulesCapKb * 1024;
  const bytes = rulesBytes(store, id);
  if (bytes <= cap) return false;
  const told = store.state(id).rulesToldAt;
  if (told && now - Date.parse(told) < 24 * 3600_000) return false;
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
  store.enqueue(id, {
    source: "office", from: "notes",
    text: `The Rules part of your memory.md is ${kb(bytes)}; the office's limit is ${kb(cap)}. Rules are read at the start of every session, and the office never moves or cuts them, so tidy them yourself now: merge rules that say the same thing, shorten long ones, drop any that no longer hold, and move whatever is a fact or a story rather than a rule into its own \`## <topic>\` section below (those are archived for you and found by memory_search). Do not lose a rule the owner or your manager gave you.`,
  });
  store.setState(id, { rulesToldAt: new Date(now).toISOString() });
  store.log("rules-over-cap", { employee: id, bytes });
  return true;
}

/** The newest compact summary in a transcript: what Claude Code wrote when it last shrank that session's context. */
export function lastCompactSummary(file: string): string | null {
  let found: string | null = null;
  for (const line of read(file).split("\n")) {
    if (!line.includes('"isCompactSummary":true')) continue;
    try {
      const m = JSON.parse(line);
      const c = m?.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b: any) => (b?.type === "text" ? String(b.text) : "")).join("\n") : "";
      if (text.trim()) found = text;
    } catch { /* a torn line */ }
  }
  return found;
}

const MAX_SUMMARY_CHARS = 200_000;

/**
 * Written when a session is cleared: what the next session can fall back on when handoff.md is not enough.
 * It holds the ended session's newest compact summary, if it was ever compacted, and where the transcripts are.
 */
export function writeLastSession(store: Store, id: string, sessionId: string, earlier: string[]): void {
  const all = [sessionId, ...[...earlier].reverse()].filter((s, i, a) => a.indexOf(s) === i).slice(0, 10);
  // OpenCode keeps its conversations in a database in the office's OpenCode folder, which employees do not open: an
  // OpenCode employee is pointed at the office's own record of its sessions instead.
  const opencode = store.employee(id)?.engine === "opencode";
  const text = opencode ? [
    "# Last session",
    "",
    `Written by The Office when session ${sessionId} was cleared, at ${nowIso()}. Your handoff.md is the record of your work; open this only when it is not enough.`,
    "",
    "## The office's record of your sessions, newest first",
    "",
    "Every line is one step of the conversation as the office saw it (your words, your tool calls and their results), as JSON. Search them (Grep) for a word, never read one whole. OpenCode's own copy is in the office's OpenCode folder, which is not for employees.",
    "",
    ...all.map((s) => `- ${store.recordPath(id, s)}`),
    "",
  ].join("\n") : lastSessionText(store, id, sessionId, all);
  writeAtomic(path.join(store.employeeDir(id), "last-session.md"), text);
}

function lastSessionText(store: Store, id: string, sessionId: string, all: string[]): string {
  const summary = lastCompactSummary(store.transcript(id, sessionId));
  return [
    "# Last session",
    "",
    `Written by The Office when session ${sessionId} was cleared, at ${nowIso()}. Your handoff.md is the record of your work; open this only when it is not enough.`,
    "",
    "## Transcripts, newest first",
    "",
    "Every line is one step of the conversation, as JSON. They are large: search them (Grep) for a word, never read one whole.",
    "",
    ...all.map((s) => `- ${store.transcript(id, s)}`),
    "",
    "## Compact summary of the cleared session",
    "",
    summary
      ? (summary.length > MAX_SUMMARY_CHARS ? `${summary.slice(0, MAX_SUMMARY_CHARS)}\n\n(cut here: the rest is in the transcript)` : summary)
      : "That session was never compacted, so Claude Code wrote no summary of it. The transcript above has everything.",
    "",
  ].join("\n");
}

/** Trim the notes of everyone who is not in a turn. */
export function upkeep(store: Store, busy: (id: string) => boolean): void {
  for (const emp of store.employees()) {
    if (emp.status === "archived" || busy(emp.id)) continue;
    try { trimHandoff(store, emp.id); trimMemory(store, emp.id); if (emp.status === "active") checkRules(store, emp.id); }
    catch (e) { store.log("upkeep-failed", { employee: emp.id, error: String((e as Error)?.message ?? e).slice(0, 300) }); }
  }
}

const NOTE_FILES = ["memory.md", "handoff.md", "memory-archive.md", "handoff-archive.md"];

/** Search an employee's notes and archives. The best pieces first, each named by file and heading. */
export function searchNotes(store: Store, id: string, query: string, max = 8): string {
  const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).filter((w) => w.length > 1))];
  if (!words.length) return "Give one or more words to look for.";
  const hits: { score: number; where: string; text: string }[] = [];
  for (const name of NOTE_FILES) {
    const { top, list } = sections(read(path.join(store.employeeDir(id), name)));
    for (const s of [{ head: "(top)", text: top }, ...list]) {
      // A long section is searched paragraph by paragraph, so the answer is the part that matters.
      const parts = s.text.length > 1500 ? s.text.split(/\n\s*\n/) : [s.text];
      for (const part of parts) {
        const low = part.toLowerCase();
        const found = words.filter((w) => low.includes(w));
        if (!found.length) continue;
        const count = found.reduce((n, w) => n + low.split(w).length - 1, 0);
        hits.push({ score: found.length * 100 + Math.min(count, 50), where: `${name} · ${s.head}`, text: part.trim().slice(0, 1200) });
      }
    }
  }
  if (!hits.length) return `Nothing in the notes matches: ${words.join(", ")}.`;
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, max).map((h) => `--- ${h.where} ---\n${h.text}`).join("\n\n");
}

export function notesTools(store: Store, emp: Employee): OfficeTool[] {
  return [{
    name: "memory_search",
    description:
      "Search notes: memory.md and handoff.md, and their archives (older notes the office moved out word for word). " +
      "Use it instead of reading a whole memory file. Leave `employee` out to search your own notes; name a colleague to search theirs.",
    params: {
      query: { type: "string", description: "Words to look for. A piece that holds more of them ranks higher." },
      employee: { type: "string", optional: true, description: "A colleague's id or name. Default: you." },
    },
    async run(args) {
      let id = emp.id;
      const who = String(args.employee ?? "").trim().toLowerCase();
      if (who) {
        const all = store.employees();
        const found = all.find((e) => e.id.toLowerCase() === who) ?? (all.filter((e) => e.name.toLowerCase() === who).length === 1 ? all.find((e) => e.name.toLowerCase() === who) : undefined);
        if (!found) return { text: `No employee is called ${args.employee}.`, isError: true };
        id = found.id;
      }
      return { text: searchNotes(store, id, String(args.query ?? "")) };
    },
  }];
}
