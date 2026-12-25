// Live check for build step 1. Runs real turns on the smallest model.
// usage: CLAUDE_CODE_OAUTH_TOKEN=... node scripts/live-step1.ts <empty data folder>
//    or, from inside an office, with the token saved as a secret named LIVE_CLAUDE_TOKEN (a secret cannot take the
//    name above): office-secret run LIVE_CLAUDE_TOKEN -- node scripts/live-step1.ts <empty data folder>
// Proves: a turn, resume, attached image and PDF, a hard kill of the server mid-turn, and recovery.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/store.ts";
import { standInOwner } from "./live-owner.ts";
import { pidStarted } from "../src/engine/proc.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const root = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("give an empty data folder");
if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`${root} is not empty`);
const store = new Store(root);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: Record<string, unknown> = {};
standInOwner(store);
let server: ChildProcess | undefined;

function png(r: number, g: number, b: number, size = 96): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => Buffer.from([r, g, b])))]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

function pdf(text: string): Buffer {
  const stream = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

async function office(...args: string[]): Promise<string> {
  const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const code: number = await new Promise((r) => p.on("exit", (c) => r(c ?? 1)));
  if (code !== 0) throw new Error(`office ${args[0]} failed: ${out}`);
  return out.trim();
}

function serve(): ChildProcess {
  const log = fs.openSync(path.join(root, "..", `${path.basename(root)}-server.log`), "a");
  return spawn(process.execPath, [cli, "serve"], { env: { ...process.env, OFFICE_DATA: root, OFFICE_PORT: "0" }, stdio: ["ignore", log, log] });
}

async function until<T>(what: string, f: () => T | undefined | false | null, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(300);
  }
}

const lastText = (id: string) => {
  const rec = store.readRecord(id, store.state(id).sessionId);
  return rec.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).at(-1) ?? "";
};

process.on("exit", () => { try { server?.kill("SIGKILL"); } catch { /* gone */ } });
await office("init");
const id = await office("hire", "--name", "Pam", "--role", "Office assistant. Does exactly what is asked, briefly.", "--model", "haiku");
server = serve();

// 1. A first turn.
await office("say", id, "Remember this code word: KIWI-5521. Reply with only the word OK.");
await until("first turn", () => store.state(id).turns === 1);
const session = store.state(id).sessionId;
checks.firstTurn = { session, reply: lastText(id) };

// 2. Attached image and PDF.
const tmp = fs.mkdtempSync(path.join(root, "..", "office-live-files-"));
fs.writeFileSync(path.join(tmp, "swatch.png"), png(220, 20, 20));
fs.writeFileSync(path.join(tmp, "invoice.pdf"), pdf("Invoice total: 4711 rupees"));
await office("say", id, "Two files are attached. What single colour fills the image, and what is the invoice total in the PDF? Answer exactly as: colour=<word> total=<number>",
  "--attach", path.join(tmp, "swatch.png"), "--attach", path.join(tmp, "invoice.pdf"));
await until("attachment turn", () => store.state(id).turns === 2);
checks.attachments = lastText(id);

// 3. A long job, and a hard kill of the server in the middle of it.
await office("say", id, "Write five files in your folder, one at a time: story1.txt to story5.txt. Each holds a different story of about 200 words. When all five exist, reply DONE.");
const before = store.readRecord(id, session).length;
await until("the job to begin writing", () => store.readRecord(id, session).slice(before).some((e) => e.type === "tool_use"));
const lock = store.state(id).lock;
server.kill("SIGKILL");
await sleep(1500);
const filesAtKill = fs.readdirSync(store.employeeDir(id)).filter((f) => /^story\d\.txt$/.test(f)).length;
const leftoverAlive = Boolean(lock?.pid && lock.pidStarted && pidStarted(lock.pid) === lock.pidStarted);
checks.kill = { lockHeld: Boolean(lock), childPid: lock?.pid ?? null, filesAtKill, leftoverAliveAfterKill: leftoverAlive };

// 4. Start again: the employee carries on in the same session.
server = serve();
await until("recovery turn", () => store.state(id).turns === 3, 300_000);
const rec = store.readRecord(id, session);
const stories = fs.readdirSync(store.employeeDir(id)).filter((f) => /^story\d\.txt$/.test(f)).length;
checks.recovery = {
  sameSession: store.state(id).sessionId === session,
  recoveryWake: rec.some((e) => e.type === "wake" && e.sources.includes("recovery")),
  leftoverGone: !(lock?.pid && lock.pidStarted && pidStarted(lock.pid) === lock.pidStarted),
  stories,
  reply: lastText(id).slice(0, 200),
};

// 5. The session still remembers.
await office("say", id, "What was the code word? Reply with only the code word.");
await until("memory turn", () => store.state(id).turns === 4);
checks.memory = lastText(id);

server.kill("SIGTERM");
await sleep(1000);
checks.list = await office("list");
checks.secretInData = (() => {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "\0";
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const n of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, n.name);
      if (n.isDirectory()) walk(f);
      else if (fs.readFileSync(f).includes(token)) hits.push(path.relative(root, f));
    }
  };
  walk(root);
  return hits;
})();
console.log(JSON.stringify(checks, null, 2));
const ok = /KIWI-5521/.test(String(checks.memory)) && /colour=red/i.test(String(checks.attachments)) && /4711/.test(String(checks.attachments))
  && stories === 5 && (checks.recovery as { sameSession: boolean }).sameSession && (checks.secretInData as string[]).length === 0;
console.log(ok ? "LIVE STEP 1: PASS" : "LIVE STEP 1: FAIL");
process.exit(ok ? 0 : 1);
