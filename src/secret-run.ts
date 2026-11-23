// The `office-secret` command, run by an employee inside its session (and by the owner in a shell):
//   office-secret list                          the names that can be used, never a value
//   office-secret run NAME [NAME ...] -- <command> [args...]
//       runs the command with each NAME set in its environment; the values are taken out of what it prints
// The data folder and the employee come from the environment the office started the session with.
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { Store } from "./store/store.ts";
import { Scrubber, listSecrets, secretValues } from "./secrets.ts";

function fail(text: string, code = 1): never {
  process.stderr.write(`office-secret: ${text}\n`);
  process.exit(code);
}

const argv = process.argv.slice(2);
const root = process.env.OFFICE_DATA;
if (!root) fail("OFFICE_DATA is not set: this command runs inside an office session, or with OFFICE_DATA naming the data folder", 2);
const store = new Store(root);
const who = process.env.OFFICE_EMPLOYEE || "owner";

if (argv[0] === "list" && argv.length === 1) {
  const list = listSecrets(store);
  if (!list.length) console.log("No secrets are saved. The owner adds them in Settings.");
  for (const s of list) console.log(`${s.name}${s.set ? "" : "  (no value on this machine: the owner has to give it again)"}${s.note ? `  - ${s.note}` : ""}`);
  process.exit(0);
}

const cut = argv.indexOf("--");
if (argv[0] !== "run" || cut < 2 || cut === argv.length - 1) {
  fail("usage: office-secret list | office-secret run NAME [NAME ...] -- <command> [args...]", 2);
}
const wanted = argv.slice(1, cut);
const command = argv.slice(cut + 1);
const values = secretValues(store);
const known = new Set(listSecrets(store).filter((s) => s.set).map((s) => s.name));
const missing = wanted.filter((n) => !known.has(n));
if (missing.length) fail(`no such secret: ${missing.join(", ")}. \`office-secret list\` shows the names; the owner adds one in Settings.`);

const env = { ...process.env };
for (const n of wanted) env[n] = values[n]!;
store.log("secret-used", { employee: who, names: wanted, command: command[0]!.slice(0, 80) });

const child = spawn(command[0]!, command.slice(1), { env, stdio: ["inherit", "pipe", "pipe"] });
// Everything it prints passes through here: a value never reaches the session's record, even when the command echoes it.
const all = Object.values(values);
const pipe = (from: NodeJS.ReadableStream, to: NodeJS.WriteStream): Promise<void> => new Promise((done) => {
  const scrub = new Scrubber(all);
  const decode = new StringDecoder("utf8");
  from.on("data", (d: Buffer) => { to.write(scrub.push(decode.write(d))); });
  from.on("end", () => { to.write(scrub.push(decode.end()) + scrub.end()); done(); });
});
const drained = Promise.all([pipe(child.stdout!, process.stdout), pipe(child.stderr!, process.stderr)]);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { child.kill(sig); });
child.on("error", (e: NodeJS.ErrnoException) => fail(`cannot run ${command[0]}: ${e.code === "ENOENT" ? "command not found" : e.message}`, e.code === "ENOENT" ? 127 : 126));
child.on("close", async (code, signal) => {
  await drained;
  process.exitCode = code ?? (signal ? 128 : 1);
});
