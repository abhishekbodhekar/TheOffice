// Start run.mjs in its own process group, hard-kill the whole group after N ms.
import { spawn } from "node:child_process";
const [ms, ...args] = process.argv.slice(2);
const c = spawn("node", ["run.mjs", ...args], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
let out = ""; c.stdout.on("data", d => out += d); c.stderr.on("data", d => out += d);
setTimeout(() => { try { process.kill(-c.pid, "SIGKILL"); } catch (e) { console.log("kill failed", e.message); } }, Number(ms));
c.on("exit", (code, sig) => { console.log(JSON.stringify({ code, sig, out: out.slice(-300) })); });
