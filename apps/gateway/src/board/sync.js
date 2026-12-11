// The routes of watchers and sync: registering watchers, pulling their matches, a sync's imports and
// receipts, its lookups by platform ID, and its inbox. Everything here runs in the object's one
// transaction per request, over the records `syncstate.js` keeps.
import { FULL_ACCESS } from "@vercel/board/access";
import { canonical } from "@vercel/board/schemas";
import {
  derivedId,
  badRequest,
  forbidden,
  notFound,
  HttpError,
  ownSync,
  spend,
  clean,
} from "./support.js";
import { ref, indexOf, viaOfRecord, replaceMentions } from "./model.js";
import {
  authenticates,
  externalIdentity,
  importedId,
  shownName,
} from "./external.js";
import {
  WATCHER_ID,
  REGISTERED_WATCHERS_MAX,
  compileWatcher,
  storedPrincipal,
} from "./watch.js";

const INBOX_ID_MAX = 300;
/** How many events one registrant's sync keeps in its inbox: the oldest go first. */
const INBOX_MAX = 5000;
const FILES_PER_MESSAGE_MAX = 10;
const TEXT_MAX = 10_000;

/** The routes over what the backend gives them (`ctx`). */
export function createSyncRoutes(ctx) {
  const { exec, t, syncState: s, watch } = ctx;
  const first = (sql, ...params) => exec(sql, ...params)[0];
  const binding = () => ctx.binding();
  const ownEntries = () => [...binding().sync];

  // ---- who may ---------------------------------------------------------------------------------

  /**
   * Refuses a caller narrowed with `x-board-can` (a sandboxed agent, say): its principal's watchers
   * are one registration, which its project registers and runs with the token it narrowed.
   */
  function ownWatchers(principal) {
    if (principal.scope !== undefined)
      throw forbidden(
        "this token is narrowed with x-board-can: registering and running watchers is its project's job",
      );
  }
  /**
   * Refuses a caller narrowed with `x-board-can` what its principal's sync does: a platform thread
   * or message it claimed for a channel in its scope would bring that sync's later events there.
   */
  function unnarrowed(principal, what) {
    if (principal.scope !== undefined)
      throw forbidden(
        `this token is narrowed with x-board-can, so it can't ${what}: that's its project's sync's job`,
      );
  }
  /** The caller, when it may sync somewhere: what every sync route needs. `records`: what it does keeps sync's records, which only an integration does. */
  function needSync(caller, what, records = false) {
    const identity = ctx.identityOf(caller);
    if (!identity.principal.access.anywhere("sync"))
      throw forbidden(`this token can't ${what}: it needs sync`);
    if (records) unnarrowed(identity.principal, what);
    return identity;
  }

  // ---- sync entries ----------------------------------------------------------------------------

  /** The sync entries a caller imports through: this board's own sync's, or what a sync elsewhere registered, but for a key the board's own sync has since taken. */
  function entriesOf(caller, principal) {
    if (ownSync(caller)) return ownEntries();
    return (watch.registration(principal)?.sync ?? []).filter(
      (entry) => !ownEntries().some((own) => own.key === entry.key),
    );
  }
  /** The sync entries the board lists in its discovery: its own sync's, then those of the registered syncs that may still sync. */
  async function syncEntries() {
    const found = new Map();
    for (const { key, platform } of ownEntries())
      found.set(key, { key, platform });
    for (const registration of watch.registrations()) {
      if (registration.sync.length === 0) continue;
      if (
        !(await binding().accessNow(registration.principal))?.anywhere("sync")
      )
        continue;
      for (const { key, platform } of registration.sync)
        if (!found.has(key)) found.set(key, { key, platform });
    }
    return [...found.values()];
  }
  /** Whether an ID is someone the board signs in: a registered principal and its agents, or any actor that is not a platform user. */
  function signedIn() {
    const owners = new Set(
      watch.registrations().map((registration) => registration.owner),
    );
    return (id) => {
      const plus = id.indexOf("+");
      if (owners.has(id) || (plus > 0 && owners.has(id.slice(0, plus))))
        return true;
      return [id, plus > 0 ? id.slice(0, plus) : null].some((known) => {
        const actor = known === null ? undefined : ctx.actorRecord(known);
        return (
          actor !== undefined &&
          actor !== null &&
          (actor.kind !== "external" || actor.host === true)
        );
      });
    };
  }
  /**
   * Whether a caller may write as each of `users`, and the platform of the sync key each is a user of:
   * a platform user, never anyone the board signs in, named under a key it syncs. An import's author, and who its text mentions.
   */
  function speaksFor(caller, principal, users, from) {
    const signs = signedIn();
    for (const { id } of users)
      if (authenticates(id) || signs(id))
        throw forbidden(
          `${id} is someone this board signs in, not a platform user: sync can't write as them`,
        );
    const entries = entriesOf(caller, principal);
    const keys =
      from === null ? entries : entries.filter((entry) => entry.key === from);
    if (from !== null && keys.length === 0)
      throw forbidden(
        `this token doesn't sync ${from} here: its board registers its sync entries`,
      );
    return users.map(({ id }) => {
      const entry = keys.find(({ key }) => id.startsWith(`${key}:`));
      if (!entry)
        throw forbidden(
          `${id} isn't a user of ${keys.length ? keys.map(({ key }) => key).join(" or ") : "a sync key this token has"}: their ID starts with its key`,
        );
      return entry.platform;
    });
  }
  /** The sync entry an import says it came through, when it names one: one its caller syncs, or a 403. */
  function checkSource(caller, principal, source) {
    if (
      source &&
      !entriesOf(caller, principal).some((entry) => entry.key === source.key)
    )
      throw forbidden(
        `this token doesn't sync ${source.key} here: its board registers its sync entries`,
      );
  }
  const importIdOf = (caller, principal, id) =>
    ownSync(caller) ? id : importedId(principal, id);

  // ---- what an import may claim ----------------------------------------------------------------

  /**
   * Refuses a platform origin an import cannot have. Sync's records map each platform thread and
   * message to one board thread and message, board-wide, so taking one over would send what the
   * platform says there to another channel.
   */
  function claimable(origin, from, thread) {
    if (from === null)
      throw badRequest(
        "an import with an origin names the sync key it came through: pass `from`",
      );
    for (const location of [origin.channel, origin.thread, origin.subthread]) {
      if (
        location !== undefined &&
        location !== null &&
        !location.startsWith(`${from}:`)
      )
        throw badRequest(
          `an import's platform locations belong to its sync key: ${location} isn't ${from}'s`,
        );
    }
    if (
      origin.subthread != null &&
      !origin.subthread.startsWith(`${origin.thread}:`)
    )
      throw badRequest(
        `an import's subthread is in its thread: ${origin.subthread} isn't in ${origin.thread}`,
      );
    const owner = s.threadOf(origin.thread);
    if (owner !== null && owner !== thread)
      throw new HttpError(
        409,
        "already_synced",
        `${origin.thread} is already synced with another thread`,
      );
    if (owner === null && thread !== null)
      throw new HttpError(
        409,
        "not_synced",
        `${origin.thread} isn't synced with this thread`,
      );
    const exact = origin.subthread ?? origin.thread;
    if (s.messageOf(exact, origin.message) !== null)
      throw new HttpError(
        409,
        "already_synced",
        `${origin.message} in ${exact} is already on the board`,
      );
  }
  /**
   * Refuses a delivery receipt a caller's sync cannot have made: one for a target of another sync's, or of none
   * of its message's thread's, or one that says its message landed as a platform thread or message another syncs with.
   */
  function deliverable(caller, principal, message, target, external) {
    const key = target.slice(0, target.indexOf(":"));
    if (!entriesOf(caller, principal).some((entry) => entry.key === key))
      throw forbidden(
        `this token doesn't sync ${key} here: its board registers its sync entries`,
      );
    if (!s.syncOf(message.thread)?.targets.includes(target))
      throw badRequest(
        `#${message.id}'s thread doesn't sync with ${target}`,
        "not_a_target",
      );
    if (!external) return;
    if (!external.thread.startsWith(`${key}:`))
      throw badRequest(
        `a delivery to ${target} lands under ${key}, not in ${external.thread}`,
      );
    const owner = s.threadOf(external.thread);
    if (owner !== null && owner !== message.thread)
      throw new HttpError(
        409,
        "already_synced",
        `${external.thread} is already synced with another thread`,
      );
    const copy = s.messageOf(external.thread, external.message);
    if (copy !== null && copy !== message.id)
      throw new HttpError(
        409,
        "already_synced",
        `${external.message} in ${external.thread} is another board message's`,
      );
  }
  /** The board message an import changes: a platform message, or the root of the thread a platform thread belongs to. */
  function locate(origin) {
    if (origin.message !== undefined)
      return s.messageOf(origin.thread, origin.message);
    const thread = s.threadOf(origin.thread);
    return thread === null ? null : (s.syncOf(thread)?.root ?? null);
  }
  /**
   * An import's links, as the board keeps them. One names a board message only if the importer may read
   * it, and then says what the board's own copy says, never what the import does. Any other keeps its URL,
   * and the platform's snapshot if it came with one.
   */
  function linksOf(principal, links, carried) {
    if (!links) return undefined;
    const copied = [
      ...new Set(
        links.flatMap(
          (link) =>
            link.snapshot?.files.flatMap((file) =>
              file.attachment ? [file.attachment] : [],
            ) ?? [],
        ),
      ),
    ];
    if (carried + copied.length > FILES_PER_MESSAGE_MAX)
      throw badRequest(
        "links: a message carries at most 10 files, its links' among them",
      );
    const stored = new Map(
      ctx
        .attachmentsFor(principal, copied)
        .map((attachment) => [attachment.id, attachment]),
    );
    return links.map(({ message: target, snapshot: sent, ...rest }) => {
      const link = {
        ...rest,
        snapshot: sent && {
          ...sent,
          files: sent.files.map(({ attachment, ...file }) =>
            attachment ? { ...file, attachment: stored.get(attachment) } : file,
          ),
        },
      };
      const id = target === null ? null : indexOf(target);
      const found = id === null || id === 0 ? null : t.message(id);
      if (!found || found.deleted || !principal.access.readable(found.channel))
        return { ...link, message: null };
      const author = ctx.actorRecord(found.by.actor);
      return {
        url: link.url,
        message: found.id,
        snapshot: {
          author: author
            ? shownName({ name: author.name, via: viaOfRecord(author) })
            : found.by.actor,
          text: found.text,
          createdAt: found.createdAt,
          files: found.attachments.map((file) => ({
            name: file.name,
            url: null,
          })),
        },
        unavailable: null,
      };
    });
  }

  // ---- what a sync writes to the log -----------------------------------------------------------

  /** Appends an event once: one whose id the log already holds is a retry that landed. */
  function appendOnce(type, payload, id) {
    if (
      first("select 1 as found from board_events where event_id = ?", clean(id))
    )
      return null;
    return ctx.append(type, payload, id);
  }
  /** A message's links, replaced: a platform edit or unfurl changed what it links to. */
  function writeLinks(identity, authorized, { links, from }) {
    const message = authorized.message;
    spend(authorized.proof, "post", message);
    if (message.deleted) return;
    ctx.recordSeen(identity);
    ctx.append("message.linked", {
      id: message.id,
      thread: message.thread,
      links,
      by: identity.author,
      from,
    });
  }
  /** Syncs a message's thread with a target, resolved by the sync that delivers it. A second one for the same target is a no-op; a platform thread another board thread is synced with is a 409. */
  function writeAttach(identity, authorized, target, cause) {
    const message = authorized.message;
    spend(authorized.proof, "sync", message);
    if (s.syncOf(message.thread)?.targets.includes(target.target))
      return { attached: false };
    if (target.kind === "thread") {
      const owner = s.threadOf(target.target);
      if (owner !== null && owner !== message.thread) {
        const synced = s.syncOf(owner);
        const which =
          synced && identity.principal.access.readable(synced.channel)
            ? `#${synced.root}`
            : "another thread";
        throw new HttpError(
          409,
          "already_synced",
          `${target.target} is already synced with ${which}`,
        );
      }
    }
    const landed = appendOnce(
      "thread.synced",
      {
        thread: message.thread,
        target: target.target,
        kind: target.kind,
        cause,
        by: identity.author,
      },
      derivedId("board", message.thread, "sync", target.target),
    );
    return { attached: landed !== null };
  }
  /** A receipt: the events a sync's delivery leaves, each landing once by `key`. */
  function receipt(key, events) {
    events.forEach(({ type, payload }, at) =>
      appendOnce(type, payload, derivedId("board-receipt", key, String(at))),
    );
  }

  // ---- the routes ------------------------------------------------------------------------------

  const methods = {
    async watchers(caller) {
      const { principal } = ctx.identityOf(caller);
      const all = watch.list();
      return {
        watchers: principal.access.everywhere("manage")
          ? all
          : all.filter((found) => found.owner === principal.id),
      };
    },
    async register(caller, body) {
      if (body.path)
        throw new HttpError(
          501,
          "no_wake_by_path",
          "this board wakes nothing: register no path, and pull your matches",
        );
      if (body.url)
        throw new HttpError(
          501,
          "no_wake_by_url",
          "this board wakes nothing: register no url, and pull your matches",
        );
      const { principal } = ctx.identityOf(caller);
      ownWatchers(principal);
      if (!principal.access.anywhere("read"))
        throw forbidden(
          "this token can't read anywhere, so a watcher it registers would see nothing",
        );
      if ((body.sync?.length ?? 0) > 0 && !principal.access.anywhere("sync"))
        throw forbidden(
          "this token can't register a sync: it needs sync somewhere",
        );
      const taken = body.sync?.find((entry) =>
        ownEntries().some((own) => own.key === entry.key),
      );
      if (taken)
        throw new HttpError(
          409,
          "sync_key_taken",
          `this board's own sync has sync entry ${taken.key}: give yours another key`,
        );
      // A sync key names one registrant's sync: another's receipts for its targets would be forgeries.
      const heldElsewhere = body.sync?.find((entry) =>
        watch
          .registrations()
          .some(
            (other) =>
              other.owner !== principal.id &&
              other.sync.some((held) => held.key === entry.key),
          ),
      );
      if (heldElsewhere)
        throw new HttpError(
          409,
          "sync_key_taken",
          `another registrant's sync has sync entry ${heldElsewhere.key}: give yours another key`,
        );
      if (Object.keys(body.watch).length > REGISTERED_WATCHERS_MAX)
        throw badRequest(
          `a registration holds at most ${REGISTERED_WATCHERS_MAX} watchers`,
          "too_many_watchers",
        );
      for (const [id, spec] of Object.entries(body.watch)) {
        if (!WATCHER_ID.test(id))
          throw badRequest(
            `watch ${id}: a watcher's id is a letter, then up to 31 letters, numbers and -`,
            "bad_watcher",
          );
        try {
          compileWatcher(id, spec);
        } catch (error) {
          throw badRequest(error.message, "bad_watcher");
        }
      }
      // What landed before the registration is the earlier registration's: settle its matches first.
      await watch.kick();
      return ctx.writing(() =>
        watch.register(
          storedPrincipal(principal),
          { watch: body.watch, sync: body.sync ?? [] },
          canonical,
        ),
      );
    },
    async matches(caller, query, signal) {
      const { principal } = ctx.identityOf(caller);
      ownWatchers(principal);
      if (!watch.registration(principal.id))
        throw notFound(
          "this token has no watchers registered here",
          "no_registration",
        );
      const limit = query.limit ?? 10;
      const deadline = ctx.clock() + (query.wait ?? 0) * 1000;
      for (;;) {
        await watch.kick();
        const offered = watch.pull(principal.id, principal.access, limit);
        if (offered.length > 0) {
          const reader = ctx.readerOf(
            principal.access,
            offered.flatMap(({ data }) =>
              [
                ...(data.event.message?.links ?? []),
                ...(data.event.payload?.links ?? []),
              ].flatMap((link) =>
                link.message === null || link.message === undefined
                  ? []
                  : [Number(link.message)],
              ),
            ),
          );
          return {
            matches: offered.map(
              ({ id, queue, thread, lease, attempt, data }) => ({
                id,
                watcher: queue,
                thread,
                lease,
                attempt,
                event: watch.viewedBy(data.event, reader),
              }),
            ),
          };
        }
        const left = deadline - ctx.clock();
        if (left <= 0 || signal?.aborted) return { matches: [] };
        await ctx.untilWrite(Math.min(left, 1000), signal);
      }
    },
    async ack(caller, { id, ...body }) {
      const { principal } = ctx.identityOf(caller);
      ownWatchers(principal);
      const result = watch.ack(principal.id, id, body);
      if (result === "gone")
        throw notFound(`no match ${id} is waiting for this token`, "no_match");
      if (result === "stale")
        throw new HttpError(
          409,
          "stale_lease",
          "that lease ran out, and the match was pulled again",
        );
      return { ok: true };
    },

    async typing(caller, { id, status }, signal) {
      const { principal } = ctx.identityOf(caller);
      const found = t.message(ctx.messageAt(id));
      if (!found || found.deleted || !principal.access.readable(found.channel))
        throw notFound(`message not found: #${id}`, "message_not_found");
      if (!principal.access.can("post", found.channel))
        throw forbidden(`this token can't post in ${found.channel}`);
      const { message, replies } = await ctx
        .methods()
        .message(caller, { id }, signal);
      return { targets: await binding().typing([message, ...replies], status) };
    },
    async readSource(caller, { key, target, limit, after }) {
      if (!ownEntries().some((entry) => entry.key === key))
        throw notFound(
          `this board doesn't run sync entry ${key}: read it where its sync runs`,
          "not_synced_here",
        );
      const { principal } = ctx.identityOf(caller);
      if (!principal.access.everywhere("manage"))
        throw forbidden(
          "this token can't read a source: it needs manage in every channel",
        );
      unnarrowed(principal, "read a source");
      return binding().readSource(key, target, limit ?? 50, after ?? null);
    },
    async joinSource(caller, { key, target }) {
      if (!ownEntries().some((entry) => entry.key === key))
        throw notFound(
          `this board doesn't run sync entry ${key}: join it where its sync runs`,
          "not_synced_here",
        );
      const { principal } = ctx.identityOf(caller);
      if (!principal.access.everywhere("manage"))
        throw forbidden(
          "this token can't join a source: it needs manage in every channel",
        );
      unnarrowed(principal, "join a source");
      return binding().joinSource(key, target);
    },
    async synced(caller, { id }) {
      const { principal } = ctx.identityOf(caller);
      const message = t.message(ctx.messageAt(id));
      if (!message || !principal.access.readable(message.channel))
        throw notFound(`message not found: #${id}`, "message_not_found");
      const thread = s.syncOf(message.thread);
      const mine = s.copiesOf([message.id]).get(message.id) ?? {};
      return {
        targets: await Promise.all(
          (thread?.targets ?? []).map(async (target) => {
            const key = target.slice(0, target.indexOf(":"));
            const external =
              (thread && Object.hasOwn(thread.external, target)
                ? thread.external[target]
                : undefined) ?? null;
            const copy =
              (Object.hasOwn(mine, target)
                ? mine[target]
                : external !== null && Object.hasOwn(mine, external)
                  ? mine[external]
                  : undefined) ?? null;
            return {
              target,
              key,
              thread: copy?.thread ?? external,
              message: copy?.message ?? null,
              url: copy
                ? await binding().linkOf(key, copy.thread, copy.message)
                : null,
              undelivered: Object.hasOwn(message.undelivered, target)
                ? message.undelivered[target]
                : null,
            };
          }),
        ),
      };
    },
    async linked(caller, { url }, signal) {
      const missing = () =>
        notFound("no message on this board for that link", "message_not_found");
      const read = binding().locate(url);
      if (read.length === 0) throw missing();
      const registered = watch
        .registrations()
        .flatMap((registration) => registration.sync);
      const keysOf = (platform) =>
        new Set(
          [...ownEntries(), ...registered]
            .filter((entry) => entry.platform === platform)
            .map((entry) => entry.key),
        );
      const find = () => {
        for (const { platform, thread, message } of read) {
          for (const key of keysOf(platform)) {
            let found;
            if (message !== null)
              found = s.messageOf(`${key}:${thread}`, message);
            else {
              const at = s.threadOf(`${key}:${thread}`);
              found = at === null ? null : (s.syncOf(at)?.root ?? null);
            }
            if (found) return found;
          }
        }
        return null;
      };
      const id = find();
      if (id === null) throw missing();
      try {
        return await ctx.methods().message(caller, { id: ref(id) }, signal);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) throw missing();
        throw error;
      }
    },

    async syncImport(caller, body) {
      const { principal } = needSync(caller, "import", true);
      const mentioned =
        body.op === "post" || body.op === "edit" ? (body.mentioned ?? []) : [];
      return ctx.writing(() => {
        const [platform, ...platforms] = speaksFor(
          caller,
          principal.id,
          [body.author, ...mentioned],
          body.from,
        );
        const through = ownSync(caller) ? null : principal;
        const author = externalIdentity(body.author, through, platform);
        const may = (channel) => principal.access.can("sync", channel);
        const keys = ownSync(caller)
          ? []
          : entriesOf(caller, principal.id).map(({ key }) => key);
        const asNamed = (text) => {
          if (keys.length === 0) return text;
          const named = replaceMentions(text, (token) =>
            token.kind === "actor" &&
            keys.some((key) => token.actor.startsWith(`${key}:`))
              ? `@[${principal.id}+${token.actor}]`
              : null,
          );
          return named.length > TEXT_MAX ? text : named;
        };
        const introduces = mentioned.map(
          (user, at) => externalIdentity(user, through, platforms[at]).actor,
        );

        if (body.op === "post") {
          if ((body.channel === undefined) === (body.re === undefined))
            throw badRequest("an import needs `channel`; a reply needs `re`");
          let re;
          let root = null;
          let channel = body.channel;
          if (body.re !== undefined) {
            re = ctx.messageAt(body.re);
            root = t.message(re);
            if (!root || !principal.access.readable(root.channel))
              throw notFound(
                `message not found: #${body.re}`,
                "message_not_found",
              );
            channel = root.channel;
          }
          if (!may(channel))
            throw forbidden(
              `this token can't sync in ${channel}, so it can't import there`,
            );
          const id =
            body.id === undefined
              ? undefined
              : importIdOf(caller, principal.id, body.id);
          const attachments = ctx.attachmentsFor(principal, body.attachments);
          const commit = () => {
            const labels = body.labels ?? {};
            const proofs = ctx.authorizePost(FULL_ACCESS, {
              channel: body.channel,
              re,
              labels,
            });
            return ctx.writePost({
              identity: author,
              proofs,
              channel: body.channel,
              re,
              text: asNamed(body.text),
              labels,
              noSync: body.noSync,
              id,
              origin: body.origin,
              from: body.from,
              ...(body.origin && !ownSync(caller)
                ? { importedBy: principal.id }
                : {}),
              after: ctx.afterAt(body.after),
              attachments,
              links: linksOf(principal, body.links, attachments.length),
              introduces,
            }).id;
          };
          if (id !== undefined && t.byEventId(id)) return { message: commit() };
          if (body.origin)
            claimable(body.origin, body.from, root?.thread ?? null);
          checkSource(caller, principal.id, body.source);
          return { message: commit() };
        }

        if ((body.origin === undefined) === (body.message === undefined))
          throw badRequest(
            "a change names its message by `origin` or by `message`, one or the other",
          );
        const at =
          body.origin !== undefined
            ? locate(body.origin)
            : indexOf(body.message);
        const found = at === null || at === 0 ? null : t.message(at);
        if (!found || !may(found.channel)) return { message: null };
        const authorized = (permission) =>
          ctx.authorizeMessage(FULL_ACCESS, permission, found.id);
        const asAuthor = body.origin === undefined;
        if (body.op === "edit") {
          const proof = authorized("post");
          if (
            !found.deleted &&
            !(asAuthor && found.by.actor !== author.author.actor)
          )
            checkSource(caller, principal.id, body.source);
          ctx.writeEdit(author, proof, {
            text: asNamed(body.text),
            from: body.from,
            asAuthor,
            revision: body.revision,
            introduces,
          });
        } else if (body.op === "delete")
          ctx.writeDelete(author, authorized("post"), {
            from: body.from,
            asAuthor,
            revision: body.revision,
          });
        else if (body.op === "react")
          ctx.writeReaction(author, authorized("react"), {
            emoji: body.emoji,
            remove: body.remove ?? false,
            from: body.from,
          });
        else if (body.op === "labels")
          ctx.writeLabels(author, authorized("label"), {
            set: body.set,
            unset: body.unset,
            if: body.if,
          });
        else
          writeLinks(author, authorized("post"), {
            links:
              linksOf(principal, body.links, found.attachments.length) ?? [],
            from: body.from,
          });
        return { message: ref(found.id) };
      });
    },
    async syncReceipt(caller, body) {
      const identity = ctx.identityOf(caller);
      unnarrowed(identity.principal, "record what it synced");
      return ctx.writing(() => {
        const authorized = ctx.authorizeMessage(
          identity.principal.access,
          "sync",
          ctx.messageAt(body.message),
        );
        const { message } = authorized;
        if (body.kind === "thread")
          return {
            ok: true,
            ...writeAttach(
              identity,
              authorized,
              { target: body.target, kind: body.targetKind },
              body.cause,
            ),
          };
        deliverable(
          caller,
          identity.principal.id,
          message,
          body.target,
          body.kind === "message" ? body.external : undefined,
        );
        const about = {
          id: message.id,
          thread: message.thread,
          target: body.target,
        };
        const by = ownSync(caller) ? {} : { syncedBy: identity.principal.id };
        if (body.kind === "message") {
          receipt(`receipt:${message.id}:${body.target}`, [
            {
              type: "message.synced",
              payload: { ...about, external: body.external, ...by },
            },
            ...(body.files !== undefined
              ? [
                  {
                    type: "message.files_synced",
                    payload: { ...about, files: body.files, ...by },
                  },
                ]
              : []),
          ]);
        } else if (body.kind === "files")
          receipt(`files:${message.id}:${body.target}`, [
            {
              type: "message.files_synced",
              payload: { ...about, files: body.files, ...by },
            },
          ]);
        else
          receipt(`failed:${message.id}:${body.target}`, [
            {
              type: "message.sync_failed",
              payload: { ...about, error: body.error },
            },
          ]);
        return { ok: true };
      });
    },
    async syncThread(caller, { thread }) {
      const { principal } = needSync(caller, "look up a sync");
      const synced = s.syncOf(thread);
      if (!synced || !principal.access.can("sync", synced.channel))
        throw notFound(`no thread ${thread} on this board`, "thread_not_found");
      return {
        thread,
        root: ref(synced.root),
        channel: synced.channel,
        targets: [...synced.targets],
        external: { ...synced.external },
      };
    },
    async syncFind(caller, query) {
      const { principal } = needSync(caller, "look up a sync");
      let thread = null;
      let message = null;
      if (query.post !== undefined) {
        const landed = t.byEventId(
          importIdOf(caller, principal.id, query.post),
        );
        if (landed && principal.access.can("sync", landed.channel))
          message = ref(landed.id);
      }
      if (query.thread !== undefined) {
        const key =
          query.message === undefined ? s.threadOf(query.thread) : null;
        const found = key ?? s.threadOf(query.thread);
        const synced = found === null ? null : s.syncOf(found);
        if (synced && principal.access.can("sync", synced.channel))
          thread = found;
        if (query.message !== undefined) {
          const id = s.messageOf(query.thread, query.message);
          const landed = id === null ? null : t.message(id);
          if (landed && principal.access.can("sync", landed.channel))
            message = ref(landed.id);
        }
      }
      return { thread, message };
    },
    async syncCopies(caller, query) {
      const { principal } = needSync(caller, "look up a sync");
      const ids = [
        ...new Set(
          query.message.map(indexOf).filter((id) => id !== null && id > 0),
        ),
      ];
      const everywhere = principal.access.everywhere("sync");
      const copies = s.copiesOf(ids);
      const messages = everywhere ? null : t.messagesAt(ids, t.position());
      const own = ownSync(caller);
      const mine = (copy) =>
        own ? copy.by === undefined : copy.by === principal.id;
      const out = {};
      for (const id of ids) {
        const found = messages?.get(id);
        if (
          everywhere ||
          (found && principal.access.can("sync", found.channel))
        ) {
          out[ref(id)] = Object.fromEntries(
            Object.entries(copies.get(id) ?? {})
              .filter(([, copy]) => mine(copy))
              .map(([target, { by: _by, ...copy }]) => [target, copy]),
          );
        }
      }
      return { copies: out };
    },

    async inboxPush(caller, { key, events }) {
      const { principal } = needSync(caller, "push to an inbox", true);
      for (const { id } of events)
        if (id.length > INBOX_ID_MAX)
          throw badRequest(
            `an inbox event ID is ${INBOX_ID_MAX} characters at most, got ${id.length}`,
          );
      for (const { event } of events) {
        for (const location of [
          event.channel,
          event.thread,
          "subthread" in event ? event.subthread : null,
        ]) {
          if (location !== null && !location.startsWith(`${key}:`))
            throw badRequest(
              `an inbox's platform locations belong to its sync key: ${location} isn't ${key}'s`,
            );
        }
      }
      return ctx.writing(() => {
        const owner = ownSync(caller) ? "" : principal.id;
        for (const { id, event, raw } of events) {
          if (
            first(
              "select 1 as found from board_inbox where owner = ? and sync = ? and event_id = ?",
              owner,
              key,
              clean(id),
            )
          )
            continue;
          const stored = {
            event,
            ...(raw === undefined ? {} : { rawText: JSON.stringify(raw) }),
          };
          exec(
            "insert into board_inbox (owner, sync, event_id, channel, data, created_at) values (?, ?, ?, ?, ?, ?)",
            owner,
            key,
            clean(id),
            clean(event.channel),
            JSON.stringify(stored),
            ctx.clock(),
          );
          // What the inbox keeps is bounded per registrant and sync: the oldest go first.
          exec(
            "delete from board_inbox where owner = ? and sync = ? and id in (select id from board_inbox where owner = ? and sync = ? order by id desc limit -1 offset ?)",
            owner,
            key,
            owner,
            key,
            INBOX_MAX,
          );
          if (!ownSync(caller))
            watch.enqueue(
              owner,
              `@inbox:${key}`,
              event.thread,
              derivedId("board-inbox", owner, key, id),
              { inbox: key, item: stored },
            );
        }
        return { ok: true };
      });
    },
    async inboxNext(caller, { key, limit }) {
      if (ownSync(caller)) return { items: [] };
      const { principal } = needSync(caller, "pull from an inbox", true);
      return {
        items: watch
          .pullInbox(principal.id, key, principal.access, limit ?? 10)
          .map(({ id, thread, lease, attempt, data }) => ({
            id,
            key,
            thread,
            lease,
            attempt,
            event: data.item.event,
            raw:
              data.item.rawText !== undefined
                ? JSON.parse(data.item.rawText)
                : data.item.raw,
          })),
      };
    },
    async inboxAck(caller, { id, lease, error }) {
      const { principal } = needSync(caller, "ack an inbox event", true);
      const result = watch.ack(principal.id, id, { lease, error });
      if (result === "gone")
        throw notFound(
          `no inbox event ${id} is waiting for this token`,
          "no_item",
        );
      if (result === "stale")
        throw new HttpError(
          409,
          "stale_lease",
          "that lease ran out, and the event was pulled again",
        );
      return { ok: true };
    },
    async inbox(caller, { key, channel, limit }) {
      const { principal } = needSync(caller, "read an inbox", true);
      const everywhere = principal.access.everywhere("sync");
      const owners = everywhere ? null : [principal.id];
      const rows = exec(
        "select owner, sync, event_id, channel, data, created_at from board_inbox where sync = ? order by id desc",
        key,
      ).filter(
        (row) =>
          (owners === null || owners.includes(row.owner)) &&
          (channel === undefined || row.channel === channel),
      );
      return {
        events: rows.slice(0, limit ?? 50).map((row) => {
          const stored = JSON.parse(String(row.data));
          return {
            id: row.event_id,
            channel: row.channel,
            createdAt: new Date(Number(row.created_at)).toISOString(),
            sync: key,
            event: stored.event,
            raw:
              stored.rawText !== undefined
                ? JSON.parse(stored.rawText)
                : stored.raw,
          };
        }),
      };
    },
  };

  return { methods, syncEntries };
}
