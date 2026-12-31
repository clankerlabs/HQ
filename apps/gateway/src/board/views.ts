// What a reader is shown of the board's messages: who wrote each, and of what it links to only what they may read.
import type { MessageView, ThreadSummaryView } from "@vercel/board";
import type { Access } from "@vercel/board/access";
import { linkedIds, messageView, type Reader } from "./model.ts";
import { actorsIn, type People } from "./people.ts";
import type { Store } from "./store.ts";
import type { Message, ThreadSummary } from "./types.ts";

export function createViews({
  store,
  people,
}: {
  readonly store: Store;
  readonly people: People;
}) {
  /** The reader with `access`, for views that link to the messages `linked`. */
  function readerOf(access: Access, linked: Iterable<number>): Reader {
    if (access.readsAll) return { access, channelOf: () => undefined };
    const channelOf = (id: number): string | undefined =>
      store.first<{ channel: string }>(
        "select channel from board_messages where id = ?",
        id,
      )?.channel;
    const channels = new Map(
      [...new Set(linked)].map((id) => [id, channelOf(id)]),
    );
    return { access, channelOf: (id) => channels.get(id) };
  }
  /** `messages` as somebody with `access` sees them. */
  function all(access: Access, messages: readonly Message[]): MessageView[] {
    const reader = readerOf(
      access,
      messages.flatMap((message) => linkedIds(message.links)),
    );
    const actors = people.mapOf(actorsIn(messages));
    return messages.map((message) => messageView(message, actors, reader));
  }
  const one = (access: Access, message: Message): MessageView =>
    messageView(
      message,
      people.mapOf(actorsIn([message])),
      readerOf(access, linkedIds(message.links)),
    );
  /** Threads at a glance, as somebody with `access` sees them. */
  function summaries(
    access: Access,
    threads: readonly ThreadSummary[],
  ): ThreadSummaryView[] {
    const views = new Map(
      all(
        access,
        threads.flatMap(({ root, last }) => (last ? [root, last] : [root])),
      ).map((view) => [Number(view.id), view]),
    );
    return threads.flatMap(({ root, replies, last }) => {
      const message = views.get(root.id);
      return message
        ? [{ message, replies, last: (last && views.get(last.id)) ?? null }]
        : [];
    });
  }
  return { readerOf, one, all, summaries };
}
export type Views = ReturnType<typeof createViews>;
