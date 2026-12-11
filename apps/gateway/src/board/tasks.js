// Tasks on a board: a thread with a state, kept on its root. Every write here runs inside one
// transaction (the backend's `writing`), reads the task as the tables have it, decides, and appends
// the events that follow, so of writes that race, one lands and the rest look again. A claim's
// lease is timed on the object's alarm (`board_leases`): `expireDue` ends the ones that ran out.
import { HttpError } from "@vercel/board";
import { authorize, badRequest, conflict, derivedId, duplicateId, forbidden, hashes, hashOf, newToken, notFound, wroteAs } from "./support.js";
import { indexOf, ref, TASK_LABEL } from "./model.js";

const LEASE_CAP_S = 3600;
const FROM_MAX = 32;
const TASK_NOTE_MAX = 1000;
/** What a task completes with: a worker's whole answer, not a line. In bytes of UTF-8. */
const TASK_RESULT_MAX_BYTES = 64 * 1024;
const OPEN_STATES = ["waiting", "ready", "claimed", "blocked"];
/** A timer that fires this early counts as on time. */
const EARLY_MS = 1000;
/** Roots a scan of tasks reads at a time. */
const PAGE = 500;
/** Tasks a walk for a cycle reads before it gives up. */
const NEEDS_WALK_MAX = 500;
const PROFILE = /^[a-z][a-z0-9-]{0,31}$/;
const HOLD_KIND = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const batchTooLarge = (tasks, most) => new HttpError(400, "batch_too_large", `a batch makes ${most} tasks at most, and this one has ${tasks}: send it in parts`);
const notATask = (id) => notFound(`#${id} isn't a task`, "not_a_task");

/** This board's own limits on a task: what a request's shape leaves to the backend. */
export const taskLimits = {
  lease(seconds) {
    if (seconds !== undefined && !(seconds >= 30 && seconds <= LEASE_CAP_S)) throw badRequest(`lease: a lease is 30 to ${LEASE_CAP_S} seconds`);
  },
  needs(refs) {
    if (new Set(refs).size > 20) throw badRequest("needs: a task waits for at most 20 tasks");
  },
  note(what, note) {
    if (typeof note === "string" && note.length > TASK_NOTE_MAX) throw badRequest(`${what}: a task's ${what} is at most ${TASK_NOTE_MAX.toLocaleString("en-US")} characters`);
  },
  /** A completion's result: up to TASK_RESULT_MAX_BYTES, where a reason or a hold's note stays a line. */
  result(result) {
    if (typeof result === "string" && new TextEncoder().encode(result).length > TASK_RESULT_MAX_BYTES) {
      throw badRequest(`result: a task's result is at most ${TASK_RESULT_MAX_BYTES.toLocaleString("en-US")} bytes (64 KB)`);
    }
  },
  kind(kind) {
    if (kind !== undefined && !HOLD_KIND.test(kind)) throw badRequest("kind: a kind is up to 64 lowercase letters, numbers, and _.-");
  },
  from(owners) {
    if ((owners?.length ?? 0) > FROM_MAX) throw badRequest(`from: a claim takes tasks from at most ${FROM_MAX} owners`);
  },
  /** A batch: how many tasks one append makes, and of each what one task holds. */
  batch(tasks) {
    if (tasks.length > 100) throw batchTooLarge(tasks.length, 100);
    for (const [at, task] of tasks.entries()) {
      if (task.key !== undefined && task.key.length > 64) throw badRequest(`tasks.${at}.key: a task's key is at most 64 characters`);
      if (new Set(task.needs?.map((need) => (typeof need === "string" ? `id ${need}` : `key ${need.key}`))).size > 20) throw badRequest(`tasks.${at}.needs: a task waits for at most 20 tasks`);
    }
  },
};

/**
 * For each task of a batch, the batch's tasks it waits for, by their place in it. A `problem`
 * instead when two tasks share a `key`, a task waits for a `key` no task has or for itself, or
 * tasks wait for each other: such a batch cannot be made.
 */
function batchPlan(tasks) {
  const named = new Map();
  for (const [at, task] of tasks.entries()) {
    if (task.key === undefined) continue;
    if (named.has(task.key)) return { problem: `two tasks of the batch have the key ${JSON.stringify(task.key)}` };
    named.set(task.key, at);
  }
  const inside = [];
  for (const [at, task] of tasks.entries()) {
    const waits = new Set();
    for (const need of task.needs ?? []) {
      if (typeof need === "string") continue;
      const found = named.get(need.key);
      if (found === undefined) return { problem: `no task of the batch has the key ${JSON.stringify(need.key)}` };
      if (found === at) return { problem: `the task with the key ${JSON.stringify(need.key)} waits for itself` };
      waits.add(found);
    }
    inside.push([...waits]);
  }
  const state = new Uint8Array(tasks.length);
  for (let start = 0; start < tasks.length; start++) {
    if (state[start] !== 0) continue;
    const path = [{ at: start, next: 0 }];
    state[start] = 1;
    while (path.length > 0) {
      const top = path.at(-1);
      const need = inside[top.at][top.next++];
      if (need === undefined) {
        state[top.at] = 2;
        path.pop();
      } else if (state[need] === 1) {
        return { problem: `the tasks with the keys ${path.slice(path.findIndex((step) => step.at === need)).map((step) => JSON.stringify(tasks[step.at].key)).join(", ")} wait for each other` };
      } else if (state[need] === 0) {
        state[need] = 1;
        path.push({ at: need, next: 0 });
      }
    }
  }
  return { inside };
}

/** A lease asked for in seconds, as this board gives it, in milliseconds. */
const leaseOf = (seconds) => Math.min(seconds ?? 900, LEASE_CAP_S) * 1000;
const finished = (task) => task.state === "completed" || task.state === "failed" || task.state === "canceled";
/** Whether `value` is shaped like an ID, `<where it's from>:<who>`, as every principal's and actor's is. */
const isId = (value) => /^[^\s:]+:\S+$/.test(value);

/** The actor a task is assigned to: one of its owner's (`<owner>+<profile>`), or null for anyone who may claim it. */
function ownActor(owner, actor) {
  if (actor === undefined || actor === null) return null;
  if (!actor.startsWith(`${owner}+`) || !PROFILE.test(actor.slice(owner.length + 1))) throw badRequest(`for: a task is assigned to one of its owner's profiles, ${owner}+<profile>, got ${actor}`);
  return actor;
}

/**
 * The task methods over what the backend gives them (`ctx`): its tables, its clock, its log's
 * `append`, and the checks every write shares.
 */
export function createTasks(ctx) {
  const { t, clock } = ctx;
  const root = (id) => t.message(id);

  /** Whether a task's claim has run out its lease: it is claimable at once, whatever its label still says. */
  const lapsed = (task, at) => task.state === "claimed" && Date.parse(task.claim.until) <= at;
  /** A task's state as claims and lists take it: a claim whose lease has run out is ready. */
  const stateNow = (task, at) => (lapsed(task, at) ? "ready" : task.state);

  /** Arms the lease's timer: the object's alarm wakes at the earliest of them. */
  const arm = (id, epoch, until) => ctx.armLease(id, epoch, Date.parse(until));

  /** A message the caller may read: a 404 otherwise, as if it were not there. */
  function readable(access, id) {
    const message = root(id);
    if (!message || !access.readable(message.channel)) throw notFound(`message not found: #${id}`, "message_not_found");
    return message;
  }
  function taskOf(access, id) {
    const message = readable(access, id);
    if (!message.task) throw notATask(id);
    return message;
  }

  /** One write to the message `id`: `decide` gets it as it is, throws what refuses the write, and returns the events to append. Answers the message as the write left it. */
  function change(identity, id, decide) {
    const found = root(id);
    if (!found) throw notFound(`message not found: #${id}`, "message_not_found");
    const events = decide(found);
    if (events.length > 0) {
      ctx.recordSeen(identity);
      for (const event of events) ctx.append(event.type, event.payload, event.id);
    }
    return root(id);
  }
  const changeTask = (identity, id, decide) =>
    change(identity, id, (found) => {
      if (!found.task) throw notATask(id);
      return decide(found);
    });
  const shown = (identity, message) => ctx.view(identity, message);

  const ownedBy = (task, identity) => wroteAs(identity, { principal: task.owner, actor: task.by });
  /**
   * Whether the caller changes a task as its owner: `manage` in its channel, or the owner while it
   * may still write there. A principal's profiles share its credential, so a profile changes only the
   * tasks it made, and the principal itself any of them.
   */
  function owns(identity, message) {
    const { access } = identity.principal;
    if (access.can("manage", message.channel)) return;
    if (ownedBy(message.task, identity) && (access.can("post", message.channel) || access.can("label", message.channel))) return;
    throw new HttpError(403, "task_not_owned", `#${message.id} is someone else's task: its owner as itself, the profile that made it, or manage in ${message.channel}, changes it`);
  }
  /** Refuses a write whose claim is over: released, settled, held, taken over, or past its lease. It never says who holds the task now. */
  function fenced(message, proof) {
    const { task } = message;
    if (!(task.state === "claimed" && task.epoch === proof.epoch && Date.parse(task.claim.until) > clock() && hashes(proof.token, task.claim.token))) {
      throw conflict("claim_lost", `this claim on #${message.id} is over: claim it again`);
    }
  }
  /** Whether `identity` is who a task is assigned to: its owner's principal, writing as that actor. */
  const assignedTo = (task, identity) => task.for === identity.actor.id && task.owner === identity.principal.id;
  /** Refuses a claim of a task that cannot be claimed now, by `identity`. */
  function claimable(message, identity) {
    const { task } = message;
    if (task.state === "waiting") throw conflict("task_waiting", `#${message.id} waits for ${task.needs.map((need) => `#${need}`).join(", ")}`);
    if (task.state === "blocked") throw conflict("task_blocked", `#${message.id} is held for a person: ${task.blocked.reason}`);
    if (finished(task)) throw conflict("task_finished", `#${message.id} is ${task.state}`);
    if (task.for !== null && !assignedTo(task, identity)) throw conflict("task_assigned", `#${message.id} is assigned to ${task.for}`);
    if (task.state === "claimed" && !lapsed(task, clock())) throw conflict("task_claimed", `#${message.id} is claimed until ${task.claim.until}`);
  }
  /** A claim of a task as it stands, by `identity`: the events, and what the claim answers. A claim whose lease ran out expires in the same append. */
  function claiming(message, task, identity, lease, token) {
    // A caller may choose its claim's token (a retry names the same one); a short one would be guessed by anyone who can claim.
    if (typeof token !== "string" || token.length < 16) throw badRequest("token: a claim token is at least 16 characters");
    const about = { id: message.id, thread: message.thread };
    const epoch = (task?.epoch ?? 0) + 1;
    const until = new Date(clock() + leaseOf(lease)).toISOString();
    return {
      events: [
        ...(task?.state === "claimed" ? [{ type: "task.expired", payload: { ...about, epoch: task.epoch } }] : []),
        { type: "task.claimed", payload: { ...about, epoch, until, token: hashOf(token), by: identity.author } },
      ],
      claim: { epoch, token, until },
    };
  }

  // ---- what a task waits for -----------------------------------------------------------------

  const invalidNeed = (value, why) => badRequest(`needs: #${value} ${why}`, "invalid_needs");
  /** The messages `refs` name, each by the ref that named it: one that names none, or `self`, is refused. */
  function namedNeeds(refs, self) {
    const named = new Map();
    for (const value of refs ?? []) {
      const id = indexOf(value);
      if (id === null || id === 0) throw invalidNeed(value, "isn't a task");
      if (id === self) throw invalidNeed(value, "is the task itself: it can't wait for itself");
      named.set(id, value);
    }
    return named;
  }
  /** The tasks `named` names among `found`, and whether they have all completed. One that is not a task, or that the caller cannot read, is refused alike. */
  function needsAmong(access, named, found) {
    for (const [id, value] of named) {
      const need = found.get(id);
      if (!need?.task || !access.readable(need.channel)) throw invalidNeed(value, "isn't a task");
      if (need.task.state === "canceled") throw invalidNeed(value, "was canceled: it can never complete");
    }
    const ids = [...named.keys()];
    return { ids, completed: ids.every((id) => found.get(id).task.state === "completed") };
  }
  const foundNow = (ids) => new Map(ids.flatMap((id) => (root(id) ? [[id, root(id)]] : [])));
  const needsAt = (access, refs, self) => {
    const named = namedNeeds(refs, self);
    return needsAmong(access, named, foundNow([...named.keys()]));
  };
  /**
   * Refuses prerequisites that would make task `id` wait for itself: one that waits for it already,
   * through however many tasks. It walks what the `added` ones need a level at a time, and gives up
   * past `NEEDS_WALK_MAX` tasks: a change it cannot check is refused too. A completed task a caller
   * reads is not followed: everything behind it has completed, and `id` has not.
   */
  function acyclic(access, id, added) {
    const from = new Map(added.map((need) => [need, need]));
    for (let level = [...added]; level.length > 0; ) {
      const next = [];
      for (const at of level) {
        const message = root(at);
        const task = message?.task;
        if (!task || (task.state === "completed" && access.readable(message.channel))) continue;
        for (const need of task.needs) {
          if (need === id) throw invalidNeed(from.get(at), `waits for #${id} already: they would wait for each other`);
          if (from.has(need)) continue;
          from.set(need, from.get(at));
          next.push(need);
        }
      }
      if (from.size > NEEDS_WALK_MAX) throw invalidNeed(added[0], `has more than ${NEEDS_WALK_MAX} tasks behind it and the others: too many to check that none waits for #${id}`);
      level = next;
    }
  }
  /** Whether every task `task` waits for has completed, leaving out `but`, which is completing now. */
  function satisfied(task, but) {
    return task.needs.filter((id) => id !== but).every((id) => root(id)?.task?.state === "completed");
  }
  /** Every root that wears `board.task` as one of `states` and matches `filter`, oldest first. */
  function* rootsAt(filter, states) {
    const labels = [...(filter.labels ?? []), { key: TASK_LABEL, values: states }];
    for (let after = 0; ; ) {
      const page = t.roots({ ...filter, labels }, { after, limit: PAGE });
      for (const { root: found } of page.threads) if (found.task) yield found;
      if (page.threads.length < PAGE) return;
      after = page.threads.at(-1).root.id;
    }
  }
  /** `task.ready` for each task that waited only for `id`, which is completing: its dependents, in the same append. */
  function readied(id) {
    const events = [];
    for (const found of rootsAt({}, ["waiting"])) {
      if (found.task.needs.includes(id) && satisfied(found.task, id)) events.push({ type: "task.ready", payload: { id: found.id, thread: found.thread } });
    }
    return events;
  }

  // ---- who sees what -------------------------------------------------------------------------

  /** `filter`, narrowed to the channels where `access` gives `permission` among those the board has. */
  function within(filter, access, permission) {
    if (access.everywhere(permission)) return filter;
    const { channel, ...rest } = filter;
    const inside = (path) => !channel || path === channel.path || (channel.subtree && path.startsWith(`${channel.path}/`));
    return { ...rest, channels: t.channels().map((found) => found.path).filter((path) => inside(path) && access.can(permission, path)) };
  }
  /** The IDs a handle or an ID names, itself included: an owner or an assignee the board has yet to see write is still found by its ID. */
  function named(value) {
    const who = ctx.authorOf(value, { me: null });
    return new Set([value, ...who.actors, ...who.principals]);
  }
  /** The owner a claim's `from` names: the principal with that ID. A handle is how someone shows, and several can show the same. */
  function ownerFrom(value) {
    if (isId(value)) return value;
    throw badRequest(`from: ${value} is a handle, which several can share: name the owner by ID`, "invalid_from");
  }

  /** A claim of the oldest ready task there that the caller takes, or null when there is none now. */
  function claimNext(identity, input, signal) {
    const { principal } = identity;
    const subtree = input.channel.endsWith("/");
    const channel = { path: subtree ? input.channel.slice(0, -1) : input.channel, subtree };
    if (!subtree) authorize(principal.access, "label", channel.path);
    else if (!principal.access.anywhere("label")) throw forbidden("this token can't label anywhere, so it can't claim a task");
    const filter = within(
      { channel, labels: Object.entries(input.label ?? {}).map(([key, value]) => ({ key, values: [value] })) },
      principal.access,
      "label",
    );
    if (filter.channels?.length === 0) return null;
    const owners = new Set([principal.id]);
    for (const value of input.from ?? []) owners.add(ownerFrom(value));
    const now = clock();
    let pool = null;
    let mine = null;
    for (const found of rootsAt(filter, ["ready", "claimed"])) {
      const { task } = found;
      if (stateNow(task, now) !== "ready") continue;
      if (assignedTo(task, identity)) {
        mine = found;
        break;
      }
      if (task.for === null && pool === null && owners.has(task.owner)) pool = found;
    }
    const found = mine ?? pool;
    if (!found || signal.aborted) return null;
    const token = input.token ?? newToken();
    const { events, claim } = claiming(found, found.task, identity, input.lease, token);
    ctx.recordSeen(identity);
    for (const event of events) ctx.append(event.type, event.payload);
    arm(found.id, claim.epoch, claim.until);
    return { root: root(found.id), claim };
  }

  /** What a new task's root needs written right after it: `task.created`, `task.ready`, and its claim when it asks for one. */
  function startEvents(message, identity, input, needs, assigned, token) {
    const about = { id: message.id, thread: message.thread };
    const waits = needs.ids.length > 0 && !needs.completed;
    const events = [{ type: "task.created", payload: { ...about, needs: needs.ids, for: assigned, by: identity.author } }];
    if (needs.ids.length > 0 && !waits) events.push({ type: "task.ready", payload: about });
    let claim = null;
    if (input.claim) {
      const claimed = claiming(message, null, identity, input.lease, token);
      events.push(...claimed.events);
      claim = claimed.claim;
    }
    return { events, claim };
  }
  const refuseClaim = (input, needs, assigned, identity, what, message) => {
    const waits = needs.ids.length > 0 && !needs.completed;
    if (input.claim && waits) throw conflict("task_waiting", `${what} would wait for ${needs.ids.map((id) => `#${id}`).join(", ")}: ${message}`);
    if (input.claim && assigned !== null && assigned !== identity.actor.id) throw conflict("task_assigned", `${what} would be assigned to ${assigned}: ${message}`);
  };

  /** Makes the thread rooted at `id` a task, as it is: `label` in its channel, and the caller's principal owns it. */
  function adopt(identity, id, input) {
    const { principal } = identity;
    ctx.authorizeMessage(principal.access, "label", id);
    const assigned = ownActor(principal.id, input.for);
    const token = input.token ?? newToken();
    let claim = null;
    const message = change(identity, id, (found) => {
      claim = null;
      if (found.re !== null) throw badRequest(`#${id} is a reply: a task is a thread, so name its root, #${found.re}`);
      if (found.deleted) throw badRequest("message was deleted", "message_deleted");
      if (found.task) throw conflict("already_a_task", `#${id} is a task already`);
      const needs = needsAt(principal.access, input.needs, id);
      refuseClaim(input, needs, assigned, identity, `#${id}`, "it wasn't made a task");
      const started = startEvents(found, identity, input, needs, assigned, token);
      claim = started.claim;
      return started.events;
    });
    if (claim) arm(id, claim.epoch, claim.until);
    return { task: shown(identity, message), ...(claim ? { claim } : {}) };
  }

  /** The batch a caller made under an `id`, found by the IDs its events carry, as a post is by its own. */
  function landedBatch(identity, rootOf, asked) {
    const first = t.byEventId(rootOf(0));
    if (!first) return { not: "made" };
    const tasks = [];
    for (let at = 0, landed = first; landed; landed = t.byEventId(rootOf(++at))) {
      const mine = ctx.landedFor(identity, landed);
      if (!mine) return { not: "yours" };
      tasks.push(mine);
    }
    if (asked !== undefined) {
      const made = ctx.exec("select event_id from board_events where idx = ?", first.id + 1)[0];
      if (made?.event_id !== asked) return { not: "asked" };
    }
    return { tasks };
  }
  const batchRoot = (id, at) => derivedId("board-batch", id, String(at));
  const batchAsked = (id, request) => derivedId("board-batch-request", id, request);

  return {
    /** Tasks the caller reads, oldest first, a page at a time. */
    list(identity, query) {
      const { principal, actor } = identity;
      const wanted = query.state ?? "open";
      const states = wanted === "all" ? null : wanted === "open" ? OPEN_STATES : wanted === "ready" ? ["ready", "claimed"] : [wanted];
      const base = ctx.toMessageFilter(
        {
          ...(query.channel !== undefined ? { channel: query.channel } : {}),
          ...(query.by !== undefined ? { by: query.by } : {}),
          ...(query.label ? { label: query.label } : {}),
        },
        { me: { id: actor.id, handle: actor.handle }, access: principal.access },
      );
      const filter = within({ ...base, labels: [...(base.labels ?? []), { key: TASK_LABEL, values: states }] }, principal.access, "read");
      const owners = query.owner === undefined ? null : named(query.owner);
      const assignees = query.for === undefined ? null : named(query.for);
      const needed = query.needs === undefined ? null : (indexOf(query.needs) ?? -1);
      const now = clock();
      const matches = ({ task }) =>
        (wanted === "all" || wanted === "open" || stateNow(task, now) === wanted) &&
        (owners === null || owners.has(task.owner)) &&
        (assignees === null || (task.for !== null && assignees.has(task.for))) &&
        (needed === null || task.needs.includes(needed));
      const limit = query.limit ?? 50;
      const found = [];
      let last = 0;
      if (query.after !== undefined) {
        const at = indexOf(query.after);
        if (at === null) throw badRequest(`${query.after} isn't a cursor or a message ID on this board`, "invalid_cursor");
        last = at;
      }
      let position = t.position();
      scan: for (let more = filter.channels?.length !== 0; more; ) {
        const page = t.roots(filter, { after: last, limit: PAGE });
        position = page.position;
        more = page.threads.length === PAGE;
        for (const thread of page.threads) {
          last = thread.root.id;
          if (thread.root.task && matches(thread.root)) found.push(thread);
          if (!query.latest && found.length === limit) break scan;
        }
      }
      const cursor = !query.latest && found.length === limit ? last : Math.max(last, position);
      const activeAt = (thread) => (thread.last ?? thread.root).createdAt;
      const kept = query.latest ? found.sort((a, b) => activeAt(a).localeCompare(activeAt(b))).slice(-limit) : found;
      const messages = kept.flatMap((thread) => (thread.last ? [thread.root, thread.last] : [thread.root]));
      const reader = ctx.readerFor(principal.access, messages);
      const actors = ctx.actorMap(ctx.authorsOf(messages));
      return {
        tasks: kept.map((thread) => ({ message: ctx.viewOf(thread.root, actors, reader), replies: thread.replies, last: thread.last && ctx.viewOf(thread.last, actors, reader) })),
        cursor: ref(cursor),
      };
    },

    /** A new task: a thread started as one, or a thread that was there made one. */
    createTask(caller, body) {
      const identity = ctx.identityOf(caller);
      const { principal } = identity;
      const about = { needs: body.needs, for: body.for, claim: body.claim, lease: body.lease, token: body.token };
      if (body.re !== undefined) return adopt(identity, ctx.messageAt(body.re), about);
      const proofs = ctx.authorizePost(principal.access, { channel: body.channel, labels: body.labels });
      ctx.ownId(caller, principal, body.id);
      const attachments = ctx.attachmentsFor(principal, body.attachments);
      const assigned = ownActor(principal.id, about.for);
      if (about.claim) authorize(principal.access, "label", body.channel);
      const token = about.token ?? newToken();
      const along = (row) => {
        const message = { id: row.index, thread: row.payload.thread };
        const needs = needsAt(principal.access, about.needs, null);
        refuseClaim(about, needs, assigned, identity, "the task", "nothing was made");
        for (const event of startEvents(message, identity, about, needs, assigned, token).events) ctx.append(event.type, event.payload);
      };
      const task = ctx.writePost({ attachments, identity, proofs, channel: body.channel, text: body.text ?? "", labels: body.labels, noSync: body.noSync, id: body.id, along });
      if (!task.task) throw duplicateId();
      const held = root(indexOf(task.id))?.task;
      if (!about.claim || !held?.claim || !hashes(token, held.claim.token)) return { task };
      arm(indexOf(task.id), held.epoch, held.claim.until);
      return { task, claim: { epoch: held.epoch, token, until: held.claim.until } };
    },

    /** Several new tasks in one write: their roots, each with the events that make it a task, all or none. */
    createTasks(caller, body) {
      const identity = ctx.identityOf(caller);
      const { principal } = identity;
      const proofs = ctx.authorizePost(principal.access, { channel: body.channel, labels: body.tasks.find((task) => Object.keys(task.labels ?? {}).length > 0)?.labels });
      ctx.ownId(caller, principal, body.id);
      const assigned = body.tasks.map((task) => ownActor(principal.id, task.for));
      const plan = batchPlan(body.tasks);
      if ("problem" in plan) throw badRequest(`needs: ${plan.problem}`, "invalid_needs");
      const { inside } = plan;
      const refs = body.tasks.map((task) => namedNeeds((task.needs ?? []).filter((need) => typeof need === "string"), null));
      const attachments = body.tasks.map((task) => ctx.attachmentsFor(principal, task.attachments));
      const { id } = body;
      const asked = id !== undefined ? batchAsked(id, body.request ?? "") : undefined;
      if (id !== undefined) {
        const found = landedBatch(identity, (at) => batchRoot(id, at), asked);
        if ("not" in found && found.not !== "made") throw duplicateId();
        if ("tasks" in found) return { tasks: found.tasks };
      }
      ctx.recordSeen(identity);
      const found = foundNow([...new Set(refs.flatMap((named) => [...named.keys()]))]);
      const needs = refs.map((named) => needsAmong(principal.access, named, found));
      const readyAt = needs.map(({ ids, completed }, at) => ids.length > 0 && completed && inside[at].length === 0);
      const rootIds = body.tasks.map((_task, at) => (id !== undefined ? batchRoot(id, at) : crypto.randomUUID()));
      const indexes = [];
      for (let at = 0, next = t.position() + 1; at < body.tasks.length; at++) {
        indexes.push(next);
        next += 1 + (readyAt[at] ? 2 : 1);
      }
      const tasks = body.tasks.map((task, at) => {
        const along = (row) => {
          const about = { id: row.index, thread: row.payload.thread };
          const waitsFor = [...needs[at].ids, ...inside[at].map((other) => indexes[other])];
          const first = at === 0 && asked !== undefined ? asked : undefined;
          ctx.append("task.created", { ...about, needs: waitsFor, for: assigned[at], by: identity.author }, first);
          if (readyAt[at]) ctx.append("task.ready", about);
        };
        return ctx.writePost({ attachments: attachments[at], identity, proofs, channel: body.channel, text: task.text, labels: task.labels, noSync: task.noSync, id: rootIds[at], along });
      });
      return { tasks };
    },

    /** The caller's own batch made under `id`, its tasks' roots as they are now. */
    createdTasks(caller, { id, request }) {
      const identity = ctx.identityOf(caller);
      const found = landedBatch(identity, (at) => batchRoot(id, at), request !== undefined ? batchAsked(id, request) : undefined);
      if ("tasks" in found) return found;
      if (found.not === "asked") throw duplicateId();
      throw notFound(`no batch of yours has id ${id}`, "batch_not_found");
    },

    /** Claims a task: `label` in its channel, whoever owns it. With the token of the claim that holds it now, it answers that claim as it is. */
    claim(identity, id, lease, sent) {
      const { principal } = identity;
      const { channel } = taskOf(principal.access, id);
      authorize(principal.access, "label", channel);
      const token = sent ?? newToken();
      let claim;
      const message = changeTask(identity, id, (found) => {
        const { task } = found;
        if (sent !== undefined && task.state === "claimed" && !lapsed(task, clock()) && hashes(sent, task.claim.token)) {
          claim = { epoch: task.epoch, token, until: task.claim.until };
          return [];
        }
        claimable(found, identity);
        const claimed = claiming(found, found.task, identity, lease, token);
        claim = claimed.claim;
        return claimed.events;
      });
      arm(id, claim.epoch, claim.until);
      return { task: shown(identity, message), claim };
    },
    /** The caller's claim of the oldest ready task there, or none: waits are the backend's, which calls this again as the board changes. */
    claimNext,

    /** Extends a claim's lease from now. */
    renew(identity, id, proof, lease) {
      taskOf(identity.principal.access, id);
      let until = "";
      const message = changeTask(identity, id, (found) => {
        fenced(found, proof);
        until = new Date(clock() + leaseOf(lease)).toISOString();
        return [{ type: "task.renewed", payload: { id, thread: found.thread, epoch: proof.epoch, until, by: identity.author } }];
      });
      arm(id, proof.epoch, until);
      return { task: shown(identity, message), until };
    },
    /** What ends a claim, by the claim: released, completed, or failed. A completion readies the tasks that waited only for it. */
    settle(identity, id, proof, how) {
      taskOf(identity.principal.access, id);
      const message = changeTask(identity, id, (found) => {
        fenced(found, proof);
        const about = { id, thread: found.thread, epoch: proof.epoch, by: identity.author };
        if (how.type === "task.released") return [{ type: "task.released", payload: about }];
        if (how.type === "task.failed") return [{ type: "task.failed", payload: { ...about, reason: how.reason } }];
        return [{ type: "task.completed", payload: { ...about, result: how.result } }, ...readied(id)];
      });
      return { task: shown(identity, message) };
    },
    /** Holds a task for a person. A claimed task's hold is its claim's, which it ends; otherwise its owner's, or `manage`'s. */
    block(identity, id, input) {
      const found = taskOf(identity.principal.access, id);
      if (!input.proof) owns(identity, found);
      const { proof } = input;
      const message = changeTask(identity, id, (current) => {
        if (proof) fenced(current, proof);
        else {
          const state = stateNow(current.task, clock());
          if (state === "claimed") throw conflict("task_claimed", `#${id} is claimed until ${current.task.claim.until}: only its claim holds it`);
          if (state === "blocked") throw conflict("task_blocked", `#${id} is held already: ${current.task.blocked.reason}`);
          if (finished(current.task)) throw conflict("task_finished", `#${id} is ${current.task.state}`);
        }
        return [{ type: "task.blocked", payload: { id, thread: current.thread, kind: input.kind ?? null, reason: input.reason, by: identity.author } }];
      });
      return { task: shown(identity, message) };
    },
    /** Lifts a hold: back to ready, or to waiting while a task it needs has not completed. One that is not held is left as it is. */
    unblock(identity, id) {
      owns(identity, taskOf(identity.principal.access, id));
      const message = changeTask(identity, id, (found) => {
        if (finished(found.task)) throw conflict("task_finished", `#${id} is ${found.task.state}`);
        if (found.task.state !== "blocked") return [];
        const about = { id, thread: found.thread };
        const ready = found.task.needs.length > 0 && satisfied(found.task);
        return [{ type: "task.unblocked", payload: { ...about, by: identity.author } }, ...(ready ? [{ type: "task.ready", payload: about }] : [])];
      });
      return { task: shown(identity, message) };
    },
    /** Makes a failed task ready again, in place, so what waits for it still does. One that is open is left as it is. */
    reopen(identity, id) {
      owns(identity, taskOf(identity.principal.access, id));
      const message = changeTask(identity, id, (found) => {
        if (found.task.state === "completed" || found.task.state === "canceled") throw conflict("task_finished", `#${id} is ${found.task.state}`);
        return found.task.state === "failed" ? [{ type: "task.reopened", payload: { id, thread: found.thread, by: identity.author } }] : [];
      });
      return { task: shown(identity, message) };
    },
    /** Assigns a task to one of its owner's actors, or with null to anyone who may claim it. A claim it has stays. */
    assign(identity, id, actor) {
      const found = taskOf(identity.principal.access, id);
      owns(identity, found);
      const assigned = ownActor(found.task.owner, actor);
      const message = changeTask(identity, id, (current) => {
        if (finished(current.task)) throw conflict("task_finished", `#${id} is ${current.task.state}`);
        return current.task.for === assigned ? [] : [{ type: "task.assigned", payload: { id, thread: current.thread, for: assigned, by: identity.author } }];
      });
      return { task: shown(identity, message) };
    },
    /**
     * Replaces what a task waits for, for its owner or `manage`, while no one holds it and it is not
     * finished. They are checked as a new task's are, and must leave it waiting for no task that waits
     * for it. `task.ready` follows when they have all completed; with none it is ready.
     */
    needs(identity, id, refs) {
      const { principal } = identity;
      owns(identity, taskOf(principal.access, id));
      const message = changeTask(identity, id, (found) => {
        const { task } = found;
        if (finished(task)) throw conflict("task_finished", `#${id} is ${task.state}`);
        const over = lapsed(task, clock());
        if (task.state === "claimed" && !over) throw conflict("task_claimed", `#${id} is claimed until ${task.claim.until}: what it needs changes once no one holds it`);
        const needs = needsAt(principal.access, refs, id);
        if (needs.ids.length === task.needs.length && needs.ids.every((need) => task.needs.includes(need))) return [];
        acyclic(principal.access, id, needs.ids.filter((need) => !task.needs.includes(need)));
        const about = { id, thread: found.thread };
        return [
          ...(over ? [{ type: "task.expired", payload: { ...about, epoch: task.epoch } }] : []),
          { type: "task.needs_changed", payload: { ...about, needs: needs.ids, by: identity.author } },
          ...(needs.ids.length > 0 && needs.completed && task.state !== "blocked" ? [{ type: "task.ready", payload: about }] : []),
        ];
      });
      return { task: shown(identity, message) };
    },
    /** Cancels a task that has not completed, ending any claim. What waits for it keeps waiting. */
    cancel(identity, id, reason) {
      owns(identity, taskOf(identity.principal.access, id));
      const message = changeTask(identity, id, (found) => {
        if (found.task.state === "completed" || found.task.state === "canceled") throw conflict("task_finished", `#${id} is ${found.task.state}`);
        return [{ type: "task.canceled", payload: { id, thread: found.thread, reason, by: identity.author } }];
      });
      return { task: shown(identity, message) };
    },

    /** Ends the claims whose lease has run out, in the caller's transaction: what the object's alarm does. Answers how many timers it read. */
    expireDue() {
      const now = clock();
      const rows = ctx.exec("select task, epoch from board_leases where at <= ? order by at, task", now + EARLY_MS);
      for (const row of rows) {
        const id = Number(row.task);
        const epoch = Number(row.epoch);
        ctx.exec("delete from board_leases where task = ? and epoch = ?", id, epoch);
        const found = root(id);
        const task = found?.task;
        if (!found || !task || task.state !== "claimed" || task.epoch !== epoch) continue;
        if (Date.parse(task.claim.until) - now > EARLY_MS) arm(id, epoch, task.claim.until);
        else ctx.append("task.expired", { id, thread: found.thread, epoch });
      }
      return rows.length;
    },
  };
}
