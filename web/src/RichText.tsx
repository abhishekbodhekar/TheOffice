// Shows an employee's words: line breaks kept, `inline code`, **bold**, lists, # headings, fenced code blocks, and nothing more.
// A path inside the data folder, or a backticked file name, becomes a link when the server says the file exists.
import { useEffect, useState } from "react";
import { api, fileUrl } from "./api.ts";

// ---- does this file exist? (asked once per employee and name, then remembered) ----

interface Check { answer: Promise<string | null>; at: number; found: boolean | null }
const checks = new Map<string, Check>();
const found = new Map<string, string>();
const RECHECK_MISSING_MS = 30_000;

function checkFile(employee: string, token: string): Promise<string | null> {
  const key = `${employee}\n${token}`;
  const had = checks.get(key);
  // A file that was missing may have been written since; ask again after a while.
  if (had && (had.found !== false || Date.now() - had.at < RECHECK_MISSING_MS)) return had.answer;
  const entry: Check = { at: Date.now(), found: null, answer: Promise.resolve(null) };
  entry.answer = api
    .get<{ exists: boolean; path?: string }>(`/api/file-exists?employee=${encodeURIComponent(employee)}&path=${encodeURIComponent(token)}`)
    .then((r) => {
      const path = r.exists && r.path ? r.path : null;
      entry.found = path !== null;
      if (path) found.set(key, path);
      return path;
    })
    .catch(() => {
      checks.delete(key); // could not ask: do not remember the failure
      return null;
    });
  checks.set(key, entry);
  return entry.answer;
}

/** Does a backticked token look like a file name or a relative path? */
function looksLikeFile(token: string, dataRoot: string): boolean {
  if (token.length > 300) return false;
  if (dataRoot && token.startsWith(dataRoot)) return true;
  if (!/^[\w.@~+\-/]+$/.test(token) || token.startsWith("-") || token.startsWith("//")) return false;
  if (/^[\d.]+$/.test(token)) return false; // a number or a version
  const last = token.split("/").pop() ?? "";
  const hasExtension = /[^.]\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(last);
  return hasExtension || (token.includes("/") && /\w/.test(token));
}

function FileRef({ employee, token, code }: { employee: string; token: string; code: boolean }) {
  const [path, setPath] = useState<string | null>(() => found.get(`${employee}\n${token}`) ?? null);
  useEffect(() => {
    let live = true;
    void checkFile(employee, token).then((p) => { if (live) setPath(p); });
    return () => { live = false; };
  }, [employee, token]);

  const label = code ? <code>{token}</code> : token;
  if (!path) return <>{label}</>;
  return (
    <span className="file-ref">
      <a href={fileUrl(path)} target="_blank" rel="noreferrer" title="Open the file in a new tab">{label}</a>
      <a className="file-dl" href={fileUrl(path, true)} title="Download the file" aria-label={`Download ${token}`}>download</a>
    </span>
  );
}

// ---- the text itself ----

type Block = { kind: "prose"; text: string } | { kind: "code"; text: string; lang: string };

function splitBlocks(text: string): Block[] {
  const out: Block[] = [];
  let prose: string[] = [];
  let code: string[] | null = null;
  let lang = "";
  const flush = () => {
    if (prose.length) out.push({ kind: "prose", text: prose.join("\n") });
    prose = [];
  };
  for (const line of text.split("\n")) {
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence && code === null) {
      flush();
      code = [];
      lang = (fence[1] ?? "").trim();
    } else if (fence && code !== null) {
      out.push({ kind: "code", text: code.join("\n"), lang });
      code = null;
    } else if (code !== null) code.push(line);
    else prose.push(line);
  }
  if (code !== null) out.push({ kind: "code", text: code.join("\n"), lang }); // a fence still being written
  flush();
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Plain words: find full paths inside the data folder. */
function plain(text: string, employee: string, dataRoot: string, key: string): React.ReactNode[] {
  if (!dataRoot || !text.includes(dataRoot)) return [text];
  const re = new RegExp(`${escapeRe(dataRoot)}/[^\\s\`'"<>()\\[\\]{}|*,;]+`, "g");
  const out: React.ReactNode[] = [];
  let at = 0;
  let n = 0;
  for (const m of text.matchAll(re)) {
    const token = m[0].replace(/[.:!?]+$/, "");
    const from = m.index ?? 0;
    if (from > at) out.push(text.slice(at, from));
    out.push(<FileRef key={`${key}-p${n++}`} employee={employee} token={token} code={false} />);
    at = from + token.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function inline(text: string, employee: string, dataRoot: string, key: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const parts = text.split(/`([^`\n]+)`/);
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      // **bold** is the one piece of markdown employees use all the time in plain words.
      part.split(/\*\*([^*\n]+)\*\*/).forEach((piece, j) => {
        if (!piece) return;
        const nodes = plain(piece, employee, dataRoot, `${key}-${i}-${j}`);
        out.push(j % 2 === 1 ? <strong key={`${key}-${i}-b${j}`}>{nodes}</strong> : <span key={`${key}-${i}-s${j}`}>{nodes}</span>);
      });
    } else if (looksLikeFile(part.trim(), dataRoot)) {
      out.push(<FileRef key={`${key}-${i}`} employee={employee} token={part.trim()} code />);
    } else {
      out.push(<code key={`${key}-${i}`}>{part}</code>);
    }
  });
  return out;
}

type Piece =
  | { kind: "text"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "head"; text: string };

const ITEM = /^\s{0,8}(?:[-*•]|(\d{1,3})[.)])\s+(.*)$/;

/** Split prose into plain runs, lists (lines that start with -, * or 1.) and headings (# lines). */
function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  let run: string[] = [];
  const flush = () => {
    const joined = run.join("\n").replace(/^\n+|\n+$/g, "");
    if (joined) out.push({ kind: "text", text: joined });
    run = [];
  };
  for (const line of text.split("\n")) {
    const item = ITEM.exec(line);
    const head = /^#{1,6}\s+(.+)$/.exec(line);
    const last = out[out.length - 1];
    if (item) {
      const ordered = item[1] !== undefined;
      if (!run.length && last?.kind === "list" && last.ordered === ordered) last.items.push(item[2] ?? "");
      else { flush(); out.push({ kind: "list", ordered, items: [item[2] ?? ""] }); }
    } else if (head) {
      flush();
      out.push({ kind: "head", text: head[1] ?? "" });
    } else if (/^\s{2,}\S/.test(line) && !run.length && last?.kind === "list") {
      last.items[last.items.length - 1] += ` ${line.trim()}`; // a wrapped line of the item above
    } else run.push(line);
  }
  flush();
  return out;
}

function Prose({ text, employee, dataRoot, id }: { text: string; employee: string; dataRoot: string; id: string }) {
  return (
    <div className="prose">
      {pieces(text).map((p, i) => {
        const key = `${id}-${i}`;
        if (p.kind === "head") return <div key={key} className="prose-head">{inline(p.text, employee, dataRoot, key)}</div>;
        if (p.kind === "text") return <div key={key} className="prose-text">{inline(p.text, employee, dataRoot, key)}</div>;
        const items = p.items.map((it, j) => <li key={j}>{inline(it, employee, dataRoot, `${key}-${j}`)}</li>);
        return p.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>;
      })}
    </div>
  );
}

export function RichText({ text, employee, dataRoot }: { text: string; employee: string; dataRoot: string }) {
  return (
    <div className="rich">
      {splitBlocks(text).map((b, i) =>
        b.kind === "code"
          ? <pre key={i} className="code-block" data-lang={b.lang || undefined}>{b.text}</pre>
          : <Prose key={i} text={b.text} employee={employee} dataRoot={dataRoot} id={String(i)} />,
      )}
    </div>
  );
}
