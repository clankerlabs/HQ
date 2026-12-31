// Tasks on a board: a thread with a state, kept on its root. Every write here runs inside one
// transaction, reads the task as the tables have it, decides, and appends the events that follow, so
// of writes that race, one lands and the rest look again. A claim's lease is timed on the board's
// alarm (`board_leases`): `expireDue` ends the ones that ran out.
import {
  type Caller,
  HttpError,
  type Identity,
  type MessageView,
  type TaskClaim,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import type { Files } from "./files.ts";
import { askerOf, type FilterReader, scopeOf } from "./filters.ts";
import type { Log } from "./log.ts";
import { indexOf, ref, TASK_LABEL } from "./model.ts";
import type { Store } from "./store.ts";
import {
  authorize,
  badRequest,
  conflict,
  derivedId,
  duplicateId,
  forbidden,
  hashes,
  hashOf,
  identityOf,
  newToken,
  notFound,
  wroteAs,
} from "./support.ts";
import type { Tables } from "./tables.ts";
import { LEASE_MAX_S, planBatch } from "./task-limits.ts";
import type {
  ClaimProof,
  Input,
  Message,
  MessageFilter,
  NewEvent,
  Output,
  Task,
  TaskState,
  ThreadSummary,
} from "./types.ts";
import type { Views } from "./views.ts";
import { messageNotFound, type Writes } from "./writes.ts";

const LEASE_DEFAULT_S = 900;
const OPEN_STATES: readonly TaskState[] = [
  "waiting",
  "ready",
  "claimed",
  "blocked",
];
/** A timer that fires this early counts as on time. */
const EARLY_MS = 1000;
/** Roots a scan of tasks reads at a time. */
const PAGE = 500;
/** Tasks a walk for a cycle reads before it gives up. */
const NEEDS_WALK_MAX = 500;
const PROFILE = /^[a-z][a-z0-9-]{0,31}$/;

/** A message that is a task. */
type TaskMessage = Message & { task: Task };
/** The tasks one waits for, and whether they have all completed. */
interface Needs {
  readonly ids: readonly number[];
  readonly completed: boolean;
}
/** What a new task is asked to be, beside its message. */
type TaskOptions = Pick<
  Input<"createTask">,
  "needs" | "for" | "claim" | "lease" | "token"
>;
type Started = {
  readonly events: readonly NewEvent[];
  readonly claim?: TaskClaim;
};
/** How the holder of a claim ends it. */
export type Settlement =
  | { readonly type: "task.released" }
  | { readonly type: "task.completed"; readonly result: string | null }
  | { readonly type: "task.failed"; readonly reason: string };

const leaseMs = (seconds = LEASE_DEFAULT_S): number =>
  Math.min(seconds, LEASE_MAX_S) * 1000;
const isTask = (message: Message): message is TaskMessage =>
  message.task !== undefined;
const isFinished = ({ state }: Task): boolean =>
  state === "completed" || state === "failed" || state === "canceled";
/** Whether a claim has run out its lease: the task is claimable at once, whatever its label still says. */
const isLapsed = ({ state, claim }: Task, now: number): boolean =>
  state === "claimed" && !!claim && Date.parse(claim.until) <= now;
/** A task's state as claims and lists take it: one whose lease has run out is ready. */
const stateNow = (task: Task, now: number): TaskState =>
  isLapsed(task, now) ? "ready" : task.state;
const waits = ({ ids, completed }: Needs): boolean =>
  ids.length > 0 && !completed;
const isReady = ({ ids, completed }: Needs): boolean =>
  ids.length > 0 && completed;
const list = (ids: readonly number[]): string =>
  ids.map((id) => `#${id}`).join(", ");

const isClaimed = ({ id, task }: TaskMessage, rest = ""): HttpError =>
  conflict(
    "task_claimed",
    `#${id} is claimed until ${task.claim?.until}${rest}`,
  );
const isOver = ({ id, task }: TaskMessage): HttpError =>
  conflict("task_finished", `#${id} is ${task.state}`);
const invalidNeed = (
  value: string | number | undefined,
  why: string,
): HttpError => badRequest(`needs: #${value} ${why}`, "invalid_needs");

/** The actor a task is assigned to: one of its owner's (`<owner>+<profile>`), or null for anyone who may claim it. */
function assigneeOf(
  owner: string,
  actor: string | null | undefined,
): string | null {
  if (actor === undefined || actor === null) return null;
  if (
    !actor.startsWith(`${owner}+`) ||
    !PROFILE.test(actor.slice(owner.length + 1))
  )
    throw badRequest(
      `for: a task is assigned to one of its owner's profiles, ${owner}+<profile>, got ${actor}`,
    );
  return actor;
}
/** The owner a claim's `from` names, by id: a handle is how someone shows, and several can show the same. */
function ownerFrom(value: string): string {
  if (/^[^\s:]+:\S+$/.test(value)) return value;
  throw badRequest(
    `from: ${value} is a handle, which several can share: name the owner by ID`,
    "invalid_from",
  );
}
/** Whether `identity` is who a task is assigned to: its owner's principal, writing as that actor. */
const isAssignedTo = (task: Task, { principal, actor }: Identity): boolean =>
  task.for === actor.id && task.owner === principal.id;

interface Parts {
  readonly store: Store;
  readonly now: () => number;
  readonly tables: Tables;
  readonly log: Log;
  readonly views: Views;
  readonly files: Files;
  readonly filters: FilterReader;
  readonly writes: Writes;
  /** Says that a timer changed, for the board to set its alarm by. */
  readonly timersChanged: () => void;
}

export function createTasks({
  store,
  now,
  tables,
  log,
  views,
  files,
  filters,
  writes,
  timersChanged,
}: Parts) {
  const viewOf = ({ principal }: Identity, message: Message): MessageView =>
    views.one(principal.access, message);

  /** Times a claim's lease: one row per claim, replaced by a renewal. */
  function timeLease(
    id: number,
    { epoch, until }: Pick<TaskClaim, "epoch" | "until">,
  ): void {
    store.rows(
      "insert or replace into board_leases (task, epoch, at) values (?, ?, ?)",
      id,
      epoch,
      Date.parse(until),
    );
    timersChanged();
  }
  /** The task `id` as it is, for one who may read it: a 404 otherwise, as if it were not there. */
  function taskOf(id: number, access: Access): TaskMessage {
    const message = tables.message(id);
    if (!message || !access.readable(message.channel))
      throw messageNotFound(id);
    if (!isTask(message)) throw notFound(`#${id} isn't a task`, "not_a_task");
    return message;
  }
  /** Writes the events a change of a task came to, none for one that is left as it is, and answers the task after it. */
  function change(
    identity: Identity,
    id: number,
    events: readonly NewEvent[],
  ): { task: MessageView } {
    if (events.length > 0) {
      writes.noteWriter(identity);
      log.appendAll(events);
    }
    return { task: viewOf(identity, writes.messageOf(id)) };
  }

  /**
   * The task `id`, for one who changes it as its owner: `manage` in its channel, or the owner while it
   * may still write there. A principal's profiles share its credential, so a profile changes only the
   * tasks it made, and the principal itself any of them.
   */
  function ownTask(identity: Identity, id: number): TaskMessage {
    const { access } = identity.principal;
    const message = taskOf(id, access);
    const { channel, task } = message;
    if (access.can("manage", channel)) return message;
    if (
      wroteAs(identity, { principal: task.owner, actor: task.by }) &&
      (access.can("post", channel) || access.can("label", channel))
    )
      return message;
    throw new HttpError(
      403,
      "task_not_owned",
      `#${id} is someone else's task: its owner as itself, the profile that made it, or manage in ${channel}, changes it`,
    );
  }
  /** The task `id`, for the holder of a claim: refused once the claim is over (released, settled, held, taken over, or past its lease). It never says who holds the task now. */
  function heldTask(
    identity: Identity,
    id: number,
    { epoch, token }: ClaimProof,
  ): TaskMessage {
    const message = taskOf(id, identity.principal.access);
    const { task } = message;
    const holds =
      task.state === "claimed" &&
      task.epoch === epoch &&
      task.claim &&
      Date.parse(task.claim.until) > now() &&
      hashes(token, task.claim.token);
    if (!holds)
      throw conflict(
        "claim_lost",
        `this claim on #${id} is over: claim it again`,
      );
    return message;
  }
  /** Refuses a claim of a task that cannot be claimed now, by `identity`. */
  function checkClaimable(message: TaskMessage, identity: Identity): void {
    const { id, task } = message;
    if (task.state === "waiting")
      throw conflict("task_waiting", `#${id} waits for ${list(task.needs)}`);
    if (task.state === "blocked")
      throw conflict(
        "task_blocked",
        `#${id} is held for a person: ${task.blocked?.reason}`,
      );
    if (isFinished(task)) throw isOver(message);
    if (task.for !== null && !isAssignedTo(task, identity))
      throw conflict("task_assigned", `#${id} is assigned to ${task.for}`);
    if (task.state === "claimed" && !isLapsed(task, now()))
      throw isClaimed(message);
  }
  /** A claim of a task as it stands, or of a new one: its events, and what the claim answers. A claim whose lease ran out expires with it. */
  function claiming(
    about: { readonly id: number; readonly thread: string },
    task: Task | null,
    identity: Identity,
    lease: number | undefined,
    token: string,
  ): Required<Started> {
    // A caller may choose its claim's token (a retry names the same one); a short one would be guessed by anyone who can claim.
    if (token.length < 16)
      throw badRequest("token: a claim token is at least 16 characters");
    const epoch = (task?.epoch ?? 0) + 1;
    const until = new Date(now() + leaseMs(lease)).toISOString();
    return {
      events: [
        ...(task?.state === "claimed"
          ? [
              {
                type: "task.expired" as const,
                payload: { ...about, epoch: task.epoch },
              },
            ]
          : []),
        {
          type: "task.claimed",
          payload: {
            ...about,
            epoch,
            until,
            token: hashOf(token),
            by: identity.author,
          },
        },
      ],
      claim: { epoch, token, until },
    };
  }

  // ---- what a task waits for -----------------------------------------------------------------

  /** The messages `refs` name, each by the ref that named it: one that names none, or the task itself, is refused. */
  function namedNeeds(
    refs: readonly string[],
    self: number | null,
  ): Map<number, string> {
    return new Map(
      refs.map((value) => {
        const id = indexOf(value);
        if (id === null || id === 0) throw invalidNeed(value, "isn't a task");
        if (id === self)
          throw invalidNeed(
            value,
            "is the task itself: it can't wait for itself",
          );
        return [id, value];
      }),
    );
  }
  /** The tasks `named` names as they are now. One that is not a task, or that the caller cannot read, is refused alike. */
  function needsOf(access: Access, named: ReadonlyMap<number, string>): Needs {
    let completed = true;
    for (const [id, value] of named) {
      const need = tables.message(id);
      if (!need?.task || !access.readable(need.channel))
        throw invalidNeed(value, "isn't a task");
      if (need.task.state === "canceled")
        throw invalidNeed(value, "was canceled: it can never complete");
      completed &&= need.task.state === "completed";
    }
    return { ids: [...named.keys()], completed };
  }
  /**
   * Refuses prerequisites that would make task `id` wait for itself: one that waits for it already,
   * through however many tasks. It walks what the `added` ones need a level at a time, and gives up
   * past `NEEDS_WALK_MAX` tasks: a change it cannot check is refused too. A completed task a caller
   * reads is not followed: everything behind it has completed, and `id` has not.
   */
  function checkAcyclic(
    access: Access,
    id: number,
    added: readonly number[],
  ): void {
    const from = new Map(added.map((need) => [need, need]));
    for (let level = added; level.length > 0; ) {
      const next: number[] = [];
      for (const at of level) {
        const message = tables.message(at);
        if (
          !message?.task ||
          (message.task.state === "completed" &&
            access.readable(message.channel))
        )
          continue;
        const origin = from.get(at) ?? at;
        for (const need of message.task.needs) {
          if (need === id)
            throw invalidNeed(
              origin,
              `waits for #${id} already: they would wait for each other`,
            );
          if (from.has(need)) continue;
          from.set(need, origin);
          next.push(need);
        }
      }
      if (from.size > NEEDS_WALK_MAX)
        throw invalidNeed(
          added[0],
          `has more than ${NEEDS_WALK_MAX} tasks behind it and the others: too many to check that none waits for #${id}`,
        );
      level = next;
    }
  }
  /** Whether every task `task` waits for has completed, leaving out `but`, which is completing now. */
  const isSatisfied = (task: Task, but?: number): boolean =>
    task.needs.every(
      (id) => id === but || tables.message(id)?.task?.state === "completed",
    );
  /** Every task in one of `states` that matches `filter`, oldest first. */
  function* tasksIn(
    filter: MessageFilter,
    states: readonly TaskState[],
  ): Generator<TaskMessage> {
    const labels = [
      ...(filter.labels ?? []),
      { key: TASK_LABEL, values: states },
    ];
    for (let after = 0; ; ) {
      const page = tables.roots({ ...filter, labels }, after, PAGE);
      for (const { root } of page) if (isTask(root)) yield root;
      if (page.length < PAGE) return;
      after = page.at(-1)?.root.id ?? after;
    }
  }
  /** What the completion of `id` readies: each task that waited only for it. */
  const readiedBy = (id: number): NewEvent[] =>
    [...tasksIn({}, ["waiting"])]
      .filter(({ task }) => task.needs.includes(id) && isSatisfied(task, id))
      .map((found) => ({
        type: "task.ready",
        payload: { id: found.id, thread: found.thread },
      }));

  // ---- new tasks -----------------------------------------------------------------------------

  /** What makes a message a task, right after it: `task.created`, `task.ready`, and its claim when it asks for one. `what` and `outcome` word a refusal. */
  function starting(
    about: { readonly id: number; readonly thread: string },
    identity: Identity,
    options: TaskOptions,
    token: string,
    what: string,
    outcome: string,
  ): Started {
    const { principal, actor, author } = identity;
    const assignee = assigneeOf(principal.id, options.for);
    const needs = needsOf(
      principal.access,
      namedNeeds(options.needs ?? [], about.id),
    );
    const events: NewEvent[] = [
      {
        type: "task.created",
        payload: { ...about, needs: needs.ids, for: assignee, by: author },
      },
    ];
    if (isReady(needs)) events.push({ type: "task.ready", payload: about });
    if (!options.claim) return { events };
    if (waits(needs))
      throw conflict(
        "task_waiting",
        `${what} would wait for ${list(needs.ids)}: ${outcome}`,
      );
    if (assignee !== null && assignee !== actor.id)
      throw conflict(
        "task_assigned",
        `${what} would be assigned to ${assignee}: ${outcome}`,
      );
    const { claim, events: claimed } = claiming(
      about,
      null,
      identity,
      options.lease,
      token,
    );
    return { events: [...events, ...claimed], claim };
  }
  /** Makes the thread rooted at `id` a task, as it is: `label` in its channel, and the caller's principal owns it. */
  function adopt(
    identity: Identity,
    id: number,
    options: TaskOptions,
  ): Output<"createTask"> {
    const { message } = writes.authorizeMessage(
      identity.principal.access,
      "label",
      id,
    );
    if (message.re !== null)
      throw badRequest(
        `#${id} is a reply: a task is a thread, so name its root, #${message.re}`,
      );
    if (message.deleted)
      throw badRequest("message was deleted", "message_deleted");
    if (message.task)
      throw conflict("already_a_task", `#${id} is a task already`);
    const { events, claim } = starting(
      { id, thread: message.thread },
      identity,
      options,
      options.token ?? newToken(),
      `#${id}`,
      "it wasn't made a task",
    );
    const made = change(identity, id, events);
    if (!claim) return made;
    timeLease(id, claim);
    return { ...made, claim };
  }

  /** The id of each root of a batch made under `id`, and of its request: a retry finds them by it. */
  const batchRootId = (id: string, at: number): string =>
    derivedId("board-batch", id, String(at));
  const batchRequestId = (id: string, request: string): string =>
    derivedId("board-batch-request", id, request);
  /** The batch a caller made under `id`: its roots, or null when there is none of theirs. One made for another request is refused. */
  function landedBatch(
    identity: Identity,
    id: string,
    request: string | undefined,
  ): MessageView[] | null {
    const roots: Message[] = [];
    for (
      let root = tables.byEventId(batchRootId(id, 0));
      root;
      root = tables.byEventId(batchRootId(id, roots.length))
    )
      roots.push(root);
    const [first] = roots;
    if (!first) return null;
    const shown = roots.flatMap(
      (root) => writes.landedFor(identity, root) ?? [],
    );
    if (shown.length < roots.length) return null;
    // The event right after the first root was made under the request's own id.
    if (
      request !== undefined &&
      log.between(first.id + 1, first.id + 1)[0]?.id !==
        batchRequestId(id, request)
    )
      throw duplicateId();
    return shown;
  }

  return {
    /** Tasks the caller reads, oldest first, a page at a time; `latest` answers the ones active last instead. */
    list(
      { principal, ...identity }: Identity,
      query: Input<"tasks">,
    ): Output<"tasks"> {
      const { access } = principal;
      const { state = "open", limit = 50, latest = false } = query;
      const states =
        state === "all"
          ? null
          : state === "open"
            ? OPEN_STATES
            : state === "ready"
              ? (["ready", "claimed"] as const)
              : [state];
      const asked = filters.toMessageFilter(
        { channel: query.channel, by: query.by, label: query.label },
        askerOf({ principal, ...identity }),
      );
      const filter = filters.within(
        {
          ...asked,
          labels: [
            ...(asked.labels ?? []),
            { key: TASK_LABEL, values: states },
          ],
        },
        access,
        "read",
      );
      const owners =
        query.owner === undefined ? null : filters.idsOf(query.owner);
      const assignees =
        query.for === undefined ? null : filters.idsOf(query.for);
      const needed =
        query.needs === undefined ? null : (indexOf(query.needs) ?? -1);
      const at = now();
      const matches = ({ task }: Message): boolean =>
        !!task &&
        (state === "all" || state === "open" || stateNow(task, at) === state) &&
        (!owners || owners.has(task.owner)) &&
        (!assignees || (task.for !== null && assignees.has(task.for))) &&
        (needed === null || task.needs.includes(needed));

      let after = query.after === undefined ? 0 : indexOf(query.after);
      if (after === null)
        throw badRequest(
          `${query.after} isn't a cursor or a message ID on this board`,
          "invalid_cursor",
        );
      const position = tables.position();
      const found: ThreadSummary[] = [];
      let isFull = false;
      for (let more = filter.channels?.length !== 0; more && !isFull; ) {
        const page = tables.roots(filter, after, PAGE);
        more = page.length === PAGE;
        for (const thread of page) {
          after = thread.root.id;
          if (matches(thread.root)) found.push(thread);
          isFull = !latest && found.length === limit;
          if (isFull) break;
        }
      }
      const activeAt = ({ root, last }: ThreadSummary): string =>
        (last ?? root).createdAt;
      const kept = latest
        ? found
            .sort((a, b) => activeAt(a).localeCompare(activeAt(b)))
            .slice(-limit)
        : found;
      return {
        tasks: views.summaries(access, kept),
        cursor: ref(isFull ? after : Math.max(after, position)),
      };
    },

    /** A new task: a thread started as one, or a thread that was there made one. */
    create(
      caller: Caller,
      body: Input<"createTask">,
      re: number | null,
    ): Output<"createTask"> {
      const identity = identityOf(caller);
      if (re !== null) return adopt(identity, re, body);
      const { principal } = identity;
      const place = writes.authorizePost(principal.access, {
        channel: body.channel,
        labels: body.labels,
      });
      writes.checkId(caller, principal.id, body.id);
      if (body.claim) authorize(principal.access, "label", place.channel);
      const token = body.token ?? newToken();
      const task = writes.post({
        identity,
        place,
        text: body.text ?? "",
        labels: body.labels,
        noSync: body.noSync,
        id: body.id,
        attachments: files.findAll(principal, body.attachments),
        along: (posted) =>
          log.appendAll(
            starting(
              posted,
              identity,
              body,
              token,
              "the task",
              "nothing was made",
            ).events,
          ),
      });
      if (!task.task) throw duplicateId();
      // A retry of one that landed gets the task, and its claim only with the token that made it.
      const id = Number(task.id);
      const held = tables.message(id)?.task;
      if (!body.claim || !held?.claim || !hashes(token, held.claim.token))
        return { task };
      const claim = { epoch: held.epoch, token, until: held.claim.until };
      timeLease(id, claim);
      return { task, claim };
    },

    /** Several new tasks in one write: their roots, each with the events that make it a task, all or none. */
    createBatch(
      caller: Caller,
      { channel, tasks, id, request }: Input<"createTasks">,
    ): Output<"createTasks"> {
      const identity = identityOf(caller);
      const { principal, author } = identity;
      const place = writes.authorizePost(principal.access, {
        channel,
        labels: tasks.find((task) => Object.keys(task.labels ?? {}).length > 0)
          ?.labels,
      });
      writes.checkId(caller, principal.id, id);
      const inside = planBatch(tasks);
      const planned = tasks.map((task) => ({
        task,
        assignee: assigneeOf(principal.id, task.for),
        named: namedNeeds(
          (task.needs ?? []).filter((need) => typeof need === "string"),
          null,
        ),
        attachments: files.findAll(principal, task.attachments),
      }));
      const landed =
        id === undefined ? null : landedBatch(identity, id, request ?? "");
      if (landed) return { tasks: landed };
      // Someone else's batch under this id, or one of the caller's that they may not see: neither is made again.
      if (id !== undefined && tables.byEventId(batchRootId(id, 0)))
        throw duplicateId();
      writes.noteWriter(identity);
      const needs = planned.map(({ named }) =>
        needsOf(principal.access, named),
      );
      const isReadyAtOnce = needs.map(
        (one, at) => isReady(one) && !inside[at]?.length,
      );
      // A task may wait for a later one of the batch, so each root's place in the log is counted before any is written: a
      // post, its `task.created`, and its `task.ready` when it has one.
      let next = tables.position() + 1;
      const places = isReadyAtOnce.map((ready) => {
        const place = next;
        next += ready ? 3 : 2;
        return place;
      });
      const made = planned.map(({ task, assignee, attachments }, at) =>
        writes.post({
          identity,
          place,
          text: task.text,
          labels: task.labels,
          noSync: task.noSync,
          id: id === undefined ? undefined : batchRootId(id, at),
          attachments,
          along: (posted) => {
            const waitsFor = [
              ...(needs[at]?.ids ?? []),
              ...(inside[at] ?? []).flatMap((other) => places[other] ?? []),
            ];
            log.append(
              "task.created",
              { ...posted, needs: waitsFor, for: assignee, by: author },
              at === 0 && id !== undefined
                ? batchRequestId(id, request ?? "")
                : undefined,
            );
            if (isReadyAtOnce[at]) log.append("task.ready", posted);
          },
        }),
      );
      return { tasks: made };
    },
    /** The caller's own batch made under `id`, its tasks' roots as they are now. */
    batch(
      identity: Identity,
      { id, request }: Input<"createdTasks">,
    ): Output<"createdTasks"> {
      const tasks = landedBatch(identity, id, request);
      if (!tasks)
        throw notFound(`no batch of yours has id ${id}`, "batch_not_found");
      return { tasks };
    },

    // ---- claims ------------------------------------------------------------------------------

    /** Claims a task: `label` in its channel, whoever owns it. With the token of the claim that holds it now, it answers that claim as it is. */
    claim(
      identity: Identity,
      id: number,
      { lease, token }: Pick<Input<"claimTask">, "lease" | "token">,
    ): Output<"claimTask"> {
      const message = taskOf(id, identity.principal.access);
      const { task, channel } = message;
      authorize(identity.principal.access, "label", channel);
      if (
        token !== undefined &&
        task.claim &&
        !isLapsed(task, now()) &&
        hashes(token, task.claim.token)
      ) {
        return {
          task: viewOf(identity, message),
          claim: { epoch: task.epoch, token, until: task.claim.until },
        };
      }
      checkClaimable(message, identity);
      const { events, claim } = claiming(
        { id, thread: message.thread },
        task,
        identity,
        lease,
        token ?? newToken(),
      );
      timeLease(id, claim);
      return { ...change(identity, id, events), claim };
    },
    /** A claim of the oldest ready task there that the caller takes (one assigned to it goes first), or null when there is none now. */
    claimNext(
      identity: Identity,
      { channel, label = {}, from = [], lease, token }: Input<"claimReadyTask">,
    ): { readonly task: MessageView; readonly claim: TaskClaim } | null {
      const { access, id: principal } = identity.principal;
      const scope = scopeOf(channel);
      if (!scope.subtree) authorize(access, "label", scope.path);
      else if (!access.anywhere("label"))
        throw forbidden(
          "this token can't label anywhere, so it can't claim a task",
        );
      const labels = Object.entries(label).map(([key, value]) => ({
        key,
        values: [value],
      }));
      const filter = filters.within(
        { channel: scope, labels },
        access,
        "label",
      );
      if (filter.channels?.length === 0) return null;
      const owners = new Set([principal, ...from.map(ownerFrom)]);
      let next: TaskMessage | null = null;
      for (const message of tasksIn(filter, ["ready", "claimed"])) {
        if (stateNow(message.task, now()) !== "ready") continue;
        if (isAssignedTo(message.task, identity)) {
          next = message;
          break;
        }
        if (
          !next &&
          message.task.for === null &&
          owners.has(message.task.owner)
        )
          next = message;
      }
      if (!next) return null;
      const { events, claim } = claiming(
        { id: next.id, thread: next.thread },
        next.task,
        identity,
        lease,
        token ?? newToken(),
      );
      timeLease(next.id, claim);
      return { ...change(identity, next.id, events), claim };
    },
    /** Extends a claim's lease from now. */
    renew(
      identity: Identity,
      id: number,
      proof: ClaimProof,
      lease: number | undefined,
    ): Output<"renewTask"> {
      const { thread } = heldTask(identity, id, proof);
      const { epoch } = proof;
      const until = new Date(now() + leaseMs(lease)).toISOString();
      timeLease(id, { epoch, until });
      return {
        ...change(identity, id, [
          {
            type: "task.renewed",
            payload: { id, thread, epoch, until, by: identity.author },
          },
        ]),
        until,
      };
    },
    /** What ends a claim, by the claim. A completion readies the tasks that waited only for it. */
    settle(
      identity: Identity,
      id: number,
      proof: ClaimProof,
      settlement: Settlement,
    ): { task: MessageView } {
      const { thread } = heldTask(identity, id, proof);
      const about = { id, thread, epoch: proof.epoch, by: identity.author };
      const { type, ...outcome } = settlement;
      const event = { type, payload: { ...about, ...outcome } } as NewEvent<
        Settlement["type"]
      >;
      return change(identity, id, [
        event,
        ...(type === "task.completed" ? readiedBy(id) : []),
      ]);
    },
    /** Ends the claims whose lease has run out: what the board's alarm does. */
    expireDue(): void {
      const at = now();
      for (const { task: id, epoch } of store.rows<{
        task: number;
        epoch: number;
      }>(
        "select task, epoch from board_leases where at <= ? order by at, task",
        at + EARLY_MS,
      )) {
        store.rows(
          "delete from board_leases where task = ? and epoch = ?",
          id,
          epoch,
        );
        const message = tables.message(id);
        const { claim } =
          message?.task?.epoch === epoch ? message.task : { claim: null };
        if (!message || !claim) continue;
        if (Date.parse(claim.until) - at > EARLY_MS)
          timeLease(id, { epoch, until: claim.until });
        else log.append("task.expired", { id, thread: message.thread, epoch });
      }
    },

    // ---- what its owner does with it ---------------------------------------------------------

    /** Holds a task for a person. A claimed task's hold is its claim's, which it ends; otherwise its owner's, or `manage`'s. */
    block(
      identity: Identity,
      id: number,
      {
        reason,
        kind,
        proof,
      }: {
        readonly reason: string;
        readonly kind?: string | undefined;
        readonly proof?: ClaimProof | undefined;
      },
    ): { task: MessageView } {
      const message = proof
        ? heldTask(identity, id, proof)
        : ownTask(identity, id);
      if (!proof) {
        const state = stateNow(message.task, now());
        if (state === "claimed")
          throw isClaimed(message, ": only its claim holds it");
        if (state === "blocked")
          throw conflict(
            "task_blocked",
            `#${id} is held already: ${message.task.blocked?.reason}`,
          );
        if (isFinished(message.task)) throw isOver(message);
      }
      return change(identity, id, [
        {
          type: "task.blocked",
          payload: {
            id,
            thread: message.thread,
            kind: kind ?? null,
            reason,
            by: identity.author,
          },
        },
      ]);
    },
    /** Lifts a hold: back to ready, or to waiting while a task it needs has not completed. One that is not held is left as it is. */
    unblock(identity: Identity, id: number): { task: MessageView } {
      const message = ownTask(identity, id);
      const { task, thread } = message;
      if (isFinished(task)) throw isOver(message);
      if (task.state !== "blocked") return change(identity, id, []);
      const ready: NewEvent[] =
        task.needs.length > 0 && isSatisfied(task)
          ? [{ type: "task.ready", payload: { id, thread } }]
          : [];
      return change(identity, id, [
        {
          type: "task.unblocked",
          payload: { id, thread, by: identity.author },
        },
        ...ready,
      ]);
    },
    /** Makes a failed task ready again, in place, so what waits for it still does. One that is open is left as it is. */
    reopen(identity: Identity, id: number): { task: MessageView } {
      const message = ownTask(identity, id);
      const { state } = message.task;
      if (state === "completed" || state === "canceled") throw isOver(message);
      return change(
        identity,
        id,
        state === "failed"
          ? [
              {
                type: "task.reopened",
                payload: { id, thread: message.thread, by: identity.author },
              },
            ]
          : [],
      );
    },
    /** Assigns a task to one of its owner's actors, or with null to anyone who may claim it. A claim it has stays. */
    assign(
      identity: Identity,
      id: number,
      actor: string | null,
    ): { task: MessageView } {
      const message = ownTask(identity, id);
      const assignee = assigneeOf(message.task.owner, actor);
      if (isFinished(message.task)) throw isOver(message);
      return change(
        identity,
        id,
        message.task.for === assignee
          ? []
          : [
              {
                type: "task.assigned",
                payload: {
                  id,
                  thread: message.thread,
                  for: assignee,
                  by: identity.author,
                },
              },
            ],
      );
    },
    /**
     * Replaces what a task waits for, while no one holds it and it is not finished. They are checked as
     * a new task's are, and must leave it waiting for no task that waits for it. `task.ready` follows
     * when they have all completed; with none it is ready.
     */
    setNeeds(
      identity: Identity,
      id: number,
      refs: readonly string[],
    ): { task: MessageView } {
      const { access } = identity.principal;
      const message = ownTask(identity, id);
      const { task, thread } = message;
      if (isFinished(task)) throw isOver(message);
      const lapsed = isLapsed(task, now());
      if (task.state === "claimed" && !lapsed)
        throw isClaimed(
          message,
          ": what it needs changes once no one holds it",
        );
      const needs = needsOf(access, namedNeeds(refs, id));
      const added = needs.ids.filter((need) => !task.needs.includes(need));
      if (added.length === 0 && needs.ids.length === task.needs.length)
        return change(identity, id, []);
      checkAcyclic(access, id, added);
      const about = { id, thread };
      return change(identity, id, [
        ...(lapsed
          ? [
              {
                type: "task.expired" as const,
                payload: { ...about, epoch: task.epoch },
              },
            ]
          : []),
        {
          type: "task.needs_changed",
          payload: { ...about, needs: needs.ids, by: identity.author },
        },
        ...(isReady(needs) && task.state !== "blocked"
          ? [{ type: "task.ready" as const, payload: about }]
          : []),
      ]);
    },
    /** Cancels a task that has not completed, ending any claim. What waits for it keeps waiting. */
    cancel(
      identity: Identity,
      id: number,
      reason: string,
    ): { task: MessageView } {
      const message = ownTask(identity, id);
      const { state } = message.task;
      if (state === "completed" || state === "canceled") throw isOver(message);
      return change(identity, id, [
        {
          type: "task.canceled",
          payload: { id, thread: message.thread, reason, by: identity.author },
        },
      ]);
    },
  };
}
