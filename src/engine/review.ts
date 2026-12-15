// Reviews: a `done` that names commits opens a review for whoever it went to. Only that reviewer closes it, and
// commits no review accepted cannot be pushed to a main branch without the owner's word.
import path from "node:path";
import { newId, nowIso, readJson, writeJson } from "../store/files.ts";
import type { Store } from "../store/store.ts";
import type { OfficeTool } from "../runtime/types.ts";
import type { Employee, Message } from "../types.ts";
import { commitsWithPatchIds, isGit, repoDir, tryGit } from "./projects.ts";

/** Where a reviewer checks out a review's commits: their own folder, so running the code needs nobody's permission. */
export const reviewCheckout = (store: Store, r: Review) => path.join(store.employeeDir(r.reviewer), "review", r.id);

/** The command that makes that checkout from the project's shared repository (never from the author's working copy).
 *  --shared borrows the repository's objects instead of copying them, so the checkout's .git stays tiny. */
export function checkoutCommand(store: Store, r: Review): string {
  const dir = reviewCheckout(store, r);
  return `git clone -q --shared --no-checkout ${repoDir(store, r.project)} ${dir} && git -C ${dir} checkout -q ${r.commits[r.commits.length - 1]!.slice(0, 12)}`;
}

export interface Review {
  id: string;
  project: string;
  author: string;
  reviewer: string;
  /** Full commit ids the `done` named. */
  commits: string[];
  /** Their patch ids, so a rebased copy of the same change still counts as reviewed. */
  patchIds: string[];
  /** The `done` message that opened it. */
  done: string;
  subject: string;
  status: "open" | "accepted" | "returned";
  time: string;
  closedAt?: string;
  /** What the reviewer read (a diff range) and ran (commands and results); for a send back, what must change. */
  read?: string;
  ran?: string;
  findings?: string;
}

const file = (store: Store) => store.p("reviews.json");
export const reviews = (store: Store): Review[] => readJson<{ reviews: Review[] }>(file(store), { reviews: [] }).reviews;
const save = (store: Store, list: Review[]) => writeJson(file(store), { reviews: list });

/** Main branches: a push to one of these needs reviewed commits. */
const MAINS = new Set(["main", "master"]);

/**
 * Open a review for a `done` that names commits of the sender's git project, sent to another employee.
 * Returns null when it names none (or is not such a message).
 */
export function openReview(store: Store, m: Message): Review | null {
  if (m.type !== "done" || m.to === "owner") return null;
  const author = store.employee(m.from);
  if (!author?.project || !store.employee(m.to)) return null;
  const repo = repoDir(store, author.project);
  if (!isGit(repo)) return null;
  const words = [...new Set(`${m.subject}\n${m.body}`.match(/\b[0-9a-f]{7,40}\b/g) ?? [])].slice(0, 50);
  const commits: string[] = [];
  for (const w of words) {
    const full = tryGit(repo, ["rev-parse", "--verify", "-q", `${w}^{commit}`]);
    if (full && !commits.includes(full)) commits.push(full);
  }
  if (!commits.length) return null;
  const found = commitsWithPatchIds(repo, ["--no-walk", ...commits]) ?? [];
  const r: Review = {
    id: newId("r"), project: author.project, author: author.id, reviewer: m.to, commits,
    patchIds: found.map((c) => c.patchId).filter((p): p is string => Boolean(p)),
    done: m.id, subject: m.subject, status: "open", time: nowIso(),
  };
  save(store, [...reviews(store), r]);
  store.log("review-opened", { id: r.id, project: r.project, author: r.author, reviewer: r.reviewer, commits: commits.length });
  return r;
}

/** What a review is told to the reviewer when it opens. */
export function reviewNotice(store: Store, r: Review): string {
  const who = store.employee(r.author)?.name ?? r.author;
  return `${who}'s done (${r.done}) names ${r.commits.length} commit(s) of ${r.project}: ${r.commits.map((c) => c.slice(0, 8)).join(", ")}. ` +
    `The office opened review ${r.id} for you. Review it with the \`review\` skill: read every changed line (git show or git diff of those commits) and run the done checks and tests yourself. ` +
    `Run them in your own checkout, never in the author's working copy (a command that can write there needs the owner): ${checkoutCommand(store, r)} ` +
    "then install and test inside it. " +
    `Then close it with review_close: accept (say the range you read and the commands you ran, with results), or send_back (name each thing to fix). ` +
    "Until a review accepts them, these commits cannot be pushed to a main branch without the owner's word.";
}

type Send = (store: Store, from: string, input: { to: string; type: string; subject: string; body: string; work?: string; replyTo?: string; quiet?: boolean }) => { ok: boolean };

/** review_list and review_close. `send` is the office's sendMessage (passed in to keep the modules apart). */
export function reviewTools(store: Store, emp: Employee, send: Send): OfficeTool[] {
  if (emp.kind === "temp") return []; // a temp reviews nobody; its done goes to its starter, who reviews it
  const line = (r: Review) =>
    `${r.id} · ${r.status} · ${r.project} · by ${store.employee(r.author)?.name ?? r.author} for ${store.employee(r.reviewer)?.name ?? r.reviewer} · ${r.commits.map((c) => c.slice(0, 8)).join(" ")} · ${r.subject}`;
  return [
    {
      name: "review_list",
      description: "List the office's reviews you are in: the ones waiting for you to review, and your own work waiting for review.",
      params: { all: { type: "boolean", optional: true, description: "Also show closed reviews." } },
      async run(args) {
        const mine = reviews(store).filter((r) => (r.reviewer === emp.id || r.author === emp.id) && (args.all || r.status === "open"));
        return { text: mine.length ? mine.map(line).join("\n") : "No reviews." };
      },
    },
    {
      name: "review_close",
      description:
        "Close a review the office opened for you when someone reported `done` with commits. Only the reviewer can. " +
        "accept: you read every changed line and ran the checks; say the range you read and the commands you ran with their results. " +
        "send_back: name each thing to fix (file, line, what is wrong, what done looks like). The author is told either way.",
      params: {
        id: { type: "string", description: "The review id (r-...)." },
        verdict: { type: "string", enum: ["accept", "send_back"], description: "accept or send_back." },
        read: { type: "string", optional: true, description: "What you read: the commits or diff range, e.g. `git diff main...office/x` or the commit ids. Required to accept." },
        ran: { type: "string", optional: true, description: "The commands you ran yourself and what they gave (tests, typecheck, build, the done checks). Required to accept." },
        findings: { type: "string", optional: true, description: "For send_back: each thing to fix. For accept: anything worth saying." },
      },
      async run(args) {
        const a = args as { id?: string; verdict?: string; read?: string; ran?: string; findings?: string };
        const list = reviews(store);
        const r = list.find((x) => x.id === a.id);
        if (!r) return { text: `Not closed. No review ${a.id ?? ""}. review_list shows yours.`, isError: true };
        if (r.reviewer !== emp.id) return { text: `Not closed. Review ${r.id} is ${store.employee(r.reviewer)?.name ?? r.reviewer}'s to close, not yours.`, isError: true };
        if (r.status !== "open") return { text: `Not closed. Review ${r.id} was already closed (${r.status}).`, isError: true };
        const read = (a.read ?? "").trim(), ran = (a.ran ?? "").trim(), findings = (a.findings ?? "").trim();
        if (a.verdict === "accept") {
          if (read.length < 7 || ran.length < 10) {
            return { text: "Not closed. To accept, say what you read (`read`: the commits or diff range) and what you ran yourself with the results (`ran`). If you did not read the change and run it, review it first.", isError: true };
          }
        } else if (a.verdict === "send_back") {
          if (!findings) return { text: "Not closed. To send it back, list each thing to fix in `findings`.", isError: true };
        } else return { text: "Not closed. verdict must be accept or send_back.", isError: true };
        const closed: Review = { ...r, status: a.verdict === "accept" ? "accepted" : "returned", closedAt: nowIso(), read, ran, findings };
        save(store, list.map((x) => (x.id === r.id ? closed : x)));
        store.log("review-closed", { id: r.id, status: closed.status, reviewer: emp.id, author: r.author });
        const accepted = closed.status === "accepted";
        send(store, "office", {
          to: r.author, type: "inform", work: `review ${r.id}`,
          subject: `${emp.name} ${accepted ? "accepted" : "sent back"} your work: ${r.subject}`.slice(0, 200),
          body: accepted
            ? `Review ${r.id} of ${r.commits.map((c) => c.slice(0, 8)).join(", ")} was accepted by ${emp.name}.\nRead: ${read}\nRan: ${ran}${findings ? `\nNotes: ${findings}` : ""}`
            : `Review ${r.id} was sent back by ${emp.name}. Fix each thing below, commit, and report \`done\` again naming the new commits.\n\n${findings}`,
        });
        return { text: `Review ${r.id} ${closed.status}. ${store.employee(r.author)?.name ?? r.author} was told.` };
      },
    },
  ];
}

/** Words that start a command without being one. */
const LEAD = /^(if|then|else|elif|do|while|until|!|time|sudo|nohup|exec|env|timeout(\s+-\S+)*\s+\d+[smh]?)\s+/;

/**
 * A `git push` in `cmd` that would put commits on a main branch which no accepted review covers.
 * Returns a reason for the owner, or null when every such push is covered (or there is none).
 */
export function unreviewedPush(store: Store, emp: Employee, cmd: string, cwd: string): string | null {
  if (!/\bgit\b[\s\S]*\bpush\b/.test(cmd)) return null;
  const ok = reviews(store).filter((r) => r.status === "accepted");
  const okCommits = new Set(ok.flatMap((r) => r.commits));
  const okPatches = new Set(ok.flatMap((r) => r.patchIds));
  for (const raw of cmd.split(/&&|\|\||[;|&\n]/)) {
    let part = raw.trim();
    while (LEAD.test(part)) part = part.replace(LEAD, "");
    const words = part.split(/\s+/).filter(Boolean).map((w) => w.replace(/^['"]|['"]$/g, ""));
    while (words.length && /^\w+=/.test(words[0]!)) words.shift();
    if (words[0] !== "git") continue;
    let dir = cwd, k = 1;
    for (; k < words.length && words[k]!.startsWith("-"); k++) {
      if (words[k] === "-C") dir = path.resolve(dir, words[++k] ?? "");
      else if (words[k] === "-c") k++;
    }
    if (words[k] !== "push") continue;
    const args = words.slice(k + 1);
    if (args.some((a) => /^--(all|mirror)$/.test(a))) return "a git push of every branch at once (--all or --mirror) includes the main branch";
    const pos: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (/^(-o|--push-option|--repo|--receive-pack|--exec)$/.test(a)) { i++; continue; }
      if (!a.startsWith("-")) pos.push(a);
    }
    const remote = pos[0] ?? "origin";
    let specs = pos.slice(1);
    if (!specs.length) {
      const here = tryGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (!here || !MAINS.has(here)) continue; // pushes this branch, not a main one
      specs = [here];
    }
    for (const spec of specs) {
      const s = spec.replace(/^\+/, "");
      const at = s.indexOf(":");
      const src = at < 0 ? s : s.slice(0, at);
      const dst = (at < 0 ? s : s.slice(at + 1)).replace(/^refs\/heads\//, "");
      if (!MAINS.has(dst)) continue;
      if (!src) return `a git push that deletes the branch ${dst} on ${remote}`;
      const base = `refs/remotes/${remote}/${dst}`;
      if (tryGit(dir, ["rev-parse", "--verify", "-q", base]) === null) return `a git push to ${remote} ${dst}, which the office cannot compare (no ${remote}/${dst} here: fetch first)`;
      const found = commitsWithPatchIds(dir, [src, `^${base}`]);
      if (found === null) return `a git push to ${remote} ${dst} of ${src}, which the office could not read`;
      const missing = found.filter((c) => !okCommits.has(c.commit) && !(c.patchId && okPatches.has(c.patchId)));
      if (missing.length) {
        const ids = missing.slice(0, 10).map((c) => c.commit.slice(0, 8)).join(", ") + (missing.length > 10 ? ` and ${missing.length - 10} more` : "");
        return `pushing to ${remote} ${dst} commits no review accepted: ${ids}. Report them \`done\` to your manager naming the commits, and push after the review accepts them`;
      }
    }
  }
  return null;
}
