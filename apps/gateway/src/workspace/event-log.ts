// The workspace's log: what agents did and changed, repositories and reviews. Agents and the app follow it, by asking for
// what came after a position (held until something does) or on a socket.
import { parseJson } from "../shared/json.ts";
import { row, rows } from "../shared/sql.ts";

const PAGE = 200;
/** What the feed (`GET /activity`) is made of. */
const FEED_TYPES: readonly string[] = [
  "agent.activity",
  "agent.state",
  "agent.joined",
  "agent.left",
  "head",
  "repo.added",
  "repo.removed",
  "review.opened",
  "review.revised",
  "review.commented",
  "review.state",
];

export interface WorkspaceEvent {
  readonly seq: number;
  /** When it happened (ms). */
  readonly ts: number;
  readonly type: string;
  readonly data: unknown;
}
type EventRow = { seq: number; ts: number; type: string; data: string };
const eventOf = (e: EventRow): WorkspaceEvent => ({
  seq: e.seq,
  ts: e.ts,
  type: e.type,
  data: parseJson(e.data),
});

/** Which part of the feed is asked for, newest first. */
export interface FeedQuery {
  readonly before: number;
  readonly limit: number;
  /** Null for every type. */
  readonly types: readonly string[] | null;
  /** One run's own events: the steps a conversation folds under its answer. */
  readonly run: string | null;
  /** What one person (lower case) and their agents did. */
  readonly by: string | null;
}

export class EventLog {
  readonly #sql: SqlStorage;
  readonly #sockets: () => readonly WebSocket[];
  /** The requests that wait for the next event. */
  #waiting: (() => void)[] = [];

  constructor(sql: SqlStorage, sockets: () => readonly WebSocket[]) {
    this.#sql = sql;
    this.#sockets = sockets;
  }

  /** Appends an event, and tells everyone who follows. */
  emit(type: string, data: object): void {
    const ts = Date.now();
    const { seq } = row<{ seq: number }>(
      this.#sql,
      "INSERT INTO events (ts, type, data) VALUES (?, ?, ?) RETURNING seq",
      ts,
      type,
      JSON.stringify(data),
    );
    const message = JSON.stringify({
      kind: "event",
      event: { seq, ts, type, data },
    });
    for (const socket of this.#sockets()) {
      try {
        socket.send(message);
      } catch {
        // A closed socket hears nothing.
      }
    }
    for (const wake of this.#waiting.splice(0)) wake();
  }

  /** The position of the newest event, 0 when there is none. */
  latest(): number {
    return row<{ seq: number }>(
      this.#sql,
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM events",
    ).seq;
  }

  /** What came after `since`, waiting up to `waitMs` for something to. */
  async after(
    since: number,
    types: readonly string[],
    waitMs: number,
  ): Promise<WorkspaceEvent[]> {
    const read = (): WorkspaceEvent[] =>
      rows<EventRow>(
        this.#sql,
        "SELECT seq, ts, type, data FROM events WHERE seq > ? AND audience IS NULL ORDER BY seq LIMIT ?",
        since,
        PAGE,
      )
        .map(eventOf)
        .filter((e) => !types.length || types.includes(e.type));
    const found = read();
    if (found.length || waitMs <= 0) return found;
    await this.#next(waitMs);
    return read();
  }

  async #next(waitMs: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#waiting.push(resolve);
    const timer = setTimeout(resolve, waitMs);
    await promise;
    clearTimeout(timer);
    this.#waiting = this.#waiting.filter((w) => w !== resolve);
  }

  feed({ before, limit, types, run, by }: FeedQuery): {
    events: WorkspaceEvent[];
    more: boolean;
  } {
    const wanted = FEED_TYPES.filter((t) => !types || types.includes(t));
    const found = rows<EventRow>(
      this.#sql,
      `SELECT seq, ts, type, data FROM (
         SELECT *, lower(coalesce(json_extract(data, '$.agent'), json_extract(data, '$.author_agent'), json_extract(data, '$.by'), json_extract(data, '$.author'), '')) AS doer
           FROM events WHERE seq < ?1 AND audience IS NULL AND type IN (SELECT value FROM json_each(?2)))
        WHERE (?3 IS NULL OR json_extract(data, '$.run') = ?3) AND (?4 IS NULL OR doer = ?4 OR doer LIKE ?4 || '.%')
        ORDER BY seq DESC LIMIT ?5`,
      before,
      JSON.stringify(wanted),
      run,
      by,
      limit + 1,
    );
    return {
      events: found.slice(0, limit).map(eventOf),
      more: found.length > limit,
    };
  }

  /** When a repository's head moved, since `since` (ms). */
  headMoves(since: number): number[] {
    return rows<{ ts: number }>(
      this.#sql,
      "SELECT ts FROM events WHERE type = 'head' AND ts >= ?",
      since,
    ).map((e) => e.ts);
  }

  /** Was `sha` this repository's head since it was last added or reconfigured? */
  wasHead(repo: string, sha: string): boolean {
    return (
      rows(
        this.#sql,
        `SELECT 1 AS found FROM events WHERE type = 'head' AND json_extract(data, '$.repo') = ?1 AND json_extract(data, '$.sha') = ?2
            AND seq > (SELECT COALESCE(MAX(seq), 0) FROM events WHERE type IN ('repo.added', 'repo.updated') AND json_extract(data, '$.name') = ?1) LIMIT 1`,
        repo,
        sha,
      ).length > 0
    );
  }
}
