// A sync's inbox: the platform events it pushed, kept to be read back, and queued for the sync itself to pull one platform
// thread at a time and in order.
import type { Caller } from "@vercel/board";
import {
  conflict,
  badRequest,
  clean,
  derivedId,
  notFound,
  ownSync,
} from "./support.ts";
import type { MatchQueue } from "./match-queue.ts";
import type { Store } from "./store.ts";
import { syncIdentity } from "./sync.ts";
import type { Input, Output } from "./types.ts";
import { INBOX_QUEUE } from "./watchers.ts";

const EVENT_ID_MAX = 300;
/** How many events one registrant's sync keeps in its inbox: the oldest go first. */
const EVENTS_MAX = 5000;

type Item = Pick<Output<"inboxNext">["items"][number], "event" | "raw">;
interface Queued {
  readonly item: Item;
}

export function createInbox({
  store,
  now,
  queue,
}: {
  readonly store: Store;
  readonly now: () => number;
  readonly queue: MatchQueue;
}) {
  /** Keeps an event, once by its platform's id. Says whether it is new. */
  function keep(
    owner: string,
    key: string,
    id: string,
    channel: string,
    item: Item,
  ): boolean {
    if (
      store.first(
        "select 1 as found from board_inbox where owner = ? and sync = ? and event_id = ?",
        owner,
        key,
        clean(id),
      )
    )
      return false;
    store.rows(
      "insert into board_inbox (owner, sync, event_id, channel, data, created_at) values (?, ?, ?, ?, ?, ?)",
      owner,
      key,
      clean(id),
      clean(channel),
      JSON.stringify(item),
      now(),
    );
    store.rows(
      "delete from board_inbox where owner = ? and sync = ? and id in (select id from board_inbox where owner = ? and sync = ? order by id desc limit -1 offset ?)",
      owner,
      key,
      owner,
      key,
      EVENTS_MAX,
    );
    return true;
  }
  return {
    push(
      caller: Caller,
      { key, events }: Input<"inboxPush">,
    ): Output<"inboxPush"> {
      const { principal } = syncIdentity(caller, "push to an inbox", true);
      for (const { id, event } of events) {
        if (id.length > EVENT_ID_MAX)
          throw badRequest(
            `an inbox event ID is ${EVENT_ID_MAX} characters at most, got ${id.length}`,
          );
        const outside = [
          event.channel,
          event.thread,
          "subthread" in event ? event.subthread : null,
        ].find(
          (location) => location !== null && !location.startsWith(`${key}:`),
        );
        if (outside)
          throw badRequest(
            `an inbox's platform locations belong to its sync key: ${outside} isn't ${key}'s`,
          );
      }
      const isOwn = ownSync(caller);
      const owner = isOwn ? "" : principal.id;
      store.transaction(() => {
        for (const { id, event, raw } of events) {
          const item = { event, raw };
          if (keep(owner, key, id, event.channel, item) && !isOwn)
            queue.add(
              owner,
              INBOX_QUEUE + key,
              event.thread,
              derivedId("board-inbox", owner, key, id),
              { item },
            );
        }
      });
      return { ok: true };
    },
    next(
      caller: Caller,
      { key, limit = 10 }: Input<"inboxNext">,
    ): Output<"inboxNext"> {
      if (ownSync(caller)) return { items: [] };
      const { principal } = syncIdentity(caller, "pull from an inbox", true);
      const pulled = queue.pull<Queued>(principal.id, {
        limit,
        reads: (name) => name === INBOX_QUEUE + key,
        allows: () => true,
      });
      return {
        items: pulled.map(({ id, thread, lease, attempt, data: { item } }) => ({
          id,
          key,
          thread,
          lease,
          attempt,
          ...item,
        })),
      };
    },
    settle(
      caller: Caller,
      { id, lease, error }: Input<"inboxAck">,
    ): Output<"inboxAck"> {
      const { principal } = syncIdentity(caller, "ack an inbox event", true);
      const settled = queue.settle(principal.id, id, { lease, error });
      if (settled === "gone")
        throw notFound(
          `no inbox event ${id} is waiting for this token`,
          "no_item",
        );
      if (settled === "stale")
        throw conflict(
          "stale_lease",
          "that lease ran out, and the event was pulled again",
        );
      return { ok: true };
    },
    /** The newest events a sync pushed: its own, or everyone's for one that may sync everywhere. */
    list(
      caller: Caller,
      { key, channel, limit = 50 }: Input<"inbox">,
    ): Output<"inbox"> {
      const { principal } = syncIdentity(caller, "read an inbox", true);
      const rows = store.rows<{
        id: string;
        channel: string;
        data: string;
        createdAt: number;
      }>(
        `select event_id as id, channel, data, created_at as createdAt from board_inbox
         where sync = ? and (? or owner = ?) and (? is null or channel = ?) order by board_inbox.id desc limit ?`,
        key,
        principal.access.everywhere("sync") ? 1 : 0,
        principal.id,
        channel ?? null,
        channel ?? null,
        limit,
      );
      return {
        events: rows.map(({ id, channel, data, createdAt }) => ({
          ...(JSON.parse(data) as Item),
          id,
          channel,
          createdAt: new Date(createdAt).toISOString(),
          sync: key,
        })),
      };
    },
  };
}
