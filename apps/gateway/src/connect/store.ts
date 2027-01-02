// What the Auth object keeps of the connected services: the starts in flight, one row per person and service, a version
// per person, the last refusals of access, and the outbox of credentials to take back. Every value is a blob this object
// cannot read (sealed by the Worker, src/connect/vault.ts); the plain columns and the summary are what the app shows.
//
// A connection moves with the lifecycle of src/connect/connection-lifecycle.ts, and what leaves `connected` puts its
// credential into the outbox IN THE SAME WRITE.
import { transition } from "@clankerlabs/common/core/lifecycle";
import { Store } from "../auth/store.ts";
import { row, rows } from "../shared/sql.ts";
import { connectionLifecycle } from "./connection-lifecycle.ts";
import { type Revocation, settle } from "./revoke.ts";
import type { Summary } from "./summary.ts";

/** How long a claimed revocation is held: a try that dies with the process is made again after it, and two never run at once. */
const LEASE_MS = 2 * 60 * 1000;
/** How long the request that ended a connection has the revocation to itself before the alarm tries. */
const GRACE_MS = 10_000;
const RETRY_MS = 60_000;
const RETRY_CAP_MS = 6 * 60 * 60 * 1000;
const BATCH = 10;
/** The longest one read is held open for a change. */
const WAIT_MAX_MS = 25_000;
/** How long "this team has no access there" is shown before the app offers the service again. */
const REFUSAL_MS = 24 * 60 * 60 * 1000;

export type CredentialKind = "key" | "oauth";

/** What one start needs again when its answer comes: kept under the hash of a secret only that answer carries. */
export interface ConnectState {
  readonly login: string;
  readonly github_id: number;
  readonly name: string;
  readonly value: string;
}
export interface NewConnection {
  readonly login: string;
  readonly github_id: number;
  readonly name: string;
  readonly kind: CredentialKind;
  readonly blob: string;
  readonly expires_at: number | null;
  readonly summary: Summary | null;
}
/** A connection as the app lists it: nothing sealed. */
export type ConnectionListed = {
  name: string;
  login: string;
  summary: string | null;
  created_at: number;
};
export type ConnectionRow = {
  login: string;
  name: string;
  github_id: number;
  kind: CredentialKind;
  blob: string;
  expires_at: number | null;
  generation: number;
};
/** An address a person's agents may reach until then (ms). */
export type AllowedAddress = { host: string; until: number };
type Held = Pick<ConnectionRow, "kind" | "blob" | "generation">;

export class ConnectionStore extends Store {
  // Reads held open for a change, by login.
  readonly #waiting = new Map<string, Set<() => void>>();

  // ---- the starts in flight ----

  async putState(
    hash: string,
    state: ConnectState,
    ttlMs: number,
  ): Promise<void> {
    const now = Date.now();
    rows(
      this.sql,
      "INSERT INTO connect_states (hash, login, github_id, name, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      hash,
      state.login,
      state.github_id,
      state.name,
      state.value,
      now + ttlMs,
    );
    await this.host.arm(now);
  }

  /** What a start kept, left where it is: something a person has still to do, not something that is good once. */
  readState(hash: string, name: string): string | null {
    return (
      rows<{ verifier: string }>(
        this.sql,
        "SELECT verifier FROM connect_states WHERE hash = ? AND name = ? AND expires_at > ?",
        hash,
        name,
        Date.now(),
      )[0]?.verifier ?? null
    );
  }

  /** Single use: taken on the first presentation, whatever the outcome. */
  takeState(hash: string, name: string): ConnectState | null {
    const [taken] = rows<{
      login: string;
      github_id: number;
      name: string;
      verifier: string;
      expires_at: number;
    }>(
      this.sql,
      "DELETE FROM connect_states WHERE hash = ? RETURNING login, github_id, name, verifier, expires_at",
      hash,
    );
    if (!taken || taken.expires_at <= Date.now() || taken.name !== name)
      return null;
    return {
      login: taken.login,
      github_id: taken.github_id,
      name,
      value: taken.verifier,
    };
  }

  // ---- the connections ----

  list(login: string): ConnectionListed[] {
    return rows<ConnectionListed>(
      this.sql,
      "SELECT name, login, summary, created_at FROM connections WHERE login = ? ORDER BY name",
      login,
    );
  }

  /** A person's rows and the version they are, in one step. */
  read(login: string): { version: number; rows: ConnectionRow[] } {
    return {
      version: this.#version(login),
      rows: rows<ConnectionRow>(
        this.sql,
        "SELECT login, name, github_id, kind, blob, expires_at, generation FROM connections WHERE login = ? ORDER BY name",
        login,
      ),
    };
  }

  one(login: string, name: string): ConnectionRow | null {
    return this.read(login).rows.find((r) => r.name === name) ?? null;
  }

  /** Keeps what a consent gave: a new connection, or the one there is replaced. Answers the revocation of the replaced credential. */
  async save(made: NewConnection): Promise<number | null> {
    const now = Date.now();
    const { login, name } = made;
    const held = this.#held(login, name);
    const move = transition(
      connectionLifecycle,
      held ? "connected" : "absent",
      held ? "replace" : "consent_done",
    );
    if (!move.ok)
      throw new Error(`a connection cannot be made: ${move.reason}`);
    const revocation = this.host.storage.transactionSync(() => {
      const queued =
        held && move.effects.includes("enqueue-revoke")
          ? this.#queue({ login, name, ...held }, now)
          : null;
      // Connected: access is there, whatever was said before.
      rows(
        this.sql,
        "DELETE FROM connect_refusals WHERE login = ? AND name = ?",
        login,
        name,
      );
      rows(
        this.sql,
        `INSERT INTO connections (login, name, github_id, kind, blob, expires_at, summary, created_at, updated_at, generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (login, name) DO UPDATE SET github_id = excluded.github_id, kind = excluded.kind, blob = excluded.blob,
           expires_at = excluded.expires_at, summary = excluded.summary, updated_at = excluded.updated_at, generation = excluded.generation`,
        login,
        name,
        made.github_id,
        made.kind,
        made.blob,
        made.expires_at,
        made.summary && JSON.stringify(made.summary),
        now,
        now,
        this.#changed(login),
      );
      return queued;
    });
    if (revocation !== null) await this.host.arm(now);
    return revocation;
  }

  /**
   * Renewed tokens, written only onto the row they were renewed from: whatever moved it since (a disconnect, a replace,
   * another renewal) has already decided. Says whether they were kept.
   */
  renew(
    {
      login,
      name,
      generation,
    }: Pick<ConnectionRow, "login" | "name" | "generation">,
    blob: string,
    expires_at: number | null,
  ): boolean {
    const held = this.#held(login, name);
    if (
      !transition(
        connectionLifecycle,
        held?.generation === generation ? "refreshing" : "absent",
        "refresh_done",
      ).ok
    )
      return false;
    this.host.storage.transactionSync(() => {
      rows(
        this.sql,
        "UPDATE connections SET blob = ?, expires_at = ?, updated_at = ?, generation = ? WHERE login = ? AND name = ?",
        blob,
        expires_at,
        Date.now(),
        this.#changed(login),
        login,
        name,
      );
    });
    return true;
  }

  /**
   * A disconnect, or a service's refusal of access: the row goes and its credential enters the outbox in one write. With
   * `generation` only the connection the caller saw goes: a newer one is not the refusal's to clear.
   */
  async end(
    login: string,
    name: string,
    why: "disconnect" | "access_refused",
    generation?: number,
  ): Promise<{ removed: boolean; revocation: number | null }> {
    const held = this.#held(login, name);
    if (!held || (generation !== undefined && held.generation !== generation))
      return { removed: false, revocation: null };
    const move = transition(connectionLifecycle, "connected", why);
    if (!move.ok) throw new Error(`a connection cannot end: ${move.reason}`);
    const now = Date.now();
    const revocation = this.host.storage.transactionSync(() => {
      const queued = move.effects.includes("enqueue-revoke")
        ? this.#queue({ login, name, ...held }, now)
        : null;
      rows(
        this.sql,
        "DELETE FROM connections WHERE login = ? AND name = ?",
        login,
        name,
      );
      this.#changed(login);
      return queued;
    });
    await this.host.arm(now);
    return { removed: true, revocation };
  }

  // ---- the addresses a person allows for a while (src/connect/addresses.ts) ----

  addresses(login: string): AllowedAddress[] {
    return rows<AllowedAddress>(
      this.sql,
      "SELECT host, until FROM allowed_addresses WHERE login = ? AND until > ? ORDER BY host",
      login,
      Date.now(),
    );
  }

  async allowAddress(login: string, host: string, forMs: number) {
    const now = Date.now();
    rows(
      this.sql,
      "INSERT INTO allowed_addresses (login, host, until) VALUES (?, ?, ?) ON CONFLICT (login, host) DO UPDATE SET until = excluded.until",
      login,
      host,
      now + forMs,
    );
    this.#changed(login);
    await this.host.arm(now);
  }

  stopAddress(login: string, host: string): void {
    rows(
      this.sql,
      "DELETE FROM allowed_addresses WHERE login = ? AND host = ?",
      login,
      host,
    );
    this.#changed(login);
  }

  /** The person's version, after waiting for it to move from `since`, at most `waitMs`. */
  async waitForChange(
    login: string,
    since: number,
    waitMs: number,
  ): Promise<number> {
    if (waitMs > 0 && this.#version(login) === since) {
      const waiting = this.#waiting.get(login) ?? new Set();
      this.#waiting.set(login, waiting);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(WAIT_MAX_MS, waitMs));
        waiting.add(done);
      });
      if (!waiting.size && this.#waiting.get(login) === waiting)
        this.#waiting.delete(login);
    }
    return this.#version(login);
  }

  // ---- the refusals of access ----

  /** The service said that this person's team has no access to it. */
  async refused(login: string, name: string): Promise<void> {
    const now = Date.now();
    rows(
      this.sql,
      "INSERT INTO connect_refusals (login, name, at) VALUES (?, ?, ?) ON CONFLICT (login, name) DO UPDATE SET at = excluded.at",
      login,
      name,
      now,
    );
    await this.host.arm(now);
  }

  /** The services that said so in the last day. */
  refusals(login: string): string[] {
    return rows<{ name: string }>(
      this.sql,
      "SELECT name FROM connect_refusals WHERE login = ? AND at > ? ORDER BY name",
      login,
      Date.now() - REFUSAL_MS,
    ).map((r) => r.name);
  }

  // ---- the outbox ----

  async queueRevocation(what: {
    login: string;
    name: string;
    kind: CredentialKind;
    blob: string;
  }): Promise<void> {
    const now = Date.now();
    this.#queue(what, now);
    await this.host.arm(now);
  }

  /** Claims the row a request just queued, or null when somebody else has it. */
  claimRevocation(id: number): Revocation | null {
    const now = Date.now();
    return (
      this.#claim(
        "id = ? AND next_at <= ?",
        now + LEASE_MS,
        id,
        now + GRACE_MS,
      )[0] ?? null
    );
  }

  revoked(id: number): void {
    rows(this.sql, "DELETE FROM revocations WHERE id = ?", id);
  }

  async revokeFailed(id: number): Promise<void> {
    const [waiting] = rows<{ tries: number }>(
      this.sql,
      "SELECT tries FROM revocations WHERE id = ?",
      id,
    );
    if (
      !waiting ||
      !transition(
        connectionLifecycle,
        waiting.tries > 0 ? "revoke_failed" : "revoking",
        "revoke_failed",
      ).ok
    )
      return;
    const now = Date.now();
    const first = Math.max(
      100,
      Number(this.host.env.GATEWAY_REVOKE_RETRY_MS) || RETRY_MS,
    );
    rows(
      this.sql,
      "UPDATE revocations SET tries = tries + 1, next_at = ? WHERE id = ?",
      now + Math.min(RETRY_CAP_MS, first * 2 ** waiting.tries),
      id,
    );
    await this.host.arm(now);
  }

  /** The services where a credential of this person's is still valid after a failed revoke. */
  notRevoked(login: string): string[] {
    return rows<{ name: string }>(
      this.sql,
      "SELECT DISTINCT name FROM revocations WHERE login = ? AND tries > 0",
      login,
    ).map((r) => r.name);
  }

  // ---- the alarm ----

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      `SELECT MIN(at) AS at FROM (
         SELECT MIN(expires_at) + 1000 AS at FROM connect_states
         UNION ALL SELECT MIN(until) FROM allowed_addresses
         UNION ALL SELECT MIN(next_at) FROM revocations
         UNION ALL SELECT MIN(at) + ? FROM connect_refusals)`,
      REFUSAL_MS,
    ).at;
  }

  override async sweep(now: number): Promise<void> {
    rows(this.sql, "DELETE FROM connect_states WHERE expires_at <= ?", now);
    rows(this.sql, "DELETE FROM allowed_addresses WHERE until <= ?", now);
    rows(
      this.sql,
      "DELETE FROM connect_refusals WHERE at <= ?",
      now - REFUSAL_MS,
    );
    const due = this.#claim(
      "id IN (SELECT id FROM revocations WHERE next_at <= ? ORDER BY next_at LIMIT ?)",
      now + LEASE_MS,
      now,
      BATCH,
    );
    await Promise.all(due.map((r) => settle(this.host.env, this, r)));
  }

  // ---- the writes ----

  #held(login: string, name: string): Held | null {
    return (
      rows<Held>(
        this.sql,
        "SELECT kind, blob, generation FROM connections WHERE login = ? AND name = ?",
        login,
        name,
      )[0] ?? null
    );
  }

  #version(login: string): number {
    return (
      rows<{ version: number }>(
        this.sql,
        "SELECT version FROM connect_versions WHERE login = ?",
        login,
      )[0]?.version ?? 0
    );
  }

  // A change to the person's connections: the version moves and every read held open for them answers.
  #changed(login: string): number {
    const { version } = row<{ version: number }>(
      this.sql,
      "INSERT INTO connect_versions (login, version) VALUES (?, 1) ON CONFLICT (login) DO UPDATE SET version = version + 1 RETURNING version",
      login,
    );
    for (const wake of this.#waiting.get(login) ?? []) wake();
    return version;
  }

  #queue(
    {
      login,
      name,
      kind,
      blob,
    }: { login: string; name: string; kind: CredentialKind; blob: string },
    now: number,
  ): number {
    return row<{ id: number }>(
      this.sql,
      "INSERT INTO revocations (login, name, kind, blob, tries, next_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?) RETURNING id",
      login,
      name,
      kind,
      blob,
      now + GRACE_MS,
      now,
    ).id;
  }

  // A claim moves `next_at` out by the lease.
  #claim(
    where: string,
    until: number,
    ...values: number[]
  ): (Revocation & { [column: string]: SqlStorageValue })[] {
    return rows(
      this.sql,
      `UPDATE revocations SET next_at = ? WHERE ${where} RETURNING id, login, name, blob`,
      until,
      ...values,
    );
  }
}
