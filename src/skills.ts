// Skills: instruction packs an employee's Claude Code loads by name when a job fits one. A skill is a
// folder with a SKILL.md, whose first lines name and describe it.
//
// Two places hold them. The starters ship with the office, in the `skills` folder beside the code. The
// owner's own are in the data folder (`skills/<name>/`), so they are in every backup; one with a starter's
// name replaces that starter. Claude Code reads skills from its own folder, so the office copies the set
// there (`claude-home/skills/`) at each start and after each change. A skill switched off for an employee is
// still copied: the session is told it may not use it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, writeAtomic, writeJson } from "./store/files.ts";
import type { Store } from "./store/store.ts";
import type { Employee } from "./types.ts";

export interface Skill {
  name: string;
  description: string;
  /** A starter that came with the office, or the owner's own (which may stand in for a starter). */
  source: "starter" | "own";
  /** For an owner's skill with a starter's name: removing it brings the starter back. */
  replacesStarter: boolean;
  /** On for every employee that has not been set otherwise. */
  on: boolean;
  /** The whole SKILL.md. */
  text: string;
}

export const STARTER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "skills");
export const MAX_SKILLS = 60;
export const MAX_SKILL_CHARS = 40_000;
/** Marks a folder in Claude Code's skills folder as written by the office, so only those are ever removed. */
const MARK = ".office-skill";

const ownDir = (store: Store) => store.p("skills");
const liveDir = (store: Store) => path.join(store.claudeHome(), "skills");
const offFile = (store: Store) => store.p("skills-off.json");

/** The name and description from the lines between the two `---` at the top of a SKILL.md. */
export function skillHead(text: string): { name: string; description: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const field = (k: string) => {
    const f = new RegExp(`^${k}:[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)`, "m").exec(m[1]!);
    return f ? f[1]!.replace(/^[|>][+-]?\s*/, "").replace(/\s+/g, " ").replace(/^(["'])(.*)\1$/, "$2").trim() : "";
  };
  const name = field("name");
  const description = field("description");
  return name && description ? { name, description } : null;
}

function readDir(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(n)) continue;
    try { out.set(n, fs.readFileSync(path.join(dir, n, "SKILL.md"), "utf8")); } catch { /* a folder without one is not a skill */ }
  }
  return out;
}

function officeOff(store: Store): string[] {
  const v = readJson<string[]>(offFile(store), []);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

/** Every skill of this office: the owner's own, and the starters none of those replaces. */
export function listSkills(store: Store, starterDir = STARTER_DIR): Skill[] {
  const starters = readDir(starterDir);
  const own = readDir(ownDir(store));
  const off = new Set(officeOff(store));
  const out: Skill[] = [];
  for (const [name, text] of new Map([...starters, ...own])) {
    const head = skillHead(text);
    out.push({
      name, text, description: head?.description ?? "(this SKILL.md has no name and description at its top, so Claude Code will not load it)",
      source: own.has(name) ? "own" : "starter", replacesStarter: own.has(name) && starters.has(name), on: !off.has(name),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Save the owner's own skill, new or changed. The name in the text must be the folder's name. */
export function saveSkill(store: Store, name: string, text: string, starterDir = STARTER_DIR): void {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(name)) throw new Error("a name is 2 to 41 small letters, digits and hyphens, starting with a letter (like deploy-check)");
  if (text.length > MAX_SKILL_CHARS) throw new Error(`a skill is at most ${MAX_SKILL_CHARS} characters`);
  const head = skillHead(text);
  if (!head) throw new Error("the text starts with three lines of dashes around `name:` and `description:`; the description says when to use the skill");
  if (head.name !== name) throw new Error(`the name in the text (${head.name}) is not the skill's name (${name})`);
  if (head.description.length > 1000) throw new Error("the description is at most 1000 characters");
  const known = listSkills(store, starterDir);
  if (!known.some((s) => s.name === name) && known.length >= MAX_SKILLS) throw new Error(`the office keeps at most ${MAX_SKILLS} skills`);
  writeAtomic(path.join(ownDir(store), name, "SKILL.md"), text.endsWith("\n") ? text : `${text}\n`);
}

/** Remove the owner's own skill. A starter cannot be removed, only switched off. */
export function dropSkill(store: Store, name: string): boolean {
  const dir = path.join(ownDir(store), name);
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(name) || !fs.existsSync(path.join(dir, "SKILL.md"))) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  if (!fs.existsSync(path.join(STARTER_DIR, name, "SKILL.md"))) {
    // Gone for good: nobody keeps a setting for it.
    writeJson(offFile(store), officeOff(store).filter((n) => n !== name));
    for (const e of store.employees()) {
      if (e.skills && name in e.skills) {
        const { [name]: _gone, ...rest } = e.skills;
        store.updateEmployee(e.id, { skills: Object.keys(rest).length ? rest : undefined });
      }
    }
  }
  return true;
}

export function setSkillOn(store: Store, name: string, on: boolean): void {
  const off = new Set(officeOff(store));
  if (on) off.delete(name); else off.add(name);
  writeJson(offFile(store), [...off].sort());
}

/** The skills this employee may not use: its own setting if it has one; a temp follows whoever started it; else the skill's. */
export function skillsOffFor(store: Store, emp: Employee, starterDir = STARTER_DIR): string[] {
  const starter = emp.startedBy ? store.employee(emp.startedBy)?.skills : undefined;
  return listSkills(store, starterDir).filter((s) => !(emp.skills?.[s.name] ?? starter?.[s.name] ?? s.on)).map((s) => s.name);
}

/**
 * Bring Claude Code's skills folder in line with the office's set. Only folders the office wrote before are
 * changed or removed; what Claude Code or the owner put there by hand is left alone.
 */
export function syncSkills(store: Store, starterDir = STARTER_DIR): number {
  const live = liveDir(store);
  fs.mkdirSync(live, { recursive: true });
  const want = new Map<string, string>(); // name -> the folder to copy
  for (const n of readDir(starterDir).keys()) want.set(n, path.join(starterDir, n));
  for (const n of readDir(ownDir(store)).keys()) want.set(n, path.join(ownDir(store), n));
  for (const n of fs.readdirSync(live)) {
    const dir = path.join(live, n);
    if (fs.existsSync(path.join(dir, MARK)) && !want.has(n)) fs.rmSync(dir, { recursive: true, force: true });
  }
  let n = 0;
  for (const [name, from] of want) {
    const to = path.join(live, name);
    if (fs.existsSync(to) && !fs.existsSync(path.join(to, MARK))) continue; // not the office's: never written over
    const tmp = `${to}.${process.pid}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.cpSync(from, tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, MARK), "Written by The Office. Change skills in Settings, not here.\n");
    fs.rmSync(to, { recursive: true, force: true });
    fs.renameSync(tmp, to);
    n++;
  }
  return n;
}
