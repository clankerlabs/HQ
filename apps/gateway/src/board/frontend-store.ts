// What the Auth object keeps of frontends (src/board/frontends.ts): which pages a board has, and the sign-ins made
// through them. A sign-in through one is a credential, so it is kept where every other is, hashed.
import type { AdmissionColumns } from "../auth/admission-lifecycle.ts";
import type { Person } from "../auth/errors.ts";
import { admissionColumns } from "../auth/people.ts";
import { Store } from "../auth/store.ts";
import { base64url, hex, randomBytes, sha256 } from "../shared/encoding.ts";
import { row, rows } from "../shared/sql.ts";

const TICKET_TTL_MS = 60_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const FRONTENDS_PER_BOARD = 20;
export const FRONTEND_TOKEN_PREFIX = "cbf_";

export interface Frontend {
  readonly id: string;
  readonly board: string;
  readonly origin: string;
  readonly can: string;
  readonly createdBy: string;
  readonly createdAt: number;
}
export interface FrontendSession {
  readonly id: string;
  readonly board: string;
  readonly origin: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}
type FrontendRow = {
  id: string;
  board: string;
  origin: string;
  can: string;
  created_by: string;
  created_at: number;
};
/** Who a session's token stands for, with the last answer of the gates about them. */
export type FrontendCaller = AdmissionColumns & {
  login: string;
  github_id: number;
  person_guest: number | null;
  board: string;
  origin: string;
  can: string;
};

const viewOf = (f: FrontendRow): Frontend => ({
  id: f.id,
  board: f.board,
  origin: f.origin,
  can: f.can,
  createdBy: f.created_by,
  createdAt: f.created_at,
});

export class FrontendStore extends Store {
  list(board: string): Frontend[] {
    return rows<FrontendRow>(
      this.sql,
      "SELECT * FROM board_frontends WHERE board = ? ORDER BY created_at, id",
      board,
    ).map(viewOf);
  }

  find(board: string, origin: string): Frontend | null {
    const [found] = rows<FrontendRow>(
      this.sql,
      "SELECT * FROM board_frontends WHERE board = ? AND origin = ?",
      board,
      origin,
    );
    return found ? viewOf(found) : null;
  }

  /** Registers one, or null when the board holds as many as it may. The same origin again restates its ceiling. */
  add(
    board: string,
    { origin, can, login }: { origin: string; can: string; login: string },
  ): { frontend: Frontend; created: boolean } | null {
    const same = this.find(board, origin);
    if (same) {
      if (same.can !== can) {
        rows(
          this.sql,
          "UPDATE board_frontends SET can = ? WHERE id = ?",
          can,
          same.id,
        );
        this.#endSignIns(same.id);
      }
      return { frontend: { ...same, can }, created: false };
    }
    if (
      row<{ n: number }>(
        this.sql,
        "SELECT COUNT(*) AS n FROM board_frontends WHERE board = ?",
        board,
      ).n >= FRONTENDS_PER_BOARD
    )
      return null;
    const made: FrontendRow = {
      id: `f${hex(randomBytes(6))}`,
      board,
      origin,
      can,
      created_by: login,
      created_at: Date.now(),
    };
    rows(
      this.sql,
      "INSERT INTO board_frontends (id, board, origin, can, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      made.id,
      board,
      origin,
      can,
      login,
      made.created_at,
    );
    return { frontend: viewOf(made), created: true };
  }

  /** Removes one and ends every sign-in made through it. False: the board has no such frontend. */
  remove(board: string, id: string): boolean {
    const gone =
      rows(
        this.sql,
        "DELETE FROM board_frontends WHERE id = ? AND board = ? RETURNING id",
        id,
        board,
      ).length === 1;
    if (gone) this.#endSignIns(id);
    return gone;
  }

  #endSignIns(frontend: string): void {
    rows(
      this.sql,
      "DELETE FROM frontend_sessions WHERE frontend = ?",
      frontend,
    );
    rows(this.sql, "DELETE FROM frontend_tickets WHERE frontend = ?", frontend);
  }

  /** A ticket for the frontend at `origin`, good once, for a minute; null when the board has none there. */
  async ticket(
    board: string,
    origin: string,
    { login, github_id }: Person,
  ): Promise<{
    ticket: string;
    expires_at: number;
    frontend: Frontend;
  } | null> {
    const frontend = this.find(board, origin);
    if (!frontend) return null;
    const now = Date.now();
    const ticket = `cft_${base64url(randomBytes(32))}`;
    const expires_at = now + TICKET_TTL_MS;
    rows(
      this.sql,
      "INSERT INTO frontend_tickets (hash, frontend, login, github_id, expires_at) VALUES (?, ?, ?, ?, ?)",
      await sha256(ticket),
      frontend.id,
      login,
      github_id,
      expires_at,
    );
    await this.host.arm(now);
    return { ticket, expires_at, frontend };
  }

  /** Trades a ticket for a session. It is spent on the first try, whatever the outcome: one shown for another board is gone too. */
  async open(
    board: string,
    ticket: string,
  ): Promise<{
    token: string;
    expires_at: number;
    login: string;
    frontend: Frontend;
  } | null> {
    const now = Date.now();
    const [taken] = rows<{
      frontend: string;
      login: string;
      github_id: number;
      expires_at: number;
    }>(
      this.sql,
      "DELETE FROM frontend_tickets WHERE hash = ? RETURNING frontend, login, github_id, expires_at",
      await sha256(ticket),
    );
    if (!taken || taken.expires_at <= now) return null;
    const [found] = rows<FrontendRow>(
      this.sql,
      "SELECT * FROM board_frontends WHERE id = ? AND board = ?",
      taken.frontend,
      board,
    );
    if (!found) return null;
    const token = `${FRONTEND_TOKEN_PREFIX}${base64url(randomBytes(32))}`;
    const expires_at = now + SESSION_TTL_MS;
    rows(
      this.sql,
      "INSERT INTO frontend_sessions (id, hash, frontend, login, github_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      `s${hex(randomBytes(6))}`,
      await sha256(token),
      found.id,
      taken.login,
      taken.github_id,
      now,
      expires_at,
    );
    await this.host.arm(now);
    return { token, expires_at, login: taken.login, frontend: viewOf(found) };
  }

  async verify(token: string): Promise<FrontendCaller | null> {
    const [found] = rows<FrontendCaller>(
      this.sql,
      `SELECT s.login, s.github_id, f.board, f.origin, f.can, p.guest AS person_guest, ${admissionColumns("p")}
         FROM frontend_sessions s JOIN board_frontends f ON f.id = s.frontend LEFT JOIN people p ON p.github_id = s.github_id
        WHERE s.hash = ? AND s.expires_at > ?`,
      await sha256(token),
      Date.now(),
    );
    return found ?? null;
  }

  async signOut(token: string): Promise<boolean> {
    return (
      rows(
        this.sql,
        "DELETE FROM frontend_sessions WHERE hash = ? RETURNING id",
        await sha256(token),
      ).length === 1
    );
  }

  /** The person's own sign-ins, on one board or (null) on all. Matched by login: an open server has no GitHub id. */
  sessions(login: string, board: string | null): FrontendSession[] {
    return rows<{
      id: string;
      board: string;
      origin: string;
      created_at: number;
      expires_at: number;
    }>(
      this.sql,
      `SELECT s.id, f.board, f.origin, s.created_at, s.expires_at FROM frontend_sessions s JOIN board_frontends f ON f.id = s.frontend
        WHERE s.login = ?1 COLLATE NOCASE AND s.expires_at > ?2 AND (?3 IS NULL OR f.board = ?3) ORDER BY s.created_at, s.id`,
      login,
      Date.now(),
      board,
    ).map((s) => ({
      id: s.id,
      board: s.board,
      origin: s.origin,
      createdAt: s.created_at,
      expiresAt: s.expires_at,
    }));
  }

  /** Ends the person's sign-ins, or the one named, on one board or (null) on all; says how many. */
  endSessions(login: string, board: string | null, id: string | null): number {
    return rows(
      this.sql,
      `DELETE FROM frontend_sessions WHERE login = ?1 COLLATE NOCASE AND (?2 IS NULL OR id = ?2)
          AND (?3 IS NULL OR frontend IN (SELECT id FROM board_frontends WHERE board = ?3)) RETURNING id`,
      login,
      id,
      board,
    ).length;
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(expires_at) + 1000 AS at FROM (SELECT expires_at FROM frontend_tickets UNION ALL SELECT expires_at FROM frontend_sessions)",
    ).at;
  }

  override sweep(now: number): void {
    rows(this.sql, "DELETE FROM frontend_tickets WHERE expires_at <= ?", now);
    rows(this.sql, "DELETE FROM frontend_sessions WHERE expires_at <= ?", now);
  }
}
