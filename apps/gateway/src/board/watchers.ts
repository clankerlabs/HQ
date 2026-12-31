// Watchers: what a registrant asked to hear about, matched against each event as the log grows, and queued for it to pull.
// A registration is one row per principal. The registrant's sync gets every event it delivers to platforms as matches of
// its `@sync` watcher.
import { createHash } from "node:crypto";
import { messageOf as errorMessage } from "@clankerlabs/common/core/values";
import type {
  BoardBinding,
  BoardEventView,
  Caller,
  Identity,
  LinkView,
  MessageView,
  RegistrationView,
} from "@vercel/board";
import type { Access, Known } from "@vercel/board/access";
import { canonical } from "@vercel/board/schemas";
import type { Feed } from "./feed.ts";
import type { FilterReader } from "./filters.ts";
import type { Log } from "./log.ts";
import type { Leased, MatchQueue, Outcome } from "./match-queue.ts";
import {
  authorOfEvent,
  eventView,
  linkedIds,
  linksOf,
  messageView,
  readableLinks,
  type Reader,
} from "./model.ts";
import { actorsIn, type People } from "./people.ts";
import { knownOf } from "./schedules.ts";
import type { Store } from "./store.ts";
import {
  badRequest,
  conflict,
  derivedId,
  forbidden,
  HttpError,
  identityOf,
  notFound,
} from "./support.ts";
import type { Tables } from "./tables.ts";
import { parseTail, type Tail } from "./tail.ts";
import type { BoardEvent, EventType, Input, Message, Output } from "./types.ts";
import type { Views } from "./views.ts";

const WATCHERS_MAX = 64;
const WATCHER_ID = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
/** The queue of a registrant's sync, and those of its inboxes, which only `inbox.ts` reads. */
const SYNC_QUEUE = "@sync";
export const INBOX_QUEUE = "@inbox:";
const PAGE = 200;
/** How long a pull waits for a write before it looks again: a lease or a wait after an error ends without one. */
const LOOK_AGAIN_MS = 1000;

/** The events no tail shows: they are about nobody's message, or a platform's own change of one. */
const UNWATCHED: ReadonlySet<EventType> = new Set([
  "actor.seen",
  "channel.created",
  "message.linked",
  "thread.synced",
]);
/** Receipts and a claim's renewals: only a `--all` tail shows them. */
const RECEIPTS: ReadonlySet<EventType> = new Set([
  "message.synced",
  "message.files_synced",
  "task.renewed",
]);
/** What a registrant's sync gets, in every channel where it may sync. */
const SYNCED: ReadonlySet<EventType> = new Set([
  "message.posted",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "labels.changed",
  "thread.synced",
]);

type SyncEntry = RegistrationView["sync"][number];
/** What a principal registered: its watchers and its sync's entries, and where the log was then. */
export interface Registration {
  readonly owner: string;
  readonly principal: Known;
  readonly url: null;
  readonly watch: RegistrationView["watch"];
  readonly sync: SyncEntry[];
  readonly hash: string;
  readonly since: number;
}
/** An event as it was matched; a sync's change of labels says what the message was before. */
type Matched = BoardEventView & { readonly before?: MessageView };
interface Match {
  readonly event: Matched;
}
interface Watcher extends Tail {
  readonly id: string;
  /** Whom its own writes are by. */
  readonly actor: string;
}

/** What a registration shows: the principal's token facts and its starting point stay on the board. */
const registrationView = ({
  owner,
  url,
  watch,
  sync,
  hash,
}: Registration): RegistrationView => ({ owner, url, watch, sync, hash });
const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;
/** What tells one registration from another: its watchers' tails, and its sync's entries. The registrant works out the same. */
function hashOf(
  watch: Registration["watch"],
  sync: readonly SyncEntry[],
): string {
  const tails = Object.entries(watch)
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([id, { tail }]) => [id, tail]);
  const entries = [...sync]
    .sort((a, b) => byCodeUnit(a.key, b.key))
    .map(({ key, platform }) => [key, platform]);
  return createHash("sha256")
    .update(
      JSON.stringify(
        entries.length > 0 ? [...tails, ["sync", entries]] : tails,
      ),
    )
    .digest("hex")
    .slice(0, 32);
}

/** Whether `access` still allows a match: its message's channel, or every channel for an event of none. Sync speaks for platform users, so it needs `sync` there. */
function isAllowed(access: Access, { event }: Match, queue: string): boolean {
  const permission = queue === SYNC_QUEUE ? "sync" : "read";
  return event.message
    ? access.can(permission, event.message.channel)
    : access.everywhere(permission);
}

const linksIn = ({ message, payload }: Matched): LinkView[] => [
  ...(message?.links ?? []),
  ...("links" in payload ? (payload.links ?? []) : []),
];
/** Links kept as they were shown, as their messages' places in the log again. */
const placed = (links: readonly LinkView[]) =>
  links.map((link) => ({
    ...link,
    message: link.message === null ? null : Number(link.message),
  }));
/** A match's event as its puller may see it now: a link to a message it cannot read shows as one it cannot. */
function shownTo(reader: Reader, event: Matched): BoardEventView {
  const relinked = <T extends { readonly links: readonly LinkView[] }>(
    from: T,
  ): T => ({ ...from, links: readableLinks(placed(from.links), reader) });
  const { message, before, payload } = event;
  return {
    ...event,
    ...(message ? { message: relinked(message) } : {}),
    ...(before ? { before: relinked(before) } : {}),
    ...("links" in payload && payload.links
      ? { payload: relinked({ ...payload, links: payload.links }) }
      : {}),
  } as BoardEventView;
}

/** Refuses a caller narrowed with `x-board-can` (a sandboxed agent, say): its principal's watchers are its project's to register and run. */
function registrantOf(caller: Caller): Identity["principal"] {
  const { principal } = identityOf(caller);
  if (principal.scope !== undefined)
    throw forbidden(
      "this token is narrowed with x-board-can: registering and running watchers is its project's job",
    );
  return principal;
}

interface Parts {
  readonly store: Store;
  readonly now: () => number;
  readonly tables: Tables;
  readonly log: Log;
  readonly people: People;
  readonly views: Views;
  readonly filters: FilterReader;
  readonly feed: Feed;
  readonly queue: MatchQueue;
  readonly binding: () => BoardBinding;
}

export function createWatchers({
  store,
  now,
  tables,
  log,
  people,
  views,
  filters,
  feed,
  queue,
  binding,
}: Parts) {
  const registrations = (): Registration[] =>
    store.documents<Registration>(
      "select data from board_registrations order by owner",
    );
  const registrationOf = (owner: string): Registration | null =>
    store.document<Registration>(
      "select data from board_registrations where owner = ?",
      owner,
    );

  /** Each registration's watchers, parsed once for as long as it stays the same. */
  const parsed = new Map<
    string,
    { readonly hash: string; readonly watchers: readonly Watcher[] }
  >();
  function watchersOf({
    owner,
    hash,
    watch,
  }: Registration): readonly Watcher[] {
    const kept = parsed.get(owner);
    if (kept?.hash === hash) return kept.watchers;
    const watchers = Object.entries(watch).flatMap(([id, { tail }]) => {
      try {
        return [
          { id, actor: `${owner}+${id.toLowerCase()}`, ...parseTail(id, tail) },
        ];
      } catch (e) {
        console.warn(
          `[board] skipping a watcher ${owner} registered: ${errorMessage(e)}`,
        );
        return [];
      }
    });
    parsed.set(owner, { hash, watchers });
    return watchers;
  }

  // ---- matching --------------------------------------------------------------------------------

  /** Queues an event for each watcher of a registration that it matches, and for its sync. */
  function dispatch(
    event: BoardEvent,
    registration: Registration,
    access: Access,
  ): void {
    const { owner } = registration;
    const { before, after } = feed.around(event);
    const thread = "thread" in event.payload ? event.payload.thread : null;
    const message: Message | null | undefined =
      event.type === "thread.synced"
        ? tables.byEventId(event.payload.thread)
        : (after ?? before);
    if (!message || thread === null) return;
    const by = authorOfEvent(event);
    const add = (
      id: string,
      shown: Message | undefined,
      extra: (reader: Reader) => object = () => ({}),
    ): void => {
      const messages = [shown, before].filter((one) => one !== undefined);
      const reader = views.readerOf(
        access,
        linkedIds([
          ...messages.flatMap(({ links }) => links),
          ...linksOf(event),
        ]),
      );
      const actors = people.mapOf([by ?? "", ...actorsIn(messages)]);
      queue.add(
        owner,
        id,
        thread,
        derivedId("board-watch", `@${owner}/${id}`, event.id),
        {
          event: {
            ...eventView(event, shown, actors, reader),
            ...extra(reader),
          },
        },
      );
    };
    if (!UNWATCHED.has(event.type) && access.readable(message.channel)) {
      const isScheduled =
        event.type === "message.posted" && event.payload.schedule !== undefined;
      for (const { id, actor, all, hasCriteria, filters: wanted } of watchersOf(
        registration,
      )) {
        // What a watcher wrote itself is no news to it, but for what it had sent later.
        if (
          (by === actor && !isScheduled) ||
          (RECEIPTS.has(event.type) && !all)
        )
          continue;
        const matches = filters.matcher(
          wanted,
          { me: null, access },
          event.index,
        );
        if (!hasCriteria || matches(before) || matches(after)) add(id, after);
      }
    }
    if (
      SYNCED.has(event.type) &&
      registration.sync.length > 0 &&
      access.can("sync", message.channel)
    ) {
      const wasLabelled = event.type === "labels.changed" ? before : undefined;
      add(SYNC_QUEUE, message, (reader) =>
        wasLabelled
          ? {
              before: messageView(
                wasLabelled,
                people.mapOf(actorsIn([wasLabelled])),
                reader,
              ),
            }
          : {},
      );
    }
  }
  /** Matches the events that landed since the last run, a page at a time. */
  async function matchNew(): Promise<void> {
    for (;;) {
      const seen = Number(store.meta("dispatched") ?? 0);
      const head = tables.position();
      if (seen >= head) return;
      const access = new Map<string, Access>();
      for (const { owner, principal } of registrations()) {
        const allowed = await binding().accessNow(principal);
        if (allowed) access.set(owner, allowed);
      }
      const upTo = access.size === 0 ? head : Math.min(head, seen + PAGE);
      store.transaction(() => {
        // Read again: a registration may have changed while the board was asked what each may do.
        const current = access.size === 0 ? [] : registrations();
        for (const event of current.length > 0
          ? log.between(seen + 1, upTo)
          : []) {
          for (const registration of current) {
            const allowed = access.get(registration.owner);
            if (allowed && event.index > registration.since)
              dispatch(event, registration, allowed);
          }
        }
        store.setMeta("dispatched", upTo);
      });
      log.wake();
    }
  }
  /** The run under way, and the one after it, which will see every write made until it starts. */
  let running: Promise<void> = Promise.resolve();
  let next: Promise<void> | null = null;
  /** Matches what landed, and answers once a run that saw the log as it is now has finished. */
  function kick(): Promise<void> {
    next ??= running.then(async () => {
      next = null;
      try {
        await matchNew();
      } catch (e) {
        console.warn(
          `[board] matching watchers failed, and will be tried again: ${errorMessage(e)}`,
        );
      }
    });
    running = next;
    return next;
  }

  const ownEntry = (key: string): boolean =>
    binding().sync.some((own) => own.key === key);

  return {
    kick,
    registrations,
    registrationOf,
    /** The registrations a caller may see: its own, or all of them with `manage` everywhere. */
    list(caller: Caller): Output<"watchers"> {
      const { id, access } = identityOf(caller).principal;
      return {
        watchers: registrations()
          .filter(({ owner }) => owner === id || access.everywhere("manage"))
          .map(registrationView),
      };
    },
    /** Replaces the caller's registration. The same one again changes nothing, unless the caller's token facts changed: those decide what it may read. */
    async register(
      caller: Caller,
      { watch, sync = [], path, url }: Input<"register">,
    ): Promise<RegistrationView> {
      if (path)
        throw new HttpError(
          501,
          "no_wake_by_path",
          "this board wakes nothing: register no path, and pull your matches",
        );
      if (url)
        throw new HttpError(
          501,
          "no_wake_by_url",
          "this board wakes nothing: register no url, and pull your matches",
        );
      const { access, id: owner, ...rest } = registrantOf(caller);
      const principal = knownOf({ id: owner, ...rest });
      if (!access.anywhere("read"))
        throw forbidden(
          "this token can't read anywhere, so a watcher it registers would see nothing",
        );
      if (sync.length > 0 && !access.anywhere("sync"))
        throw forbidden(
          "this token can't register a sync: it needs sync somewhere",
        );
      // A sync key names one registrant's sync: another's receipts for its targets would be forgeries.
      const taken = new Set(
        registrations()
          .filter((other) => other.owner !== owner)
          .flatMap((other) => other.sync.map(({ key }) => key)),
      );
      for (const { key } of sync) {
        if (ownEntry(key))
          throw conflict(
            "sync_key_taken",
            `this board's own sync has sync entry ${key}: give yours another key`,
          );
        if (taken.has(key))
          throw conflict(
            "sync_key_taken",
            `another registrant's sync has sync entry ${key}: give yours another key`,
          );
      }
      const watchers = Object.entries(watch);
      if (watchers.length > WATCHERS_MAX)
        throw badRequest(
          `a registration holds at most ${WATCHERS_MAX} watchers`,
          "too_many_watchers",
        );
      for (const [id, { tail }] of watchers) {
        if (!WATCHER_ID.test(id))
          throw badRequest(
            `watch ${id}: a watcher's id is a letter, then up to 31 letters, numbers and -`,
            "bad_watcher",
          );
        try {
          parseTail(id, tail);
        } catch (e) {
          throw badRequest(errorMessage(e), "bad_watcher");
        }
      }
      // What landed before the registration is the earlier registration's: settle its matches first.
      await kick();
      const hash = hashOf(watch, sync);
      const current = registrationOf(owner);
      if (
        current?.hash === hash &&
        canonical(current.principal) === canonical(principal)
      )
        return registrationView(current);
      const registration: Registration = {
        owner,
        principal,
        url: null,
        watch,
        sync,
        hash,
        since: tables.position(),
      };
      store.rows(
        "insert into board_registrations (owner, data) values (?, ?) on conflict (owner) do update set data = excluded.data",
        owner,
        JSON.stringify(registration),
      );
      return registrationView(registration);
    },
    /** The matches the caller may run now, leased to this pull; with `wait`, once there are some. */
    async matches(
      caller: Caller,
      { limit = 10, wait = 0 }: Input<"matches">,
      signal: AbortSignal,
    ): Promise<Output<"matches">> {
      const { id: owner, access } = registrantOf(caller);
      if (!registrationOf(owner))
        throw notFound(
          "this token has no watchers registered here",
          "no_registration",
        );
      const deadline = now() + wait * 1000;
      for (;;) {
        await kick();
        const pulled = queue.pull<Match>(owner, {
          limit,
          reads: (name) => !name.startsWith(INBOX_QUEUE),
          allows: (match, name) => isAllowed(access, match, name),
        });
        const left = deadline - now();
        if (pulled.length > 0 || left <= 0 || signal.aborted)
          return { matches: pulled.map((match) => matchView(match, access)) };
        await log.untilWrite(Math.min(left, LOOK_AGAIN_MS), signal);
      }
    },
    /** Says how a pulled match went. */
    settle(caller: Caller, id: string, outcome: Outcome): void {
      const settled = queue.settle(registrantOf(caller).id, id, outcome);
      if (settled === "gone")
        throw notFound(`no match ${id} is waiting for this token`, "no_match");
      if (settled === "stale")
        throw conflict(
          "stale_lease",
          "that lease ran out, and the match was pulled again",
        );
    },
  };

  function matchView(
    { id, queue: watcher, thread, lease, attempt, data }: Leased<Match>,
    access: Access,
  ): Output<"matches">["matches"][number] {
    const reader = views.readerOf(
      access,
      linkedIds(placed(linksIn(data.event))),
    );
    return {
      id,
      watcher,
      thread,
      lease,
      attempt,
      event: shownTo(reader, data.event),
    };
  }
}
export type Watchers = ReturnType<typeof createWatchers>;
