// Who has a review open at this moment, and which of its files they read. It is kept on their sockets alone and never
// stored: a person is there while their page says so, and it goes with the socket.
//
//   {type: "reading", review, path}   from a person's page: the file they look at (path null: none yet; review null: they left)
//   review.readers   {review, readers: [{login, path}]}   to everyone who has the review open, when that changes
//
// A socket whose network went away can stay open for a while, so a page that has not pinged for `QUIET_MS` no longer counts.
import { Refused } from "../shared/http.ts";
import type { JsonObject } from "../shared/json.ts";
import { bad, REVIEW_MAX, reviewerOf } from "./review-input.ts";

/** A page pings every 25 seconds (apps/client/src/api/socket.ts). */
const QUIET_MS = 60_000;

interface Reading {
  readonly review: string;
  readonly path: string | null;
  /** When its page was last heard. */
  readonly at: number;
}
/** What a socket is bound to: who it acts as, whether its token said so, and the review its person reads. */
export interface Attachment {
  readonly agent: string;
  readonly login: string | null;
  readonly reading?: Reading;
}

const boundTo = (socket: WebSocket): Attachment =>
  socket.deserializeAttachment() as Attachment;

export class Readers {
  readonly #sockets: () => readonly WebSocket[];
  constructor(sockets: () => readonly WebSocket[]) {
    this.#sockets = sockets;
  }

  /** A page says what its person reads. `exists` tells a review of this workspace from a made-up id. */
  read(
    socket: WebSocket,
    { review, path = null }: JsonObject,
    exists: (review: string) => boolean,
  ): void {
    if (review === null) return this.leave(socket);
    const bound = boundTo(socket);
    if (reviewerOf(bound.agent)?.label !== null)
      throw new Refused(403, "person_only", "a review's readers are people");
    if (typeof review !== "string" || !exists(review))
      throw new Refused(404, "not_found", "no such review");
    if (
      path !== null &&
      (typeof path !== "string" || path.length > REVIEW_MAX.path)
    )
      throw bad("bad_path", "path is a file of the review, or null");
    const before = bound.reading;
    this.#bind(socket, { review, path, at: Date.now() });
    if (before && before.review !== review) this.#announce(before.review);
    if (before?.review !== review || before.path !== path)
      this.#announce(review);
  }

  /** The page was heard again; whoever reads the same review and went quiet is taken off it. */
  hear(socket: WebSocket): void {
    const { reading } = boundTo(socket);
    if (!reading) return;
    const now = Date.now();
    this.#bind(socket, { ...reading, at: now });
    const quiet = this.#of(reading.review).filter(
      (s) => now - (boundTo(s).reading?.at ?? 0) > QUIET_MS,
    );
    for (const s of quiet) this.#bind(s);
    if (quiet.length) this.#announce(reading.review);
  }

  leave(socket: WebSocket): void {
    const { reading } = boundTo(socket);
    if (!reading) return;
    this.#bind(socket);
    this.#announce(reading.review);
  }

  /** Tells everyone who has the review open, and keeps nothing. */
  tell(review: string, type: string, data: object): void {
    const message = JSON.stringify({
      kind: "event",
      event: { seq: null, ts: Date.now(), type, data: { review, ...data } },
    });
    for (const socket of this.#of(review)) {
      try {
        socket.send(message);
      } catch {
        // A closed socket hears nothing.
      }
    }
  }

  #bind(socket: WebSocket, reading?: Reading): void {
    const { agent, login } = boundTo(socket);
    socket.serializeAttachment({
      agent,
      login,
      ...(reading ? { reading } : {}),
    } satisfies Attachment);
  }

  #of(review: string): WebSocket[] {
    return this.#sockets().filter((s) => boundTo(s).reading?.review === review);
  }

  /** A person with two pages open is there once, at the file of the page heard last. */
  #announce(review: string): void {
    const people = new Map<string, Reading>();
    for (const socket of this.#of(review)) {
      const { agent, reading } = boundTo(socket);
      if (reading && reading.at >= (people.get(agent)?.at ?? 0))
        people.set(agent, reading);
    }
    this.tell(review, "review.readers", {
      readers: [...people].map(([login, { path }]) => ({ login, path })),
    });
  }
}
