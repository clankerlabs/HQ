// The channels of this HQ that are shared with another one (src/shares/routes.ts), in the Auth object. A link and a key are
// credentials, so only their hashes are kept: a link is shown to the person who makes it, a key to the HQ that accepts.
import { transition } from "@clankerlabs/common/core/lifecycle";
import { Store } from "../auth/store.ts";
import { base64url, hex, randomBytes, sha256 } from "../shared/encoding.ts";
import { row, rows } from "../shared/sql.ts";
import { shareLifecycle } from "./share-lifecycle.ts";

/** How long a link may be used. */
const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const newSecret = (): string => `hqs_${base64url(randomBytes(32))}`;

/** A shared channel as people read of it. */
export interface Share {
  readonly id: string;
  readonly board: string;
  readonly channel: string;
  /** The other company, as the person who shared the channel named it. */
  readonly partner: string;
  /** That name as its people carry it here: `alice--<peer>`. */
  readonly peer: string;
  /** May its people write, or only read? */
  readonly write: boolean;
  readonly state: "invited" | "accepted";
  readonly createdBy: string;
  /** When the link runs out (ms). */
  readonly expiresAt: number;
}
type ShareRow = {
  id: string;
  board: string;
  channel: string;
  partner: string;
  peer: string;
  can_write: number;
  state: "invited" | "accepted";
  secret_hash: string;
  created_by: string;
  expires_at: number;
};
const viewOf = (s: ShareRow): Share => ({
  id: s.id,
  board: s.board,
  channel: s.channel,
  partner: s.partner,
  peer: s.peer,
  write: s.can_write === 1,
  state: s.state,
  createdBy: s.created_by,
  expiresAt: s.expires_at,
});

export class ShareStore extends Store {
  list(board: string): Share[] {
    this.sweep(Date.now());
    return rows<ShareRow>(
      this.sql,
      "SELECT * FROM shares WHERE board = ? ORDER BY channel",
      board,
    ).map(viewOf);
  }

  /** Shares a channel: its one-time secret, or null when the channel is shared already. */
  async invite(
    asked: Pick<Share, "board" | "channel" | "partner" | "peer" | "write"> & {
      readonly createdBy: string;
    },
  ): Promise<{ readonly share: Share; readonly secret: string } | null> {
    const secret = newSecret();
    const hash = await sha256(secret);
    const now = Date.now();
    this.sweep(now);
    const [made] = rows<ShareRow>(
      this.sql,
      `INSERT INTO shares (id, board, channel, partner, peer, can_write, state, secret_hash, created_by, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (board, channel) DO NOTHING RETURNING *`,
      hex(randomBytes(8)),
      asked.board,
      asked.channel,
      asked.partner,
      asked.peer,
      asked.write ? 1 : 0,
      shareLifecycle.initial,
      hash,
      asked.createdBy,
      now + LINK_TTL_MS,
    );
    await this.host.arm(now);
    return made ? { share: viewOf(made), secret } : null;
  }

  /** Uses a link: the key that opens the channel from now on, or null when the link is used, stopped or too old. */
  async accept(
    secret: string,
  ): Promise<{ readonly share: Share; readonly key: string } | null> {
    const key = newSecret();
    const [asked, next] = [await sha256(secret), await sha256(key)];
    this.sweep(Date.now());
    const found = this.#holding(asked);
    if (!found) return null;
    const step = transition(shareLifecycle, found.state, "accept");
    if (!step.ok) return null;
    const accepted = row<ShareRow>(
      this.sql,
      "UPDATE shares SET state = ?, secret_hash = ? WHERE id = ? RETURNING *",
      step.state,
      next,
      found.id,
    );
    return { share: viewOf(accepted), key };
  }

  /** The channel a key opens, or null. */
  async opened(key: string): Promise<Share | null> {
    const found = this.#holding(await sha256(key));
    return found?.state === "accepted" ? viewOf(found) : null;
  }

  /** Ends a share, whoever ends it. False when there is none. */
  stop(board: string, id: string): boolean {
    const [found] = rows<ShareRow>(
      this.sql,
      "SELECT * FROM shares WHERE board = ? AND id = ?",
      board,
      id,
    );
    return !!found && this.#end(found, "stop");
  }

  #holding(hash: string): ShareRow | null {
    const [found] = rows<ShareRow>(
      this.sql,
      "SELECT * FROM shares WHERE secret_hash = ?",
      hash,
    );
    return found ?? null;
  }
  #end({ id, state }: ShareRow, event: "stop" | "expire"): boolean {
    if (!transition(shareLifecycle, state, event).ok) return false;
    rows(this.sql, "DELETE FROM shares WHERE id = ?", id);
    return true;
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(expires_at) AS at FROM shares WHERE state = 'invited'",
    ).at;
  }

  override sweep(now: number): void {
    for (const late of rows<ShareRow>(
      this.sql,
      "SELECT * FROM shares WHERE state = 'invited' AND expires_at <= ?",
      now,
    ))
      this.#end(late, "expire");
  }
}
