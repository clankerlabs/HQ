// A board's sync with the platforms: what a sync brings in as their users, the receipts of what it delivered there, and the
// lookups between the two, over the records `sync-records.ts` keeps.
import type {
  BoardBinding,
  Caller,
  Discovery,
  Identity,
  MessageView,
  ThreadView,
} from "@vercel/board";
import {
  type Access,
  FULL_ACCESS,
  type Permission,
} from "@vercel/board/access";
import {
  authenticates,
  type ExternalAuthor,
  externalIdentity,
  importedId,
  shownName,
} from "./external.ts";
import type { Files } from "./files.ts";
import type { Log } from "./log.ts";
import { indexOf, own, ref, replaceMentions } from "./model.ts";
import type { People } from "./people.ts";
import type { Store } from "./store.ts";
import {
  badRequest,
  conflict,
  derivedId,
  forbidden,
  HttpError,
  identityOf,
  notFound,
  ownSync,
} from "./support.ts";
import type { SyncRecords } from "./sync-records.ts";
import type { Tables } from "./tables.ts";
import { FILES_MAX, TEXT_MAX } from "./text-limits.ts";
import type {
  Input,
  Link,
  Message,
  NewEvent,
  Origin,
  Output,
  TargetKind,
} from "./types.ts";
import type { Watchers } from "./watchers.ts";
import { type Authorized, messageNotFound, type Writes } from "./writes.ts";

type Principal = Identity["principal"];
type Entry = Discovery["sync"][number];
type Import = Input<"syncImport">;
type Imported<Op extends Import["op"]> = Extract<Import, { op: Op }>;
type SentLinks = NonNullable<Imported<"post">["links"]>;
type Receipt = Input<"syncReceipt">;

/** Refuses a caller narrowed with `x-board-can` what its principal's sync does: a platform thread it claimed for a channel in its scope would bring that sync's later events there. */
function checkNotNarrowed({ scope }: Principal, what: string): void {
  if (scope !== undefined)
    throw forbidden(
      `this token is narrowed with x-board-can, so it can't ${what}: that's its project's sync's job`,
    );
}
/** The caller, when it may sync somewhere. `keepsRecords`: what it does is an integration's own. */
export function syncIdentity(
  caller: Caller,
  what: string,
  keepsRecords = false,
): Identity {
  const identity = identityOf(caller);
  if (!identity.principal.access.anywhere("sync"))
    throw forbidden(`this token can't ${what}: it needs sync`);
  if (keepsRecords) checkNotNarrowed(identity.principal, what);
  return identity;
}
const alreadySynced = (what: string, as: string): HttpError =>
  conflict("already_synced", `${what} is already ${as}`);
const notSyncedHere = (key: string): HttpError =>
  forbidden(
    `this token doesn't sync ${key} here: its board registers its sync entries`,
  );
/** The sync key a platform location belongs to. */
const keyOf = (target: string): string => target.slice(0, target.indexOf(":"));

interface Parts {
  readonly store: Store;
  readonly tables: Tables;
  readonly people: People;
  readonly files: Files;
  readonly log: Log;
  readonly records: SyncRecords;
  readonly writes: Writes;
  readonly watchers: Watchers;
  readonly binding: () => BoardBinding;
  /** A thread as the caller sees it. */
  readonly threadView: (identity: Identity, id: number) => ThreadView;
  readonly write: <T>(work: () => T) => T;
}

export function createSync({
  store,
  tables,
  people,
  files,
  log,
  records,
  writes,
  watchers,
  binding,
  threadView,
  write,
}: Parts) {
  // ---- who may ---------------------------------------------------------------------------------

  const ownEntries = (): readonly Entry[] => binding().sync;
  const isOwnKey = (key: string): boolean =>
    ownEntries().some((entry) => entry.key === key);
  /** The entries a caller imports through: this board's own sync's, or what a sync elsewhere registered, but for a key the board's own sync has since taken. */
  const entriesOf = (caller: Caller, principal: string): readonly Entry[] =>
    ownSync(caller)
      ? ownEntries()
      : (watchers.registrationOf(principal)?.sync ?? []).filter(
          ({ key }) => !isOwnKey(key),
        );
  function checkSyncs(caller: Caller, principal: string, key: string): void {
    if (!entriesOf(caller, principal).some((entry) => entry.key === key))
      throw notSyncedHere(key);
  }
  /** Whether an id is someone the board signs in: a registered principal and its agents, or any actor that is not a platform user. */
  function isSignedIn(id: string): boolean {
    const [principal = id] = id.split("+", 1);
    if (
      authenticates(id) ||
      watchers.registrationOf(id) ||
      watchers.registrationOf(principal)
    )
      return true;
    return [id, principal].some((known) => {
      const actor = people.find(known);
      return (
        actor !== null && (actor.kind !== "external" || actor.host === true)
      );
    });
  }
  /**
   * Whom a caller writes as: a platform user, never anyone the board signs in, named under a key it
   * syncs (`from`, when it says which). An import's author, and who its text mentions.
   */
  function speakAs(
    caller: Caller,
    principal: Principal,
    user: ExternalAuthor,
    from: string | null,
  ): Identity {
    if (isSignedIn(user.id))
      throw forbidden(
        `${user.id} is someone this board signs in, not a platform user: sync can't write as them`,
      );
    if (from !== null) checkSyncs(caller, principal.id, from);
    const entries = entriesOf(caller, principal.id).filter(
      ({ key }) => from === null || key === from,
    );
    const entry = entries.find(({ key }) => user.id.startsWith(`${key}:`));
    if (!entry)
      throw forbidden(
        `${user.id} isn't a user of ${entries.map(({ key }) => key).join(" or ") || "a sync key this token has"}: their ID starts with its key`,
      );
    return externalIdentity(
      user,
      ownSync(caller) ? null : principal,
      entry.platform,
    );
  }

  // ---- what an import may claim ----------------------------------------------------------------

  /**
   * Refuses a platform origin an import cannot have. Sync's records map each platform thread and
   * message to one board thread and message, board-wide, so taking one over would send what the
   * platform says there to another channel.
   */
  function checkOrigin(
    { channel, thread, subthread, message }: Origin,
    from: string | null,
    target: Message | null,
  ): void {
    if (from === null)
      throw badRequest(
        "an import with an origin names the sync key it came through: pass `from`",
      );
    const outside = [channel, thread, subthread].find(
      (location) => location && !location.startsWith(`${from}:`),
    );
    if (outside)
      throw badRequest(
        `an import's platform locations belong to its sync key: ${outside} isn't ${from}'s`,
      );
    if (subthread !== null && !subthread.startsWith(`${thread}:`))
      throw badRequest(
        `an import's subthread is in its thread: ${subthread} isn't in ${thread}`,
      );
    const owner = records.ownerOf(thread);
    if (owner !== null && owner !== target?.thread)
      throw alreadySynced(thread, "synced with another thread");
    if (owner === null && target)
      throw conflict("not_synced", `${thread} isn't synced with this thread`);
    const exact = subthread ?? thread;
    if (records.messageOf(exact, message) !== null)
      throw alreadySynced(`${message} in ${exact}`, "on the board");
  }
  /** The board message an import changes: a platform message, or the root of the thread a platform thread belongs to. */
  function locate({
    thread,
    message,
  }: {
    readonly thread: string;
    readonly message?: string | undefined;
  }): number | null {
    if (message !== undefined) return records.messageOf(thread, message);
    const owner = records.ownerOf(thread);
    return owner === null ? null : (records.threadOf(owner)?.root ?? null);
  }
  /**
   * An import's links, as the board keeps them. One names a board message only if the importer may read
   * it, and then says what the board's own copy says, never what the import does. Any other keeps its URL,
   * and the platform's snapshot if it came with one. `carried` is how many files the message has itself.
   */
  function linksOf(
    principal: Principal,
    links: SentLinks,
    carried: number,
  ): Link[] {
    const copied = [
      ...new Set(
        links.flatMap(
          ({ snapshot }) =>
            snapshot?.files.flatMap(({ attachment }) => attachment ?? []) ?? [],
        ),
      ),
    ];
    if (carried + copied.length > FILES_MAX)
      throw badRequest(
        `links: a message carries at most ${FILES_MAX} files, its links' among them`,
      );
    const stored = new Map(
      files.findAll(principal, copied).map((file) => [file.id, file]),
    );
    return links.map(({ message: target, snapshot, ...link }) => {
      const found =
        target === null ? null : tables.message(indexOf(target) ?? 0);
      if (found && !found.deleted && principal.access.readable(found.channel)) {
        const author = people.find(found.by.actor);
        const said = {
          author: author ? shownName(author) : found.by.actor,
          text: found.text,
          createdAt: found.createdAt,
          files: found.attachments.map(({ name }) => ({ name, url: null })),
        };
        return {
          url: link.url,
          message: found.id,
          snapshot: said,
          unavailable: null,
        };
      }
      const sent = snapshot && {
        ...snapshot,
        files: snapshot.files.map(({ attachment: id, ...file }) => {
          const attachment = stored.get(id ?? "");
          return attachment ? { ...file, attachment } : file;
        }),
      };
      return { ...link, message: null, snapshot: sent };
    });
  }

  // ---- imports ---------------------------------------------------------------------------------

  /** An import as it is made: by whom, and through whose sync. */
  interface Importing {
    readonly caller: Caller;
    readonly principal: Principal;
    readonly author: Identity;
    readonly introduces: readonly Identity["actor"][];
    /** A text with the platform users it mentions named as this sync's, as the board knows them. */
    readonly named: (text: string) => string;
  }
  const mayImport = ({ access }: Principal, channel: string): boolean =>
    access.can("sync", channel);
  const importId = (caller: Caller, principal: string, id: string): string =>
    ownSync(caller) ? id : importedId(principal, id);

  function importPost(
    { caller, principal, author, introduces, named }: Importing,
    body: Imported<"post">,
  ): string {
    if ((body.channel === undefined) === (body.re === undefined))
      throw badRequest("an import needs `channel`; a reply needs `re`");
    const re = body.re === undefined ? undefined : (indexOf(body.re) ?? 0);
    const target = re === undefined ? null : tables.message(re);
    if (
      body.re !== undefined &&
      (!target || !principal.access.readable(target.channel))
    )
      throw messageNotFound(body.re);
    const { labels } = body;
    // The platform's own rules let its user write there; what is checked is that this sync speaks for them in that channel.
    const place = writes.authorizePost(FULL_ACCESS, {
      channel: body.channel,
      re,
      labels,
    });
    if (!mayImport(principal, place.channel))
      throw forbidden(
        `this token can't sync in ${place.channel}, so it can't import there`,
      );
    const id =
      body.id === undefined
        ? undefined
        : importId(caller, principal.id, body.id);
    if (id === undefined || !tables.byEventId(id)) {
      if (body.origin) checkOrigin(body.origin, body.from, target);
      if (body.source) checkSyncs(caller, principal.id, body.source.key);
    }
    const attachments = files.findAll(principal, body.attachments);
    return writes.post({
      identity: author,
      place,
      text: named(body.text),
      labels,
      noSync: body.noSync,
      id,
      origin: body.origin,
      from: body.from,
      importedBy: body.origin && !ownSync(caller) ? principal.id : undefined,
      after: body.after === undefined ? undefined : (indexOf(body.after) ?? 0),
      attachments,
      links: body.links && linksOf(principal, body.links, attachments.length),
      introduces,
    }).id;
  }
  /** A platform's change of a message the board has: null when it has none, or none this sync speaks for. */
  function importChange(
    { caller, principal, author, introduces, named }: Importing,
    body: Exclude<Import, { op: "post" }>,
  ): string | null {
    if ((body.origin === undefined) === (body.message === undefined))
      throw badRequest(
        "a change names its message by `origin` or by `message`, one or the other",
      );
    const message = tables.message(
      (body.origin ? locate(body.origin) : indexOf(body.message)) ?? 0,
    );
    if (!message || !mayImport(principal, message.channel)) return null;
    const { from } = body;
    // A message named by where it is on its platform is the platform's to change; one named by its place here, its author's.
    const change = { from, asAuthor: body.origin === undefined };
    const authorized = <P extends Permission>(
      permission: P,
    ): Authorized<P> => ({ permission, message });
    switch (body.op) {
      case "edit":
        if (
          body.source &&
          !message.deleted &&
          !(change.asAuthor && message.by.actor !== author.author.actor)
        )
          checkSyncs(caller, principal.id, body.source.key);
        writes.edit(author, authorized("post"), {
          ...change,
          text: named(body.text),
          revision: body.revision,
          introduces,
        });
        break;
      case "delete":
        writes.remove(author, authorized("post"), {
          ...change,
          revision: body.revision,
        });
        break;
      case "react":
        writes.react(author, authorized("react"), {
          emoji: body.emoji,
          remove: body.remove,
          from,
        });
        break;
      case "labels":
        writes.label(author, authorized("label"), body);
        break;
      default:
        if (message.deleted) break;
        writes.noteWriter(author);
        log.append("message.linked", {
          id: message.id,
          thread: message.thread,
          links: linksOf(principal, body.links, message.attachments.length),
          by: author.author,
          from,
        });
    }
    return ref(message.id);
  }

  // ---- receipts --------------------------------------------------------------------------------

  /** Appends the events of a delivery, each landing once by `key`. */
  function appendReceipt(key: string, events: readonly NewEvent[]): void {
    for (const [at, { type, payload }] of events.entries())
      log.appendOnce(
        type,
        payload,
        derivedId("board-receipt", key, String(at)),
      );
  }
  /**
   * Refuses a delivery receipt a caller's sync cannot have made: one for a target of another sync's, or of none
   * of its message's thread's, or one that says its message landed as a platform thread or message another syncs with.
   */
  function checkDelivery(
    caller: Caller,
    principal: string,
    { id, thread }: Message,
    target: string,
    external: { readonly thread: string; readonly message: string } | null,
  ): void {
    const key = keyOf(target);
    checkSyncs(caller, principal, key);
    if (!records.threadOf(thread)?.targets.includes(target))
      throw badRequest(
        `#${id}'s thread doesn't sync with ${target}`,
        "not_a_target",
      );
    if (!external) return;
    if (!external.thread.startsWith(`${key}:`))
      throw badRequest(
        `a delivery to ${target} lands under ${key}, not in ${external.thread}`,
      );
    const owner = records.ownerOf(external.thread);
    if (owner !== null && owner !== thread)
      throw alreadySynced(external.thread, "synced with another thread");
    const copied = records.messageOf(external.thread, external.message);
    if (copied !== null && copied !== id)
      throw alreadySynced(
        `${external.message} in ${external.thread}`,
        "another board message's",
      );
  }
  /** Syncs a message's thread with a target, resolved by the sync that delivers it. One it has already is left as it is; a platform thread another board thread is synced with is refused. */
  function attach(
    { principal, author }: Identity,
    { thread }: Message,
    target: string,
    kind: TargetKind,
    cause: string,
  ): boolean {
    if (records.threadOf(thread)?.targets.includes(target)) return false;
    const owner = kind === "thread" ? records.ownerOf(target) : null;
    if (owner !== null && owner !== thread) {
      const synced = records.threadOf(owner);
      throw alreadySynced(
        target,
        `synced with ${synced && principal.access.readable(synced.channel) ? `#${synced.root}` : "another thread"}`,
      );
    }
    return log.appendOnce(
      "thread.synced",
      { thread, target, kind, cause, by: author },
      derivedId("board", thread, "sync", target),
    );
  }

  // ---- lookups ---------------------------------------------------------------------------------

  /** One target of a thread as `message` stands there. */
  async function syncedTarget(
    message: Message,
    target: string,
    main: string | null,
  ): Promise<Output<"synced">["targets"][number]> {
    const copies = records.copiesOf([message.id]).get(message.id) ?? {};
    const copy = own(copies, target) ?? own(copies, main ?? "") ?? null;
    const key = keyOf(target);
    return {
      target,
      key,
      thread: copy?.thread ?? main,
      message: copy?.message ?? null,
      url: copy && (await binding().linkOf(key, copy.thread, copy.message)),
      undelivered: own(message.undelivered, target) ?? null,
    };
  }
  /** Reading a platform or joining a channel there is for who manages every channel, where that sync runs. */
  function checkManagesSource(
    caller: Caller,
    key: string,
    verb: "read" | "join",
  ): void {
    if (!isOwnKey(key))
      throw notFound(
        `this board doesn't run sync entry ${key}: ${verb} it where its sync runs`,
        "not_synced_here",
      );
    const { principal } = identityOf(caller);
    if (!principal.access.everywhere("manage"))
      throw forbidden(
        `this token can't ${verb} a source: it needs manage in every channel`,
      );
    checkNotNarrowed(principal, `${verb} a source`);
  }
  const visibleMessage = (access: Access, id: string): Message => {
    const message = tables.message(indexOf(id) ?? 0);
    if (!message || !access.readable(message.channel))
      throw messageNotFound(id);
    return message;
  };

  return {
    /** The entries the board lists in its discovery: its own sync's, then those of the registered syncs that may still sync. */
    async entries(): Promise<Entry[]> {
      const found = new Map(
        ownEntries().map(({ key, platform }) => [key, { key, platform }]),
      );
      for (const { principal, sync } of watchers.registrations()) {
        if (
          sync.length === 0 ||
          !(await binding().accessNow(principal))?.anywhere("sync")
        )
          continue;
        for (const { key, platform } of sync)
          if (!found.has(key)) found.set(key, { key, platform });
      }
      return [...found.values()];
    },

    import(caller: Caller, body: Import): Output<"syncImport"> {
      const { principal } = syncIdentity(caller, "import", true);
      const mentioned = "mentioned" in body ? (body.mentioned ?? []) : [];
      const author = speakAs(caller, principal, body.author, body.from);
      const introduces = mentioned.map(
        (user) => speakAs(caller, principal, user, body.from).actor,
      );
      const keys = ownSync(caller)
        ? []
        : entriesOf(caller, principal.id).map(({ key }) => key);
      const named = (text: string): string => {
        const renamed = replaceMentions(text, (mention) =>
          mention.kind === "actor" &&
          keys.some((key) => mention.actor.startsWith(`${key}:`))
            ? `@[${principal.id}+${mention.actor}]`
            : null,
        );
        return renamed.length > TEXT_MAX ? text : renamed;
      };
      const importing = { caller, principal, author, introduces, named };
      return {
        message: write(() =>
          body.op === "post"
            ? importPost(importing, body)
            : importChange(importing, body),
        ),
      };
    },
    receipt(caller: Caller, body: Receipt): Output<"syncReceipt"> {
      const identity = identityOf(caller);
      const { principal } = identity;
      checkNotNarrowed(principal, "record what it synced");
      return write(() => {
        const { message } = writes.authorizeMessage(
          principal.access,
          "sync",
          indexOf(body.message) ?? 0,
        );
        const { target } = body;
        if (body.kind === "thread")
          return {
            ok: true,
            attached: attach(
              identity,
              message,
              target,
              body.targetKind,
              body.cause,
            ),
          };
        checkDelivery(
          caller,
          principal.id,
          message,
          target,
          body.kind === "message" ? body.external : null,
        );
        const about = { id: message.id, thread: message.thread, target };
        const by = ownSync(caller) ? {} : { syncedBy: principal.id };
        const key = `${message.id}:${target}`;
        const filesOf = (sent: string[] | null | undefined): NewEvent[] =>
          sent === undefined
            ? []
            : [
                {
                  type: "message.files_synced",
                  payload: { ...about, files: sent, ...by },
                },
              ];
        if (body.kind === "message")
          appendReceipt(`receipt:${key}`, [
            {
              type: "message.synced",
              payload: { ...about, external: body.external, ...by },
            },
            ...filesOf(body.files),
          ]);
        else if (body.kind === "files")
          appendReceipt(`files:${key}`, filesOf(body.files));
        else
          appendReceipt(`failed:${key}`, [
            {
              type: "message.sync_failed",
              payload: { ...about, error: body.error },
            },
          ]);
        return { ok: true };
      });
    },

    /** Shows typing in the platform threads a message's thread is synced to. */
    async typing(
      caller: Caller,
      { id, status }: Input<"typing">,
    ): Promise<Output<"typing">> {
      const identity = identityOf(caller);
      const { access } = identity.principal;
      const found = visibleMessage(access, id);
      if (found.deleted) throw messageNotFound(id);
      if (!access.can("post", found.channel))
        throw forbidden(`this token can't post in ${found.channel}`);
      const { message, replies } = threadView(identity, found.id);
      const thread: readonly MessageView[] = [message, ...replies];
      return { targets: await binding().typing(thread, status) };
    },
    async readSource(
      caller: Caller,
      { key, target, limit = 50, after }: Input<"readSource">,
    ): Promise<Output<"readSource">> {
      checkManagesSource(caller, key, "read");
      return binding().readSource(key, target, limit, after ?? null);
    },
    async joinSource(
      caller: Caller,
      { key, target }: Input<"joinSource">,
    ): Promise<Output<"joinSource">> {
      checkManagesSource(caller, key, "join");
      return binding().joinSource(key, target);
    },

    /** Where a message's thread is synced, and its copy on each target. */
    async synced(
      caller: Caller,
      { id }: Input<"synced">,
    ): Promise<Output<"synced">> {
      const message = visibleMessage(identityOf(caller).principal.access, id);
      const { targets = [], external = {} } =
        records.threadOf(message.thread) ?? {};
      return {
        targets: await Promise.all(
          targets.map((target) =>
            syncedTarget(message, target, own(external, target) ?? null),
          ),
        ),
      };
    },
    /** The thread of the board message a platform link names, as the caller sees it. */
    linked(caller: Caller, { url }: Input<"linked">): Output<"linked"> {
      const identity = identityOf(caller);
      const entries = [
        ...ownEntries(),
        ...watchers.registrations().flatMap(({ sync }) => sync),
      ];
      const id = binding()
        .locate(url)
        .flatMap(({ platform, thread, message }) =>
          entries
            .filter((entry) => entry.platform === platform)
            .map(({ key }) =>
              locate({
                thread: `${key}:${thread}`,
                message: message ?? undefined,
              }),
            ),
        )
        .find((found) => found !== null);
      const found = id === undefined ? null : tables.message(id);
      if (!found || !identity.principal.access.readable(found.channel))
        throw notFound(
          "no message on this board for that link",
          "message_not_found",
        );
      return threadView(identity, found.id);
    },
    thread(
      caller: Caller,
      { thread }: Input<"syncThread">,
    ): Output<"syncThread"> {
      const { principal } = syncIdentity(caller, "look up a sync");
      const synced = records.threadOf(thread);
      if (!synced || !mayImport(principal, synced.channel))
        throw notFound(`no thread ${thread} on this board`, "thread_not_found");
      const { root, channel, targets, external } = synced;
      return { thread, root: ref(root), channel, targets, external };
    },
    /** What a platform's thread or message is on the board, and what became of an import, each when it was asked. */
    find(
      caller: Caller,
      { post, thread, message }: Input<"syncFind">,
    ): Output<"syncFind"> {
      const { principal } = syncIdentity(caller, "look up a sync");
      const shown = (found: Message | null): string | null =>
        found && mayImport(principal, found.channel) ? ref(found.id) : null;
      const owner = thread === undefined ? null : records.ownerOf(thread);
      const synced = owner === null ? null : records.threadOf(owner);
      const landed =
        post === undefined
          ? null
          : tables.byEventId(importId(caller, principal.id, post));
      const copied =
        thread === undefined || message === undefined
          ? null
          : tables.message(records.messageOf(thread, message) ?? 0);
      return {
        thread: synced && mayImport(principal, synced.channel) ? owner : null,
        message: shown(copied) ?? shown(landed),
      };
    },
    /** The copies the caller's sync recorded of messages, by target: another sync's never show. */
    copies(
      caller: Caller,
      { message }: Input<"syncCopies">,
    ): Output<"syncCopies"> {
      const { principal } = syncIdentity(caller, "look up a sync");
      const recordedBy = ownSync(caller) ? undefined : principal.id;
      const ids = message.flatMap((id) => indexOf(id) ?? []);
      const copies = [...records.copiesOf(ids)].flatMap(([id, byTarget]) => {
        const channel = store.first<{ channel: string }>(
          "select channel from board_messages where id = ?",
          id,
        )?.channel;
        if (
          !principal.access.everywhere("sync") &&
          (channel === undefined || !mayImport(principal, channel))
        )
          return [];
        const own = Object.entries(byTarget).filter(
          ([, copy]) => copy.by === recordedBy,
        );
        return [
          [
            ref(id),
            Object.fromEntries(
              own.map(([target, { by: _by, ...copy }]) => [target, copy]),
            ),
          ] as const,
        ];
      });
      return { copies: Object.fromEntries(copies) };
    },
  };
}
