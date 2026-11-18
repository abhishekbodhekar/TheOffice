// The owner's login. One user. The password is kept only as a salted scrypt hash; login sessions as hashes of their tokens.
import crypto from "node:crypto";
import { readJson, writeJson } from "../store/files.ts";
import type { Store } from "../store/store.ts";

interface AuthFile {
  username: string;
  salt: string;
  hash: string;
  sessions: { tokenHash: string; expires: string }[];
}

const SESSION_MS = 30 * 24 * 3600_000;
const MAX_WRONG = 5;
const LOCK_MS = 5 * 60_000;

const scrypt = (password: string, salt: string) => crypto.scryptSync(password, Buffer.from(salt, "hex"), 64, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("hex");
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export class Auth {
  /** Wrong passwords and lockouts, counted per client address so a stranger cannot lock the owner out. */
  private readonly tries = new Map<string, { wrong: number; lockedUntil: number }>();
  private readonly file: string;
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    this.file = store.p("auth.json");
  }

  private read(): AuthFile | null {
    return readJson<AuthFile | null>(this.file, null);
  }

  isSet(): boolean {
    return this.read() !== null;
  }

  /** Set or change the owner's name and password. Ends every login session. */
  setOwner(username: string, password: string): void {
    if (!username.trim()) throw new Error("the username is empty");
    if (password.length < 8) throw new Error("the password needs 8 characters or more");
    const salt = crypto.randomBytes(16).toString("hex");
    writeJson(this.file, { username: username.trim(), salt, hash: scrypt(password, salt), sessions: [] } satisfies AuthFile);
    this.store.log("owner-password-set", { by: "owner" });
  }

  /** Returns a session token, or the reason login was refused. */
  login(username: string, password: string, client = "local"): { token: string } | { error: string; locked?: boolean } {
    const now = Date.now();
    if (this.tries.size > 5000) for (const [k, v] of this.tries) if (v.lockedUntil < now) this.tries.delete(k);
    const mine = this.tries.get(client) ?? { wrong: 0, lockedUntil: 0 };
    if (now < mine.lockedUntil) {
      return { error: `Too many wrong passwords. Try again in ${Math.ceil((mine.lockedUntil - now) / 60_000)} minute(s).`, locked: true };
    }
    const a = this.read();
    if (!a) return { error: "No owner is set up. Start the server with OFFICE_USER and OFFICE_PASSWORD once." };
    const good = crypto.timingSafeEqual(Buffer.from(scrypt(password, a.salt), "hex"), Buffer.from(a.hash, "hex")) && username.trim() === a.username;
    if (!good) {
      mine.wrong++;
      this.tries.set(client, mine);
      this.store.log("login-failed", { wrong: mine.wrong, client });
      if (mine.wrong >= MAX_WRONG) {
        mine.wrong = 0;
        mine.lockedUntil = now + LOCK_MS;
        return { error: "Too many wrong passwords. Login is locked for 5 minutes.", locked: true };
      }
      return { error: "Wrong username or password." };
    }
    this.tries.delete(client);
    const token = crypto.randomBytes(32).toString("hex");
    const sessions = a.sessions.filter((s) => Date.parse(s.expires) > now).slice(-20);
    sessions.push({ tokenHash: sha(token), expires: new Date(now + SESSION_MS).toISOString() });
    writeJson(this.file, { ...a, sessions });
    this.store.log("login", { by: "owner" });
    return { token };
  }

  check(token: string | undefined): boolean {
    if (!token) return false;
    const a = this.read();
    const h = sha(token);
    return Boolean(a?.sessions.some((s) => s.tokenHash === h && Date.parse(s.expires) > Date.now()));
  }

  logout(token: string | undefined): void {
    const a = this.read();
    if (!a || !token) return;
    const h = sha(token);
    writeJson(this.file, { ...a, sessions: a.sessions.filter((s) => s.tokenHash !== h) });
  }

  username(): string {
    return this.read()?.username ?? "";
  }

  /** For tests. */
  unlock(): void {
    this.tries.clear();
  }
}
