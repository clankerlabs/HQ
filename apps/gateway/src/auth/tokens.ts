// The gateway's own tokens, hashed (SHA-256). A token carries its login, GitHub id, agent id and expiry; revoking one
// takes effect on the next request, because every request checks the store.
import { base64url, hex, randomBytes, sha256 } from "../shared/encoding.ts";
import { row, rows } from "../shared/sql.ts";
import { admissionColumns, type AdmissionColumns } from "./people.ts";
import { Store } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a sign-in found out, from which one token is made. */
export interface Mint {
  readonly login: string;
  readonly github_id: number;
  readonly agent: string;
  readonly ttl_days: number;
  /** The gates were asked just now, and let the person in. */
  readonly access_checked?: boolean;
  readonly access_detail?: string | null;
  /**
   * Every gate refused the person, and a setting names them a guest of a board: their row says refused (so the pod gate,
   * the hooks they made and every other credential of theirs that asks the gates agree), the tokens they held as a member
   * end, and this one is a guest's.
   */
  readonly guest?: boolean;
}

export interface MintedToken {
  readonly token: string;
  readonly id: string;
  readonly login: string;
  readonly github_id: number;
  readonly agent: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly guest?: true;
}

/** A live token, with what is known of its person's admission. */
export type TokenRow = AdmissionColumns & {
  id: string;
  login: string;
  github_id: number;
  agent: string;
  expires_at: number;
  guest: number;
  person_guest: number | null;
};

/** A token as its person sees it in a list. */
export type TokenView = {
  id: string;
  agent: string;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
};

export class TokenStore extends Store {
  /** Notes that the person was here and makes one token for them. */
  async mint(wanted: Mint): Promise<MintedToken> {
    const now = Date.now();
    this.sweep(now);
    if (wanted.guest) this.#guestSeen(wanted, now);
    else this.#memberSeen(wanted, now);
    const token = `cbt_${base64url(randomBytes(32))}`;
    const made = {
      id: `t${hex(randomBytes(6))}`,
      login: wanted.login,
      github_id: wanted.github_id,
      agent: wanted.agent,
      created_at: now,
      expires_at: now + wanted.ttl_days * DAY_MS,
    };
    rows(
      this.sql,
      "INSERT INTO tokens (id, hash, login, github_id, agent, created_at, expires_at, guest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      made.id,
      await sha256(token),
      made.login,
      made.github_id,
      made.agent,
      made.created_at,
      made.expires_at,
      wanted.guest ? 1 : 0,
    );
    await this.host.arm(now);
    return { token, ...made, ...(wanted.guest ? { guest: true } : {}) };
  }

  #guestSeen(mint: Mint, now: number): void {
    rows(
      this.sql,
      `INSERT INTO people (github_id, login, first_seen, last_seen, access_ok, access_detail, access_checked_at, guest)
       VALUES (?, ?, ?, ?, 0, ?, ?, 1)
       ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, last_seen = excluded.last_seen, access_ok = 0,
         access_detail = excluded.access_detail, access_checked_at = excluded.access_checked_at,
         access_unknown_since = NULL, access_retry_after = NULL, access_unknown_n = 0, guest = 1`,
      mint.github_id,
      mint.login,
      now,
      now,
      mint.access_detail ??
        "refused by this gateway's gates; signed in as a guest",
      now,
    );
    rows(
      this.sql,
      "UPDATE tokens SET revoked_at = ? WHERE github_id = ? AND guest = 0 AND revoked_at IS NULL",
      now,
      mint.github_id,
    );
  }

  #memberSeen(mint: Mint, now: number): void {
    rows(
      this.sql,
      `INSERT INTO people (github_id, login, first_seen, last_seen, access_ok, access_detail, access_checked_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, last_seen = excluded.last_seen,
         access_ok = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_ok ELSE 1 END,
         access_detail = COALESCE(excluded.access_detail, people.access_detail),
         access_checked_at = COALESCE(excluded.access_checked_at, people.access_checked_at),
         access_unknown_since = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_unknown_since ELSE NULL END,
         access_retry_after = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_retry_after ELSE NULL END,
         access_unknown_n = CASE WHEN excluded.access_checked_at IS NULL THEN people.access_unknown_n ELSE 0 END,
         guest = CASE WHEN excluded.access_checked_at IS NULL THEN people.guest ELSE 0 END`,
      mint.github_id,
      mint.login,
      now,
      now,
      mint.access_detail ?? null,
      mint.access_checked ? now : null,
    );
  }

  /** The live token a text is, or null. */
  async verify(token: string): Promise<TokenRow | null> {
    const now = Date.now();
    const [found] = rows<TokenRow>(
      this.sql,
      `SELECT t.id, t.login, t.github_id, t.agent, t.expires_at, t.guest, p.guest AS person_guest, ${admissionColumns("p")}
         FROM tokens t LEFT JOIN people p ON p.github_id = t.github_id
        WHERE t.hash = ? AND t.revoked_at IS NULL AND t.expires_at > ?`,
      await sha256(token),
      now,
    );
    if (!found) return null;
    rows(
      this.sql,
      "UPDATE tokens SET last_used_at = ? WHERE id = ?",
      now,
      found.id,
    );
    return found;
  }

  /** The person's live tokens, the oldest first. */
  list(login: string): TokenView[] {
    return rows<TokenView>(
      this.sql,
      "SELECT id, agent, created_at, expires_at, last_used_at FROM tokens WHERE login = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at",
      login,
      Date.now(),
    );
  }

  /** Ends one token of the person's. False: they have no such live token. */
  revoke(login: string, id: string): boolean {
    return (
      rows(
        this.sql,
        "UPDATE tokens SET revoked_at = ? WHERE id = ? AND login = ? AND revoked_at IS NULL RETURNING id",
        Date.now(),
        id,
        login,
      ).length === 1
    );
  }

  /**
   * Ends every live token of the person's agents (`<login>.<name>`) and says how many. The person's own tokens stay: they
   * are how the person says this, and signing out ends each of them.
   */
  revokeAgents(login: string): number {
    const now = Date.now();
    return rows(
      this.sql,
      "UPDATE tokens SET revoked_at = ? WHERE login = ? AND agent != login AND revoked_at IS NULL AND expires_at > ? RETURNING id",
      now,
      login,
      now,
    ).length;
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(expires_at) + 1000 AS at FROM tokens",
    ).at;
  }

  override sweep(now: number): void {
    rows(this.sql, "DELETE FROM tokens WHERE expires_at <= ?", now);
  }
}
