// The office's own engines: where the program comes from, installing the tested version, what npm has published.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MANAGED, engineRows, findProgram, installEngine, installedVersions, latestPublished, managedDir, managedProgram, newer } from "../src/engines.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "office-eng-"));

/** A stand-in for npm: `install ... <pkg>@<version>` makes node_modules/.bin/<program> that prints `say` as its version. */
function fakeNpm(dir: string, opts: { say?: string; fail?: string; noProgram?: boolean } = {}): string {
  const file = path.join(dir, "fake-npm");
  fs.writeFileSync(file, `#!/bin/sh
spec=""; for a in "$@"; do spec="$a"; done
pkg="\${spec%@*}"; version="\${spec##*@}"
case "$pkg" in */codex) prog=codex ;; opencode-ai) prog=opencode ;; *) prog=x ;; esac
${opts.fail ? `echo "${opts.fail}" >&2; exit 1` : ""}
mkdir -p node_modules/.bin
${opts.noProgram ? "exit 0" : ""}
printf '#!/bin/sh\\necho "%s %s"\\n' "$prog" "${opts.say ?? "$version"}" > "node_modules/.bin/$prog"
chmod 755 "node_modules/.bin/$prog"
echo "$pkg@$version" >> "${path.join(dir, "npm-calls")}"
`);
  fs.chmodSync(file, 0o755);
  return file;
}
const calls = (dir: string) => { try { return fs.readFileSync(path.join(dir, "npm-calls"), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };

test("installing an engine puts the tested version in a folder of its own, checked and marked", async () => {
  const d = tmp();
  try {
    const root = path.join(d, "engines");
    const program = await installEngine("codex", { root, npm: fakeNpm(d) });
    assert.equal(program, path.join(root, `codex-${MANAGED.codex.version}`, "node_modules", ".bin", "codex"));
    assert.equal(managedProgram("codex", root), program);
    assert.deepEqual(calls(d), [`@openai/codex@${MANAGED.codex.version}`]);
    assert.deepEqual(installedVersions("codex", root), [MANAGED.codex.version]);
    // Asked again, the checked copy is kept and npm is not run.
    assert.equal(await installEngine("codex", { root, npm: fakeNpm(d) }), program);
    assert.equal(calls(d).length, 1);
    // Two at once share one install. (One stand-in for both: writing it again while the first runs it would cut
    // that run short, as a shell reads its script as it goes.)
    const npm = fakeNpm(d);
    const [a, b] = await Promise.all([installEngine("opencode", { root, npm }), installEngine("opencode", { root, npm })]);
    assert.equal(a, b);
    assert.equal(calls(d).filter((c) => c.startsWith("opencode-ai@")).length, 1);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("a failed install leaves nothing the office would run", async () => {
  const d = tmp();
  try {
    const root = path.join(d, "engines");
    await assert.rejects(installEngine("codex", { root, npm: fakeNpm(d, { fail: "E404 no such version" }) }), /npm ended with 1: E404 no such version/);
    assert.equal(fs.existsSync(managedDir("codex", root)!), false);
    await assert.rejects(installEngine("codex", { root, npm: fakeNpm(d, { say: "9.9.9" }) }), /says it is 9\.9\.9, not /);
    assert.equal(managedProgram("codex", root), null);
    assert.equal(fs.existsSync(managedDir("codex", root)!), false);
    await assert.rejects(installEngine("codex", { root, npm: fakeNpm(d, { noProgram: true }) }), /no codex program in it/);
    // A folder left half-made (no mark) is never run, and the next install starts it again.
    fs.mkdirSync(path.join(managedDir("codex", root)!, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(managedDir("codex", root)!, "node_modules", ".bin", "codex"), "#!/bin/sh\necho half\n", { mode: 0o755 });
    assert.equal(managedProgram("codex", root), null);
    assert.ok(await installEngine("codex", { root, npm: fakeNpm(d) }));
    assert.ok(managedProgram("codex", root));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("the program in use: the environment's, else the office's own copy, else the PATH", async () => {
  const d = tmp();
  const saved = { PATH: process.env.PATH, OFFICE_CODEX: process.env.OFFICE_CODEX };
  try {
    const root = path.join(d, "engines");
    const onPath = path.join(d, "bin");
    fs.mkdirSync(onPath);
    fs.writeFileSync(path.join(onPath, "codex"), "#!/bin/sh\necho 0.1.0\n", { mode: 0o755 });
    process.env.PATH = `${onPath}${path.delimiter}${saved.PATH}`;
    delete process.env.OFFICE_CODEX;
    assert.deepEqual(findProgram("codex", root), { path: path.join(onPath, "codex"), from: "path" });
    const own = await installEngine("codex", { root, npm: fakeNpm(d) });
    assert.deepEqual(findProgram("codex", root), { path: own, from: "office" }, "the office's own copy before the PATH");
    const named = path.join(d, "named-codex");
    fs.writeFileSync(named, "#!/bin/sh\n", { mode: 0o755 });
    process.env.OFFICE_CODEX = named;
    assert.deepEqual(findProgram("codex", root), { path: named, from: "env" }, "the environment's before everything");
    process.env.OFFICE_CODEX = path.join(d, "missing");
    assert.equal(findProgram("codex", root), null, "a named program that is not there is not replaced by another");
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.OFFICE_CODEX === undefined) delete process.env.OFFICE_CODEX; else process.env.OFFICE_CODEX = saved.OFFICE_CODEX;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("versions compare by number", () => {
  assert.equal(newer("0.180.0", "0.177.4"), true);
  assert.equal(newer("0.177.10", "0.177.9"), true);
  assert.equal(newer("2.6.7", "1.19.6"), true);
  assert.equal(newer("1.19.6", "1.19.6"), false);
  assert.equal(newer("0.177.4", "0.180.0"), false);
  assert.equal(newer(null, "1.0.0"), false);
  assert.equal(newer("nightly", "1.0.0"), false);
});

test("what npm has published is asked once an hour, and a failure says nothing", async () => {
  let asked: string[] = [];
  const ok = async (url: string) => { asked.push(url); return { ok: true, json: async () => ({ version: "1.2.3" }) }; };
  assert.equal(await latestPublished("@scope/pkg-a", ok, 1_000), "1.2.3");
  assert.deepEqual(asked, ["https://registry.npmjs.org/@scope%2Fpkg-a/latest"]);
  assert.equal(await latestPublished("@scope/pkg-a", ok, 1_000 + 30 * 60_000), "1.2.3");
  assert.equal(asked.length, 1, "kept for the hour");
  assert.equal(await latestPublished("@scope/pkg-a", ok, 1_000 + 61 * 60_000), "1.2.3");
  assert.equal(asked.length, 2, "asked again after the hour");
  asked = [];
  assert.equal(await latestPublished("pkg-b", async () => { throw new Error("offline"); }, 5_000), null);
  assert.equal(await latestPublished("pkg-c", async () => ({ ok: false, json: async () => ({}) }), 5_000), null);
  assert.equal(await latestPublished("pkg-d", async () => ({ ok: true, json: async () => ({ version: "<script>" }) }), 5_000), null, "only a version is taken");
});

test("the engines picture: tested, in use, newer on npm, and OpenCode's 2.x line named but not offered", async () => {
  const d = tmp();
  const saved = { PATH: process.env.PATH, OFFICE_CODEX: process.env.OFFICE_CODEX, OFFICE_OPENCODE: process.env.OFFICE_OPENCODE };
  try {
    const root = path.join(d, "engines");
    process.env.PATH = path.join(d, "empty");
    delete process.env.OFFICE_CODEX;
    process.env.OFFICE_OPENCODE = path.join(d, "no-opencode-here");
    await installEngine("codex", { root, npm: fakeNpm(d) });
    const latest: Record<string, string> = { "@anthropic-ai%2Fclaude-agent-sdk": "99.0.0", "@openai%2Fcodex": "99.1.0", "opencode-ai": MANAGED.opencode.version, "@opencode%2Fcli": "2.6.7" };
    const f = async (url: string) => ({ ok: true, json: async () => ({ version: latest[url.split("/")[3]!] }) });
    const rows = await engineRows({ root, fetch: f as any });
    const by = Object.fromEntries(rows.map((r) => [r.engine, r]));
    assert.equal(by.claude!.from, "bundled");
    assert.equal(by.claude!.newer, "99.0.0");
    assert.equal(by.codex!.from, "office");
    assert.equal(by.codex!.installed, true);
    assert.equal(by.codex!.version, MANAGED.codex.version);
    assert.equal(by.codex!.newer, "99.1.0");
    assert.equal(by.opencode!.program, null, "the named program is missing");
    assert.equal(by.opencode!.newer, null, "1.x has nothing newer");
    assert.match(by.opencode!.note ?? "", /Install the tested version here, or with: office engines install opencode/);
    assert.match(by.opencode!.note ?? "", /2\.6\.7 \(the 2\.x line, @opencode\/cli\) is published; the office is built on 1\.x/);
  } finally {
    process.env.PATH = saved.PATH;
    for (const k of ["OFFICE_CODEX", "OFFICE_OPENCODE"] as const) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    fs.rmSync(d, { recursive: true, force: true });
  }
});
