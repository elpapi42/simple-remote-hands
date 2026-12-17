import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashToken, newToken, sameHash } from "../keys.js";
import { privateDir } from "../paths.js";
import type { MachineInfo } from "../protocol.js";

export interface MachineRecord {
  name: string;
  publicKey: string;
  createdAt: number;
  lastSeen: number | null;
  info: MachineInfo | null;
}

export interface Invite {
  name: string;
  publicKey: string;
  secretKey: string;
  token: string;
  expiresAt: number;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function assertMachineName(name: string): void {
  if (!NAME.test(name)) {
    throw new Error(`"${name}" is not a valid machine name: use lowercase letters, digits, dots, dashes and underscores, at most 63`);
  }
}

/** The hub's persistent list of machines and of invitations not yet used. */
export class Registry {
  private readonly db: DatabaseSync;

  constructor(dir: string) {
    privateDir(dir);
    this.db = new DatabaseSync(join(dir, "registry.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS machines (
        name TEXT PRIMARY KEY,
        public_key TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen INTEGER,
        info TEXT
      );
      CREATE TABLE IF NOT EXISTS invites (
        name TEXT PRIMARY KEY,
        public_key TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Whether a connection with this key may be accepted: a machine's key, or the key of an invitation still valid. */
  isAllowedKey(publicKey: string, now = Date.now()): boolean {
    if (this.db.prepare("SELECT 1 FROM machines WHERE public_key = ?").get(publicKey)) return true;
    return this.db.prepare("SELECT 1 FROM invites WHERE public_key = ? AND expires_at > ?").get(publicKey, now) !== undefined;
  }

  /** Records an invitation for `name`, replacing an earlier unused one. The caller creates the key pair. */
  createInvite(name: string, keys: { publicKey: string; secretKey: string }, ttlMs: number, now = Date.now()): Invite {
    assertMachineName(name);
    if (this.db.prepare("SELECT 1 FROM machines WHERE name = ?").get(name)) {
      throw new Error(`A machine named ${name} is already registered. Revoke it first, or choose another name`);
    }
    const token = newToken();
    const expiresAt = now + ttlMs;
    this.db
      .prepare("INSERT OR REPLACE INTO invites (name, public_key, token_hash, expires_at) VALUES (?, ?, ?, ?)")
      .run(name, keys.publicKey, hashToken(token), expiresAt);
    return { name, publicKey: keys.publicKey, secretKey: keys.secretKey, token, expiresAt };
  }

  /**
   * Turns a valid invitation into a machine with the key and token the machine chose for itself. The invitation is
   * deleted in the same step, so its key and token work once.
   */
  consumeInvite(inviteToken: string, publicKey: string, token: string, info: MachineInfo, now = Date.now()): string {
    const hash = hashToken(inviteToken);
    const invites = this.db.prepare("SELECT name, token_hash FROM invites WHERE expires_at > ?").all(now) as { name: string; token_hash: string }[];
    const invite = invites.find((row) => sameHash(row.token_hash, hash));
    if (!invite) throw new Error("This join code is not valid: it was used already, or it expired. Ask for a new one");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM invites WHERE name = ?").run(invite.name);
      this.db
        .prepare("INSERT INTO machines (name, public_key, token_hash, created_at, last_seen, info) VALUES (?, ?, ?, ?, ?, ?)")
        .run(invite.name, publicKey, hashToken(token), now, now, JSON.stringify(info));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return invite.name;
  }

  /** The machine this token belongs to. */
  machineByToken(token: string): string | undefined {
    const hash = hashToken(token);
    const rows = this.db.prepare("SELECT name, token_hash FROM machines").all() as { name: string; token_hash: string }[];
    return rows.find((row) => sameHash(row.token_hash, hash))?.name;
  }

  seen(name: string, info: MachineInfo | undefined, now = Date.now()): void {
    if (info) this.db.prepare("UPDATE machines SET last_seen = ?, info = ? WHERE name = ?").run(now, JSON.stringify(info), name);
    else this.db.prepare("UPDATE machines SET last_seen = ? WHERE name = ?").run(now, name);
  }

  /** Removes a machine or an unused invitation. Whether anything was removed. */
  revoke(name: string): boolean {
    const machines = this.db.prepare("DELETE FROM machines WHERE name = ?").run(name).changes;
    const invites = this.db.prepare("DELETE FROM invites WHERE name = ?").run(name).changes;
    return Number(machines) + Number(invites) > 0;
  }

  machines(): MachineRecord[] {
    const rows = this.db.prepare("SELECT name, public_key, created_at, last_seen, info FROM machines ORDER BY name").all() as {
      name: string;
      public_key: string;
      created_at: number;
      last_seen: number | null;
      info: string | null;
    }[];
    return rows.map((row) => ({
      name: row.name,
      publicKey: row.public_key,
      createdAt: row.created_at,
      lastSeen: row.last_seen,
      info: row.info ? (JSON.parse(row.info) as MachineInfo) : null,
    }));
  }

  pendingInvites(now = Date.now()): { name: string; expiresAt: number }[] {
    const rows = this.db.prepare("SELECT name, expires_at FROM invites WHERE expires_at > ? ORDER BY name").all(now) as { name: string; expires_at: number }[];
    return rows.map((row) => ({ name: row.name, expiresAt: row.expires_at }));
  }
}
