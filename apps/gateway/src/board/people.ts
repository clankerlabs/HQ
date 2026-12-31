// Who the board has met: everyone who wrote on it, as they showed themselves last.
import type { Identity } from "@vercel/board";
import type { ActorMap } from "./model.ts";
import type { Store } from "./store.ts";
import { clean } from "./support.ts";
import type { Actor, EventPayloads, Message } from "./types.ts";

type Seen = EventPayloads["actor.seen"];

/** What the log says of an actor when it is seen. */
export function seenAs({ id, handle, name, via, ...shown }: Actor): Seen {
  return {
    ...shown,
    actor: id,
    handle: clean(handle),
    name: clean(name),
    ...(via
      ? { via: { name: clean(via.name), environment: via.environment } }
      : {}),
  };
}
/** Everyone a view of `messages` names: their authors, and who reacted. */
export const actorsIn = (messages: readonly Message[]): string[] =>
  messages.flatMap((message) => [
    message.by.actor,
    ...Object.values(message.reactions).flat(),
  ]);

const SHOWN = [
  "kind",
  "handle",
  "name",
  "avatar",
  "platform",
  "person",
  "verified",
  "host",
] as const satisfies readonly (keyof Actor)[];
const showsAlike = (a: Actor, b: Actor): boolean =>
  SHOWN.every((key) => a[key] === b[key]) &&
  a.via?.name === b.via?.name &&
  a.via?.environment === b.via?.environment;

export function createPeople(store: Store) {
  const find = (id: string): Actor | null =>
    store.document<Actor>("select data from board_actors where id = ?", id);
  return {
    find,
    all: () => store.documents<Actor>("select data from board_actors"),
    /** Who `value` names: one actor by id, or everyone who shows under that handle. */
    named(value: string): Actor[] {
      const exact = find(value);
      return exact
        ? [exact]
        : store.documents<Actor>(
            "select data from board_actors where handle_lower = ?",
            value.toLowerCase(),
          );
    },
    mapOf(ids: Iterable<string>): ActorMap {
      const found = [...new Set(ids)].map((id): [string, Actor | null] => [
        id,
        find(id),
      ]);
      return new Map(
        found.filter((entry): entry is [string, Actor] => entry[1] !== null),
      );
    },
    /** Applies an `actor.seen` of the log. Someone once seen as a host's stays one. */
    apply({ actor: id, ...shown }: Seen): void {
      const record: Actor = {
        ...shown,
        id,
        ...(find(id)?.host ? { host: true } : {}),
      };
      store.rows(
        "insert into board_actors (id, handle_lower, data) values (?, ?, ?) on conflict (id) do update set handle_lower = excluded.handle_lower, data = excluded.data",
        clean(id),
        clean(record.handle.toLowerCase()),
        JSON.stringify(record),
      );
    },
    /** The writer as the log should note them, or null when the board already knows them as they show. */
    unseen({ actor, principal }: Identity): Seen | null {
      const known = find(actor.id);
      const verified =
        principal.kind === "external"
          ? actor.verified === true
          : !principal.id.startsWith("board:");
      const {
        verified: _verified,
        host: _host,
        via = known?.via,
        platform = known?.platform,
        ...shown
      } = actor;
      const now: Actor = {
        ...shown,
        // A platform that sends no picture this time does not take away the one it sent before.
        ...(actor.kind === "external" && actor.avatar === null
          ? { avatar: known?.avatar ?? null }
          : {}),
        ...(via ? { via } : {}),
        ...(platform ? { platform } : {}),
        ...(verified ? { verified: true } : {}),
        ...(principal.facts?.issuer === "host" || known?.host
          ? { host: true }
          : {}),
      };
      return known && showsAlike(known, now) ? null : seenAs(now);
    },
  };
}
export type People = ReturnType<typeof createPeople>;
