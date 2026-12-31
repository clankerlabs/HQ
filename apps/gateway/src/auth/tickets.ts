// Tickets: a credential good once, for a minute, for one thing. A pod's sign-in, a socket's upgrade and the tools
// server's sign-in code are each one, hashed at rest. `purpose` says what it is good for, down to the browser or the
// agent that asked (the column is called `host`, after the pod's, the first of them).
import { base64url, randomBytes, sha256 } from "../shared/encoding.ts";
import { row, rows } from "../shared/sql.ts";
import type { Person } from "./errors.ts";
import { Store } from "./store.ts";

const TICKET_TTL_MS = 60_000;
export const TICKET_SHAPE = /^cpt_[A-Za-z0-9_-]{43}$/;

type TicketRow = {
  host: string;
  login: string;
  github_id: number;
  expires_at: number;
};

export class TicketStore extends Store {
  async issue(
    purpose: string,
    { login, github_id }: Person,
  ): Promise<{ ticket: string; expires_at: number }> {
    const now = Date.now();
    this.sweep(now);
    const ticket = `cpt_${base64url(randomBytes(32))}`;
    const expires_at = now + TICKET_TTL_MS;
    rows(
      this.sql,
      "INSERT INTO pod_tickets (hash, host, login, github_id, expires_at) VALUES (?, ?, ?, ?, ?)",
      await sha256(ticket),
      purpose,
      login,
      github_id,
      expires_at,
    );
    await this.host.arm(now);
    return { ticket, expires_at };
  }

  /** Whom a ticket for exactly this purpose stands for, or null. It is spent whatever the outcome. */
  async take(ticket: string, purpose: string): Promise<Person | null> {
    const taken = await this.#spend(ticket);
    return taken?.host === purpose
      ? { login: taken.login, github_id: taken.github_id }
      : null;
  }

  /** The same for a ticket whose purpose begins with `prefix`: `rest` is what follows. */
  async takeUnder(
    ticket: string,
    prefix: string,
  ): Promise<(Person & { rest: string }) | null> {
    const taken = await this.#spend(ticket);
    return taken?.host.startsWith(prefix)
      ? {
          login: taken.login,
          github_id: taken.github_id,
          rest: taken.host.slice(prefix.length),
        }
      : null;
  }

  async #spend(ticket: string): Promise<TicketRow | null> {
    const [taken] = rows<TicketRow>(
      this.sql,
      "DELETE FROM pod_tickets WHERE hash = ? RETURNING host, login, github_id, expires_at",
      await sha256(ticket),
    );
    return taken && taken.expires_at > Date.now() ? taken : null;
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(expires_at) + 1000 AS at FROM pod_tickets",
    ).at;
  }

  override sweep(now: number): void {
    rows(this.sql, "DELETE FROM pod_tickets WHERE expires_at <= ?", now);
  }
}
