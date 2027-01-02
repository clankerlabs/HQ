// The board backend: everything one board does, over a small storage seam (`store.ts`), so the same code
// runs in a Durable Object (over `ctx.storage.sql`) and, in tests, in Node (over `node:sqlite`).
//
// The backend is `board()`'s `Backend`: it stores and answers, and board() above it verifies the
// caller, applies the access rules and runs the middleware. A board is one log of events
// (`log.ts`) and the tables that follow from it (`tables.ts`); a message's id is the
// place of its post in the log. Every write of one request happens in one transaction, so a request lands
// whole or not at all.
import {
  type Backend,
  type BoardBinding,
  type Caller,
  HttpError,
  type Identity,
  type ProtocolMethods,
  type ThreadView,
} from "@vercel/board";
import type { Known } from "@vercel/board/access";
import { redactCredentials } from "@clankerlabs/coordinator/board/diff-safety";
import { createAutomations } from "./automations.ts";
import { createDataSchemas } from "./data-schemas.ts";
import { createFeed } from "./feed.ts";
import { createFiles, IMPORT_BYTES_MAX, UPLOAD_BYTES_MAX } from "./files.ts";
import { askerOf, createFilters } from "./filters.ts";
import { createGrants } from "./grants.ts";
import { createInbox } from "./inbox.ts";
import { createLog } from "./log.ts";
import { createMatchQueue } from "./match-queue.ts";
import { actorView, extractMentions, indexOf, ref } from "./model.ts";
import { actorsIn, createPeople } from "./people.ts";
import { type Admit, createSchedules, scheduleAt } from "./schedules.ts";
import { SCHEMA } from "./schema.ts";
import { createStore, type StorageSeam } from "./store.ts";
import {
  badRequest,
  forbidden,
  fromRequest,
  identityOf,
  notFound,
  ownSync,
} from "./support.ts";
import { createSync } from "./sync.ts";
import { createSyncRecords } from "./sync-records.ts";
import { createTeamKnowledge } from "./team-knowledge.ts";
import { createTables, type ThreadPosition } from "./tables.ts";
import {
  checkBatch,
  checkHoldKind,
  checkLease,
  checkNeeds,
  checkOwners,
  checkReason,
  checkResult,
} from "./task-limits.ts";
import { createTasks } from "./tasks.ts";
import { checkMessage } from "./text-limits.ts";
import type { Input, MessageFilter } from "./types.ts";
import { createViews } from "./views.ts";
import { createWatchers } from "./watchers.ts";
import { createWrites, type Listeners, messageNotFound } from "./writes.ts";

/** The protocol version this backend speaks: the pinned package's. A test holds the two together. */
const PROTOCOL_VERSION = "0.64.0";
/** Messages read at a time to find whom a reader may know of. */
const PAGE = 500;
/** How long a wait for a task looks again after: from the first, doubling to the last. A lease that runs out writes nothing to wake it. */
const LOOK_AGAIN_MS = { first: 100, last: 1000 };
const OWN_CODE: Caller = {
  self: null,
  origin: { via: { kind: "client", name: null } },
};

export interface BoardOptions extends Listeners {
  readonly admit?: Admit;
  /** The clock, for tests. */
  readonly now?: () => number;
  /** The most one stored row of a file holds: tests make it small to prove a file spans rows. */
  readonly chunkBytes?: number;
}

const notHere = (code: string, message: string) => async (): Promise<never> => {
  throw new HttpError(501, code, message);
};
const noDirectUploads = notHere(
  "no_direct_uploads",
  `this board's blob store can't take direct uploads, so files are at most ${UPLOAD_BYTES_MAX / 1024 / 1024} MB`,
);
const noManagedSync = notHere(
  "no_managed_sync",
  "this board runs no syncs of its own: Vercel's board does, and a board kept here syncs what board({ sync }) names",
);

/** A cursor of the feed, or a message's id, as the place in the log it names. */
function cursorAt(value: string): number {
  const index = indexOf(value);
  if (index === null)
    throw badRequest(
      `${value} isn't a cursor or a message ID on this board`,
      "invalid_cursor",
    );
  return index;
}
/** Where a page of threads read backward starts: `<last activity>.<thread>`. */
const olderRef = ({ at, id }: ThreadPosition): string => `${at}.${id}`;
function olderAt(value: string): ThreadPosition {
  const [, at, id] = /^(\d{1,15})\.(\d{1,15})$/.exec(value) ?? [];
  if (at === undefined || id === undefined)
    throw badRequest(
      `${value} isn't a page of threads on this board`,
      "invalid_cursor",
    );
  return { at: Number(at), id: Number(id) };
}
/** The message a ref names, or a 404 for one that names nothing here. */
function messageAt(value: string): number {
  const index = indexOf(value);
  if (!index) throw messageNotFound(value);
  return index;
}

/** Written by a profile of a person (an agent, a hook), and not by the person through a page (`web-<host>`, src/board/frontends.ts), whose words are theirs. */
const isAgent = ({ author: { profile } }: Identity): boolean =>
  profile !== null && !profile.startsWith("web-");
/** `input` with the credentials taken out of the text it keeps under `field`. */
const redacted = <T extends object>(input: T, field: keyof T): T => {
  const text = input[field];
  return typeof text === "string"
    ? { ...input, [field]: redactCredentials(text) }
    : input;
};
/**
 * What an agent writes is kept without the credentials in it (`redactCredentials`: exact key shapes, prose
 * untouched), whatever it was sent with: the runner, a tool, the board's own CLI, a scheduled send. Done before
 * the method runs, so a post sent twice is compared as it was kept.
 */
function redacting(methods: ProtocolMethods): ProtocolMethods {
  const clearing =
    <M extends keyof ProtocolMethods>(
      method: M,
      clear: (input: Input<M>) => Input<M>,
    ) =>
    (caller: Caller, input: Input<M>, signal: AbortSignal) =>
      methods[method](
        caller,
        isAgent(identityOf(caller)) ? clear(input) : input,
        signal,
      );
  return {
    ...methods,
    post: clearing("post", (input) => redacted(input, "text")),
    edit: clearing("edit", (input) => redacted(input, "text")),
    schedule: clearing("schedule", (input) => redacted(input, "text")),
    createTask: clearing("createTask", (input) => redacted(input, "text")),
    createTasks: clearing("createTasks", (input) => ({
      ...input,
      tasks: input.tasks.map((task) => redacted(task, "text")),
    })),
    completeTask: clearing("completeTask", (input) =>
      redacted(input, "result"),
    ),
    failTask: clearing("failTask", (input) => redacted(input, "reason")),
    blockTask: clearing("blockTask", (input) => redacted(input, "reason")),
    cancelTask: clearing("cancelTask", (input) => redacted(input, "reason")),
  };
}

/** The backend over `seam`. */
export function createBoardBackend(
  seam: StorageSeam,
  {
    admit,
    now = () => Date.now(),
    chunkBytes,
    ...listeners
  }: BoardOptions = {},
) {
  const store = createStore(seam);
  for (const statement of SCHEMA) store.rows(statement);

  let bound: BoardBinding | null = null;
  const binding = (): BoardBinding => {
    if (!bound)
      throw new Error("this backend serves no board yet: pass it to board()");
    return bound;
  };

  // ---- timers: claim leases and scheduled sends, on the board's one alarm ----------------------

  let timersMoved = false;
  const timersChanged = (): void => {
    timersMoved = true;
  };
  /** Sets the alarm to the earliest timer the board holds, or to none. */
  function rearm(): void {
    timersMoved = false;
    const { at } = store.first<{ at: number | null }>(
      "select min(at) as at from (select at from board_leases union all select next from board_schedules where next is not null)",
    ) ?? { at: null };
    seam.alarm?.set(at);
  }
  /** Runs a write whole, in one transaction, and tells whoever waits for one that it landed. */
  function write<T>(work: () => T): T {
    const result = store.transaction(work);
    log.wake();
    if (timersMoved) rearm();
    void watchers.kick();
    return result;
  }

  // ---- the parts -------------------------------------------------------------------------------

  const tables = createTables(store);
  const people = createPeople(store);
  const records = createSyncRecords(store);
  const log = createLog({ store, now, tables, people, syncRecords: records });
  const views = createViews({ store, people });
  const filters = createFilters({ tables, people });
  const files = createFiles({ store, tables, chunkBytes });
  const feed = createFeed({ now, tables, people, log, views, filters });
  const writes = createWrites({ tables, people, log, views, listeners });
  const tasks = createTasks({
    store,
    now,
    tables,
    log,
    views,
    files,
    filters,
    writes,
    timersChanged,
  });
  const schedules = createSchedules({
    store,
    now,
    tables,
    people,
    writes,
    binding,
    admit,
    write,
    timersChanged,
  });
  const automations = createAutomations({ now, schedules, writes, write });
  const team = createTeamKnowledge({ tables, people, now });
  const grants = createGrants({ store, now, binding });
  const schemas = createDataSchemas(store, now);
  const queue = createMatchQueue(store, now);
  const watchers = createWatchers({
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
  });
  const inbox = createInbox({ store, now, queue });
  const sync = createSync({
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
  });

  /** A thread as `identity` sees it: its root, and its replies after one of its messages, or the newest. */
  function threadView(
    identity: Identity,
    id: number,
    after?: number,
    limit = Infinity,
  ): ThreadView {
    const { access } = identity.principal;
    const found = tables.message(id);
    if (!found || !access.readable(found.channel)) throw messageNotFound(id);
    const [root, ...replies] = views.all(
      access,
      tables.thread(found.re ?? found.id),
    );
    if (!root) throw messageNotFound(id);
    const from =
      after === undefined || ref(after) === root.id
        ? 0
        : replies.findIndex((reply) => reply.id === ref(after)) + 1;
    if (from === 0 && after !== undefined && ref(after) !== root.id)
      throw badRequest(`after: ${after} isn't a message of this thread`);
    const rest = replies.slice(from);
    const shown =
      after === undefined
        ? rest.slice(Math.max(rest.length - limit, 0))
        : rest.slice(0, limit);
    return {
      message: root,
      replies: shown,
      cursor: ref(tables.position()),
      schedules: schedules.list(identity, { root: Number(root.id) }),
    };
  }

  /** Whom somebody who cannot read the whole board may know of: themselves, and whoever a message they can read names. */
  function acquaintances({ principal, actor }: Identity): ReadonlySet<string> {
    const known = new Set([actor.id]);
    const filter: MessageFilter = filters.within({}, principal.access, "read");
    for (let after = 0; ; ) {
      const messages = tables.messages(filter, { after, limit: PAGE });
      for (const id of actorsIn(messages)) known.add(id);
      for (const mention of messages.flatMap(({ text }) =>
        extractMentions(text),
      ))
        if (mention.kind === "actor") known.add(mention.actor);
      if (messages.length < PAGE) return known;
      after = messages.at(-1)?.id ?? after;
    }
  }

  // ---- the protocol ----------------------------------------------------------------------------

  const methods: ProtocolMethods = {
    async discovery() {
      const { url } = binding().handle(OWN_CODE);
      const { id, teamId } = await binding().project();
      return {
        version: PROTOCOL_VERSION,
        url,
        audience: url,
        team_id: teamId,
        project_id: id,
        sync: await sync.entries(),
      };
    },
    async me(caller) {
      const { principal, author, actor } = identityOf(caller);
      const { id, kind, handle, name, avatar, via } = actor;
      return {
        actor: id,
        principal: principal.id,
        kind,
        handle,
        name,
        avatar,
        profile: author.profile,
        ...(via ? { via } : {}),
        expiresAt: principal.expiresAt?.toISOString() ?? null,
        can: principal.access.summary(),
      };
    },
    async actors(caller, { id: only }) {
      const identity = identityOf(caller);
      const known = identity.principal.access.readsAll
        ? null
        : acquaintances(identity);
      const actors = people
        .all()
        .filter(
          ({ id }) => (!only || only.includes(id)) && (!known || known.has(id)),
        )
        .sort((a, b) => a.handle.localeCompare(b.handle))
        .map((actor) => ({ id: actor.id, ...actorView(actor) }));
      return { actors, cursor: ref(tables.position()) };
    },

    // channels and messages
    async channels(caller, { prefix = "", after = "", limit = 100 }) {
      const { access } = identityOf(caller).principal;
      const found = tables
        .channels()
        .filter(
          ({ path }) =>
            access.readable(path) && path.startsWith(prefix) && path > after,
        );
      const channels = found.slice(0, limit);
      return {
        channels,
        cursor: ref(tables.position()),
        next: found.length > limit ? (channels.at(-1)?.path ?? null) : null,
      };
    },
    createChannel: async (caller, { path }) =>
      write(() => writes.createChannel(identityOf(caller), path)),
    async channelMessages(caller, { channel, after, limit = 50 }) {
      const { access } = identityOf(caller).principal;
      const position = tables.position();
      const messages = access.readable(channel)
        ? tables.messages(
            { channel: { path: channel, subtree: false } },
            {
              limit,
              ...(after === undefined ? {} : { after: cursorAt(after) }),
            },
          )
        : [];
      const isPartial = after !== undefined && messages.length === limit;
      return {
        messages: views.all(access, messages),
        cursor: ref((isPartial && messages.at(-1)?.id) || position),
      };
    },
    async threads(caller, { after, before, limit = 50, ...query }) {
      const identity = identityOf(caller);
      const { access } = identity.principal;
      const filter = filters.within(
        filters.toMessageFilter(query, askerOf(identity)),
        access,
        "read",
      );
      const { threads, older } = tables.threads(filter, {
        limit,
        ...(after === undefined ? {} : { after: cursorAt(after) }),
        ...(before === undefined ? {} : { before: olderAt(before) }),
      });
      return {
        threads: views.summaries(access, threads),
        cursor: ref(tables.position()),
        ...(older === undefined ? {} : { older: older && olderRef(older) }),
      };
    },
    message: async (caller, { id, after, limit }) =>
      threadView(
        identityOf(caller),
        messageAt(id),
        after === undefined ? undefined : messageAt(after),
        limit,
      ),
    async posted(caller, { id }) {
      const landed = tables.byEventId(id);
      const message = landed && writes.landedFor(identityOf(caller), landed);
      if (!message)
        throw notFound(`no post of yours has id ${id}`, "post_not_found");
      return { message };
    },
    async post(
      caller,
      { channel, re, text, labels, noSync, id, after, attachments },
    ) {
      checkMessage(text, attachments);
      const identity = identityOf(caller);
      const { principal } = identity;
      return write(() => {
        const place = writes.authorizePost(principal.access, {
          channel,
          re: re === undefined ? undefined : messageAt(re),
          labels,
        });
        writes.checkId(caller, principal.id, id);
        const message = writes.post({
          identity,
          place,
          text,
          labels,
          noSync,
          id,
          // One that is no message of the board names none of the thread either.
          after: after === undefined ? undefined : (indexOf(after) ?? 0),
          attachments: files.findAll(principal, attachments),
          schedule: fromRequest(caller) ? undefined : caller.origin.schedule,
        });
        return { message };
      });
    },
    async edit(caller, { id, text, revision }) {
      checkMessage(text);
      const identity = identityOf(caller);
      write(() =>
        writes.edit(
          identity,
          writes.authorizeOwn(identity, messageAt(id), "edit"),
          { text, revision },
        ),
      );
      return { ok: true };
    },
    async delete(caller, { id, revision }) {
      const identity = identityOf(caller);
      write(() =>
        writes.remove(
          identity,
          writes.authorizeOwn(identity, messageAt(id), "delete"),
          { revision },
        ),
      );
      return { ok: true };
    },
    async react(caller, { id, emoji, remove }) {
      const identity = identityOf(caller);
      write(() =>
        writes.react(
          identity,
          writes.authorizeMessage(
            identity.principal.access,
            "react",
            messageAt(id),
          ),
          { emoji, remove },
        ),
      );
      return { ok: true };
    },
    async label(caller, { id, ...change }) {
      const identity = identityOf(caller);
      write(() =>
        writes.label(
          identity,
          writes.authorizeMessage(
            identity.principal.access,
            "label",
            messageAt(id),
          ),
          change,
        ),
      );
      return { ok: true };
    },
    async events(
      caller,
      { last, after, wait = 0, all = false, ...query },
      signal,
    ) {
      const asked = { filters: query, asker: askerOf(identityOf(caller)), all };
      const from = after === undefined ? undefined : cursorAt(after);
      const { events, cursor } =
        last === undefined
          ? await feed.poll(asked, from, wait * 1000, signal)
          : feed.last(asked, last);
      return { events, cursor: ref(cursor) };
    },

    // files
    async upload(caller, { data, name, type }) {
      const { id, access } = identityOf(caller).principal;
      if (!access.anywhere("post") && !access.anywhere("sync"))
        throw forbidden("this token can't post anywhere, so it can't upload");
      return {
        attachment: write(() =>
          files.save(
            data,
            { name, type, uploadedBy: id },
            ownSync(caller) ? IMPORT_BYTES_MAX : UPLOAD_BYTES_MAX,
          ),
        ),
      };
    },
    async attachment(caller, { id }) {
      const attachment = files.find(identityOf(caller).principal, id);
      return { attachment, data: files.read(attachment) };
    },
    uploadStart: noDirectUploads,
    uploadFinish: noDirectUploads,

    // grants and schemas
    grants: async (caller) => grants.list(identityOf(caller)),
    async createGrant(caller, { lockMeOut, ...input }) {
      const [grant] = await grants.create(
        identityOf(caller),
        [input],
        lockMeOut,
      );
      if (!grant) throw new Error("a grant that was made is gone");
      return { grant };
    },
    createGrants: async (caller, { grants: inputs, lockMeOut }) => ({
      grants: await grants.create(identityOf(caller), inputs, lockMeOut),
    }),
    updateGrant: async (caller, input) =>
      grants.update(identityOf(caller), input),
    revokeGrant: async (caller, input) =>
      grants.revoke(identityOf(caller), input),
    explain: async (caller, query) => grants.explain(identityOf(caller), query),
    schemas: async () => ({ schemas: schemas.list() }),
    schema: async (_caller, { id }) => ({ schema: schemas.get(id) }),
    createSchema: async (caller, input) =>
      schemas.register(identityOf(caller), input),

    // schedules
    async schedule(caller, { re, ...body }) {
      if (!seam.alarm)
        throw new HttpError(
          501,
          "no_scheduler",
          "this board has no scheduler, so it can't send later",
        );
      checkMessage(body.text, body.attachments);
      const identity = identityOf(caller);
      return write(() =>
        schedules.create(
          identity,
          body,
          re === undefined ? undefined : messageAt(re),
          files.findAll(identity.principal, body.attachments),
        ),
      );
    },
    async schedules(caller, { re, ...query }) {
      const identity = identityOf(caller);
      const root =
        re === undefined
          ? undefined
          : writes.authorizeMessage(
              identity.principal.access,
              "read",
              messageAt(re),
            ).message;
      return {
        schedules: schedules.list(identity, {
          ...query,
          root: root && (root.re ?? root.id),
        }),
      };
    },
    cancelSchedule: async (caller, { id }) =>
      write(() => schedules.cancel(identityOf(caller), scheduleAt(id))),

    // tasks
    tasks: async (caller, query) => tasks.list(identityOf(caller), query),
    async createTask(caller, body) {
      if (body.re === undefined)
        checkMessage(body.text ?? "", body.attachments);
      checkNeeds(body.needs ?? []);
      checkLease(body.lease);
      return write(() =>
        tasks.create(
          caller,
          body,
          body.re === undefined ? null : messageAt(body.re),
        ),
      );
    },
    async createTasks(caller, body) {
      checkBatch(body.tasks);
      for (const [at, { text, attachments }] of body.tasks.entries())
        checkMessage(text, attachments, `tasks.${at}.attachments`);
      return write(() => tasks.createBatch(caller, body));
    },
    createdTasks: async (caller, query) =>
      tasks.batch(identityOf(caller), query),
    async claimReadyTask(caller, body, signal) {
      checkLease(body.lease);
      checkOwners(body.from);
      const identity = identityOf(caller);
      const deadline = now() + (body.wait ?? 0) * 1000;
      for (
        let pause = LOOK_AGAIN_MS.first;
        !signal.aborted;
        pause = Math.min(pause * 2, LOOK_AGAIN_MS.last)
      ) {
        const claimed = write(() => tasks.claimNext(identity, body));
        if (claimed) return claimed;
        const left = deadline - now();
        if (left <= 0) break;
        await log.untilWrite(Math.min(pause, left), signal);
      }
      return { task: null };
    },
    async claimTask(caller, { id, ...claim }) {
      checkLease(claim.lease);
      return write(() => tasks.claim(identityOf(caller), messageAt(id), claim));
    },
    async renewTask(caller, { id, lease, ...proof }) {
      checkLease(lease);
      return write(() =>
        tasks.renew(identityOf(caller), messageAt(id), proof, lease),
      );
    },
    releaseTask: async (caller, { id, ...proof }) =>
      write(() =>
        tasks.settle(identityOf(caller), messageAt(id), proof, {
          type: "task.released",
        }),
      ),
    async completeTask(caller, { id, result, ...proof }) {
      checkResult(result);
      return write(() =>
        tasks.settle(identityOf(caller), messageAt(id), proof, {
          type: "task.completed",
          result: result ?? null,
        }),
      );
    },
    async failTask(caller, { id, reason, ...proof }) {
      checkReason(reason);
      return write(() =>
        tasks.settle(identityOf(caller), messageAt(id), proof, {
          type: "task.failed",
          reason,
        }),
      );
    },
    async blockTask(caller, { id, reason, kind, epoch, token }) {
      checkReason(reason);
      checkHoldKind(kind);
      const proof =
        epoch !== undefined && token !== undefined
          ? { epoch, token }
          : undefined;
      return write(() =>
        tasks.block(identityOf(caller), messageAt(id), { reason, kind, proof }),
      );
    },
    unblockTask: async (caller, { id }) =>
      write(() => tasks.unblock(identityOf(caller), messageAt(id))),
    reopenTask: async (caller, { id }) =>
      write(() => tasks.reopen(identityOf(caller), messageAt(id))),
    assignTask: async (caller, { id, for: actor }) =>
      write(() => tasks.assign(identityOf(caller), messageAt(id), actor)),
    async setTaskNeeds(caller, { id, needs }) {
      checkNeeds(needs);
      return write(() =>
        tasks.setNeeds(identityOf(caller), messageAt(id), needs),
      );
    },
    async cancelTask(caller, { id, reason }) {
      checkReason(reason);
      return write(() =>
        tasks.cancel(identityOf(caller), messageAt(id), reason),
      );
    },

    // watchers and sync
    watchers: async (caller) => watchers.list(caller),
    register: async (caller, input) => watchers.register(caller, input),
    matches: async (caller, query, signal) =>
      watchers.matches(caller, query, signal),
    async ack(caller, { id, ...outcome }) {
      watchers.settle(caller, id, outcome);
      return { ok: true };
    },
    typing: async (caller, input) => sync.typing(caller, input),
    readSource: async (caller, input) => sync.readSource(caller, input),
    joinSource: async (caller, input) => sync.joinSource(caller, input),
    synced: async (caller, input) => sync.synced(caller, input),
    linked: async (caller, input) => sync.linked(caller, input),
    syncImport: async (caller, input) => sync.import(caller, input),
    syncReceipt: async (caller, input) => sync.receipt(caller, input),
    syncThread: async (caller, input) => sync.thread(caller, input),
    syncFind: async (caller, input) => sync.find(caller, input),
    syncCopies: async (caller, input) => sync.copies(caller, input),
    inboxPush: async (caller, input) => inbox.push(caller, input),
    inboxNext: async (caller, input) => inbox.next(caller, input),
    inboxAck: async (caller, input) => inbox.settle(caller, input),
    inbox: async (caller, input) => inbox.list(caller, input),
    createSync: noManagedSync,
    syncs: noManagedSync,
    removeSync: noManagedSync,
  };

  return {
    ...redacting(methods),
    routes: [],
    keeps: true,
    trust: grants.trust,
    bind(given: BoardBinding): void {
      if (bound)
        throw new Error(
          "this backend already serves a board: create one per board()",
        );
      bound = given;
    },
    /**
     * Lets a new `board()` take this backend over from the one it serves. A board's URL is made of
     * the gateway's public origin and a `board()` fixes it, so when the origin changes the object
     * serves the same board again at the new one; nothing of the board is rebuilt.
     */
    release(): void {
      bound = null;
    },
    /** What the board does when its alarm fires: ends the claims whose lease ran out, makes the sends that are due, and sets the alarm again. */
    async alarm(): Promise<void> {
      try {
        write(() => tasks.expireDue());
        await schedules.fireDue();
      } finally {
        rearm();
      }
      await watchers.kick();
    },
    /** What a principal may do now, by the board's grants: asked where no request of theirs is at hand. */
    accessNow: (principal: Known) => binding().accessNow(principal),
    /** A person as the board knows them, with what they may do now, or null when that is nothing: for a call that is none of the protocol's. */
    async personIdentity({
      id,
      kind,
      handle,
    }: Known): Promise<Identity | null> {
      const access = await binding().accessNow({ id, kind, handle });
      if (!access) return null;
      const { name = handle, avatar = null } = people.find(id) ?? {};
      return {
        principal: { id, kind, handle, access, expiresAt: null },
        author: { actor: id, principal: id, profile: null },
        actor: { id, kind, handle, name, avatar },
      };
    },
    automations,
    team,
    /** Sets the alarm to the earliest timer the board holds: what a freshly built object calls. */
    rearm,
    /** Matches the events that landed since watchers were last run: what a freshly built object calls. */
    resume: () => watchers.kick(),
  } satisfies Backend & Record<string, unknown>;
}
export type BoardBackend = ReturnType<typeof createBoardBackend>;
