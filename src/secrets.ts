// Keys and passwords the owner saves for the employees' work (a deploy key, an API key). An employee never
// reads a value: it runs a command through `office-secret run NAME -- <command>`, which puts the value in
// that command's environment and takes it out of what the command prints.
//
// The values are kept beside the office's Claude login, in its own Claude folder: a file only the server's
// user can read, which the file boundaries keep from every employee and which is never copied into a backup.
// The names are kept in the data folder, so after a restore the owner sees which values to give again.
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson, writeJson } from "./store/files.ts";
import type { Store } from "./store/store.ts";

export interface SecretName {
  name: string;
  /** What it is for, in the owner's words. */
  note: string;
  savedAt: string;
}

export interface SecretState extends SecretName {
  /** False after a restore on another machine: the name is known, the value has to be given again. */
  set: boolean;
}

/** A name is what the command reads from its environment. These would change how the office itself runs. */
const RESERVED = /^(CLAUDE_|OFFICE_|ANTHROPIC_|NODE_|npm_|LD_|DYLD_)|^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR|PWD|IFS|LANG|TZ)$/;
export const MAX_SECRETS = 100;
export const MAX_VALUE_CHARS = 16_000;

export function nameProblem(name: string): string | null {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return "a name is 2 to 64 capital letters, digits and underscores, starting with a letter (like DEPLOY_KEY)";
  if (RESERVED.test(name)) return `${name} is a name the office or the system uses itself`;
  return null;
}

const namesFile = (store: Store) => store.p("secrets.json");
const valuesFile = (store: Store) => path.join(store.claudeHome(), ".office-secrets.json");

function names(store: Store): SecretName[] {
  const list = readJson<SecretName[]>(namesFile(store), []);
  return Array.isArray(list) ? list.filter((s) => s && typeof s.name === "string") : [];
}

/** Every value, by name. Read only by the server and by the `office-secret` helper. */
export function secretValues(store: Store): Record<string, string> {
  const v = readJson<Record<string, string>>(valuesFile(store), {});
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function saveValues(store: Store, values: Record<string, string>): void {
  const file = valuesFile(store);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(values), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

/** The names, with whether each has a value on this machine. Never a value. */
export function listSecrets(store: Store): SecretState[] {
  const values = secretValues(store);
  return names(store).map((s) => ({ ...s, set: typeof values[s.name] === "string" && values[s.name] !== "" })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Save a value under a name, new or again. An empty note keeps the note there was. */
export function saveSecret(store: Store, name: string, value: string, note = ""): void {
  const problem = nameProblem(name);
  if (problem) throw new Error(problem);
  if (!value) throw new Error("the value is empty");
  if (value.length > MAX_VALUE_CHARS) throw new Error(`a value is at most ${MAX_VALUE_CHARS} characters`);
  if (/\0/.test(value)) throw new Error("a value cannot hold a zero byte");
  const list = names(store);
  const old = list.find((s) => s.name === name);
  if (!old && list.length >= MAX_SECRETS) throw new Error(`the office keeps at most ${MAX_SECRETS} secrets`);
  const next: SecretName = { name, note: (note.trim() || old?.note || "").slice(0, 200), savedAt: nowIso() };
  saveValues(store, { ...secretValues(store), [name]: value });
  writeJson(namesFile(store), [...list.filter((s) => s.name !== name), next]);
}

export function dropSecret(store: Store, name: string): boolean {
  const list = names(store);
  const values = secretValues(store);
  if (!list.some((s) => s.name === name) && !(name in values)) return false;
  delete values[name];
  saveValues(store, values);
  writeJson(namesFile(store), list.filter((s) => s.name !== name));
  return true;
}

/**
 * Takes secret values out of text as it streams by. A value may be cut in two by a chunk boundary, so the
 * last few characters are held back until the next chunk (or the end) shows they are not the start of one.
 */
export class Scrubber {
  private readonly values: string[];
  private rest = "";

  constructor(values: string[]) {
    // Longest first, so a value that contains another is taken out whole. Very short values would blank ordinary text.
    this.values = [...new Set(values.filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
  }

  /**
   * Walk the text once. At each place: a value that starts here is replaced, unless the text ends while a
   * longer value could still be starting here, in which case everything from here on waits for more text.
   */
  private walk(text: string, last: boolean): { out: string; rest: string } {
    let out = "";
    let i = 0;
    while (i < text.length) {
      const left = text.length - i;
      if (!last && this.values.some((v) => v.length > left && v.startsWith(text.slice(i)))) return { out, rest: text.slice(i) };
      const hit = this.values.find((v) => text.startsWith(v, i));
      if (hit) { out += "***"; i += hit.length; } else { out += text[i]; i++; }
    }
    return { out, rest: "" };
  }

  push(chunk: string): string {
    if (!this.values.length) return chunk;
    const { out, rest } = this.walk(this.rest + chunk, false);
    this.rest = rest;
    return out;
  }

  end(): string {
    const { out } = this.walk(this.rest, true);
    this.rest = "";
    return out;
  }
}
