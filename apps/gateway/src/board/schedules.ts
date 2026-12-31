// Scheduled messages: a row per schedule in `board_schedules`, its next send timed on the board's
// alarm. A send posts as the schedule's creator through board() (so the middleware sees it as any
// post), under an id derived from the schedule and the send, so one that lands twice posts once.
import {
  type Board,
  type BoardBinding,
  BoardError,
  duration,
  HttpError,
  type Identity,
  type ScheduleView,
} from "@vercel/board";
import type { Access, Known } from "@vercel/board/access";
import { transition } from "@clankerlabs/common/core/lifecycle";
import { messageOf as errorMessage } from "../shared/http.ts";
import { nextTime, type Repeat } from "./automations.ts";
import type { TokenReference } from "./caller.ts";
import {
  type ActorMap,
  authorView,
  actorView,
  indexOf,
  ref,
  scheduleRef,
} from "./model.ts";
import type { People } from "./people.ts";
import { scheduleLifecycle, scheduleState } from "./schedule-lifecycle.ts";
import type { Store } from "./store.ts";
import {
  authorize,
  badRequest,
  blindText,
  deploymentIdentity,
  derivedId,
  notFound,
  wroteAs,
} from "./support.ts";
import type { Tables } from "./tables.ts";
import type {
  Actor,
  Attachment,
  Author,
  Input,
  Labels,
  Output,
} from "./types.ts";
import type { Writes } from "./writes.ts";

/** A timer that fires this early counts as on time. */
const EARLY_MS = 1000;
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;
/** How many sends the board makes each time it wakes. */
const DUE_MAX = 100;
/** How many times a send that fails is tried before the schedule is given up. */
const SEND_TRIES = 5;
const RETRY_MS = 30_000;
/** How long a send waits when what it needs to know (its creator's access) could not be read: not the send's own failure. */
const OUTAGE_RETRY_MS = 60_000;
const SYSTEM = deploymentIdentity("board:schedule", "schedule");

/** A schedule as its row keeps it; `scheduleState` reads what state it is in. Times are in ms. */
export interface Schedule {
  readonly id: number;
  readonly channel: string;
  readonly re: number | null;
  readonly text: string;
  readonly labels: Labels;
  readonly noSync: boolean;
  readonly attachments: Attachment[];
  readonly first: number;
  readonly every: number | null;
  readonly until: number | null;
  readonly times: number | null;
  /** The days and the time of day of an automation. */
  readonly repeat?: Repeat;
  /** Whom it posts as, and the token it was made with. */
  readonly as: {
    readonly author: Author;
    readonly principal: Known;
    readonly actor: Actor;
  };
  readonly token?: TokenReference;
  readonly createdAt: string;
  readonly blind: boolean;
  readonly sent: number;
  readonly next: number | null;
  readonly last: number | null;
  readonly canceled: { readonly by: Author; readonly reason: string } | null;
  /** Why an automation is off: null when its person turned it off. */
  readonly off?: { readonly reason: string | null } | null;
  readonly failures: number;
}
export type NewSchedule = Omit<
  Schedule,
  "id" | "createdAt" | "next" | "sent" | "last" | "canceled" | "failures"
>;
/** The host's own answer to whether somebody is still let in, asked of whoever a schedule posts as. A throw means it cannot say now. */
export type Admit = (
  principal: Known,
  token: TokenReference | null,
) => Promise<{ readonly ok: boolean }>;

/** What a send needs to know could not be read: no failure of the send, so it is tried again without counting against the schedule. */
class AccessUnreadable extends Error {
  override readonly name = "AccessUnreadable";
}
const readable = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (e) {
    throw new AccessUnreadable(errorMessage(e), { cause: e });
  }
};

/** A principal as the board keeps it: enough to work out its access again. */
export const knownOf = ({ id, kind, handle, facts, scope }: Known): Known => ({
  id,
  kind,
  handle,
  ...(facts ? { facts } : {}),
  ...(scope !== undefined ? { scope } : {}),
});

/** A schedule's id as a client may write it: `s12`, `12`, or the `ss12` an older client adds to what it was given. */
export function scheduleAt(value: string): number {
  const bare = value.replace(/^s{1,2}/, "");
  const index = indexOf(bare);
  if (index === null || index === 0)
    throw notFound(`schedule not found: s${bare}`, "schedule_not_found");
  return index;
}

/** The send after one due at `at`: the next slot after now, so downtime skips missed slots instead of replaying them. */
function nextSend(
  { repeat, every, times, sent, until }: Schedule,
  at: number,
  now: number,
): number | null {
  if (repeat) return nextTime(repeat, Math.max(at, now));
  if (every === null || (times !== null && sent + 1 >= times)) return null;
  const next = at + every * Math.max(1, Math.floor((now - at) / every) + 1);
  return until !== null && next > until ? null : next;
}

/** When a new schedule sends, as it was asked for, checked. */
function timingOf(
  body: Input<"schedule">,
  now: number,
): Pick<Schedule, "first" | "every" | "until" | "times"> {
  const every = body.every === undefined ? null : duration(body.every);
  if (every !== null && every < 60_000)
    throw badRequest("`every` is at least 1m");
  if (every !== null && every > YEAR_MS)
    throw badRequest("`every` is at most a year");
  const { times = null } = body;
  if (times !== null && (!Number.isInteger(times) || times < 1))
    throw badRequest("`times` is a whole number, at least 1");
  const first =
    body.at !== undefined
      ? Date.parse(body.at)
      : now + duration(body.in ?? body.every ?? "");
  if (!Number.isFinite(first)) throw badRequest("`at` is not a date and time");
  if (first < now - 60_000) throw badRequest("`at` is in the past");
  const until =
    body.until !== undefined
      ? Date.parse(body.until)
      : body.for !== undefined
        ? first + duration(body.for)
        : null;
  if (until !== null && !Number.isFinite(until))
    throw badRequest("`until` is not a date and time");
  if (until !== null && until < first)
    throw badRequest("the schedule stops before its first send");
  if (first > now + YEAR_MS || (until !== null && until > now + YEAR_MS))
    throw badRequest(
      "a schedule reaches at most a year out: its first send and its stop",
    );
  return { first, every, until, times };
}

/**
 * Whether `identity` is the schedule's creator, as far as seeing and canceling it goes. A principal
 * ID is coarser than access, so it also needs `post` there now, as it would to create it. A profile
 * owns only what was scheduled as it; its principal, as no profile, owns all of them.
 */
function isCreatedBy(
  { as, channel, blind }: Schedule,
  identity: Identity,
): boolean {
  const { access } = identity.principal;
  return (
    wroteAs(identity, { principal: as.principal.id, actor: as.actor.id }) &&
    access.can("post", channel) &&
    (blind || access.readable(channel))
  );
}

const timeOrNull = (time: number | null): string | null =>
  time === null ? null : new Date(time).toISOString();
/** A schedule as `reader` sees it: where they cannot read, its text as a blind writer's message's is. */
function scheduleView(
  schedule: Schedule,
  actors: ActorMap,
  { principal, actor: reader }: Identity,
): ScheduleView {
  const {
    id,
    channel,
    re,
    text,
    labels,
    noSync,
    attachments,
    first,
    every,
    until,
    times,
    sent,
    next,
    last,
    canceled,
    as,
    createdAt,
  } = schedule;
  const { kind, handle, name, avatar, via } = actorView(
    actors.get(as.actor.id) ?? as.actor,
  );
  return {
    id: scheduleRef(id),
    channel,
    re: re === null ? null : ref(re),
    text: principal.access.readable(channel)
      ? text
      : blindText(text, reader.id),
    labels,
    noSync,
    attachments,
    first: new Date(first).toISOString(),
    every,
    until: timeOrNull(until),
    times,
    sent,
    next: timeOrNull(next),
    last: last === null ? null : ref(last),
    // The protocol knows no automation, which alone is ever off and is never shown here, and has no word for a send that kept failing.
    state: scheduleState(schedule) as ScheduleView["state"],
    canceled: (canceled && {
      ...canceled,
      by: authorView(canceled.by),
    }) as ScheduleView["canceled"],
    by: authorView(as.author),
    author: { kind, handle, name, avatar, ...(via ? { via } : {}) },
    createdAt,
  };
}

interface Parts {
  readonly store: Store;
  readonly now: () => number;
  readonly tables: Tables;
  readonly people: People;
  readonly writes: Writes;
  readonly binding: () => BoardBinding;
  /** None for a board with no host to ask. */
  readonly admit?: Admit | undefined;
  /** Runs a write whole, and tells whoever waits for one. */
  readonly write: <T>(work: () => T) => T;
  readonly timersChanged: () => void;
}

export function createSchedules({
  store,
  now,
  tables,
  people,
  writes,
  binding,
  admit,
  write,
  timersChanged,
}: Parts) {
  const load = (id: number): Schedule | null =>
    store.document<Schedule>(
      "select data from board_schedules where id = ?",
      id,
    );
  const all = (): Schedule[] =>
    store.documents<Schedule>("select data from board_schedules order by id");
  /** Keeps a schedule; `wake` is when it next wakes the board, which a send that failed pushes out. */
  function save(schedule: Schedule, wake = schedule.next): Schedule {
    store.rows(
      "update board_schedules set data = ?, next = ? where id = ?",
      JSON.stringify(schedule),
      wake,
      schedule.id,
    );
    timersChanged();
    return schedule;
  }
  /** Keeps a new schedule, its first send armed. Runs inside the caller's transaction. */
  function add(asked: NewSchedule): Schedule {
    const id =
      store.first<{ id: number }>(
        "select coalesce(max(id), 0) + 1 as id from board_schedules",
      )?.id ?? 1;
    const at = now();
    const schedule: Schedule = {
      ...asked,
      id,
      createdAt: new Date(at).toISOString(),
      sent: 0,
      next: asked.first,
      last: null,
      canceled: null,
      failures: 0,
    };
    store.rows(
      "insert into board_schedules (id, data, next, created_at) values (?, ?, ?, ?)",
      id,
      JSON.stringify(schedule),
      schedule.next,
      at,
    );
    timersChanged();
    return schedule;
  }
  /** The board itself stops a schedule: for good, or an automation until its person turns it on again. */
  function stop(
    schedule: Schedule,
    state: "off" | "canceled",
    reason: string,
  ): void {
    save({
      ...schedule,
      next: null,
      ...(state === "off"
        ? { off: { reason } }
        : { canceled: { by: SYSTEM.author, reason } }),
    });
  }
  /** Ends a schedule without sending again: once, whatever raced. */
  function end(id: number, reason: string): void {
    write(() => {
      const schedule = load(id);
      if (!schedule) return;
      const ended = transition(
        scheduleLifecycle,
        scheduleState(schedule),
        "end",
        { repeat: !!schedule.repeat },
      );
      if (ended.ok)
        stop(schedule, ended.state === "off" ? "off" : "canceled", reason);
    });
  }

  /** What a schedule's creator may do now, or null once they are no longer let in, or may not post there any more. */
  async function creatorAccess({
    as,
    token,
    channel,
    re,
    labels,
  }: Schedule): Promise<Access | null> {
    // The host's own admission first (organisation, repository and user gates, a team, a guest's invitation, a peer's team,
    // the token the schedule was made with): a person who is no longer let in posts nothing, whatever the board's grants say.
    // A definite no ends the schedule; a host that cannot say makes it wait, and it never posts without the answer.
    if (admit && !(await readable(() => admit(as.principal, token ?? null))).ok)
      return null;
    const access = await readable(() => binding().accessNow(as.principal));
    if (!access) return null;
    try {
      writes.authorizePost(access, {
        labels,
        ...(re === null ? { channel } : { re }),
      });
      return access;
    } catch (e) {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return null;
      throw e;
    }
  }
  /** Posts a schedule's message as its creator, and answers its id. */
  async function send(
    { id, sent, as, re, channel, text, labels, noSync, attachments }: Schedule,
    access: Access,
  ): Promise<number | null> {
    const handle: Board = binding().handle({
      identity: {
        ...as,
        principal: { ...as.principal, expiresAt: null, access },
      },
      origin: { via: { kind: "schedule", id }, schedule: { id, n: sent } },
    });
    const input = {
      id: derivedId("board-schedule", String(id), String(sent)),
      text,
      labels,
      noSync,
      ...(attachments.length
        ? { attachments: attachments.map((file) => file.id) }
        : {}),
    };
    return indexOf(
      (re === null
        ? await handle.post(channel, input)
        : await handle.reply(ref(re), input)
      ).id,
    );
  }
  /** Notes a send that landed, and arms the next one. */
  function noteSent(
    id: number,
    { sent, next: at }: Schedule,
    posted: number | null,
  ): void {
    write(() => {
      const schedule = load(id);
      if (!schedule || schedule.sent !== sent) return;
      const next = nextSend(schedule, at ?? now(), now());
      const landed = transition(
        scheduleLifecycle,
        scheduleState(schedule),
        "sent",
        { more: next !== null },
      );
      if (landed.ok)
        save({
          ...schedule,
          sent: sent + 1,
          last: posted,
          next: landed.state === "pending" ? next : null,
          failures: 0,
        });
      // Turned off while it was being sent: it stays off, and what was sent counts, for the next one's id is made from the count.
      else if (schedule.repeat)
        save({ ...schedule, sent: sent + 1, last: posted });
    });
  }
  /** Makes the send of schedule `id` that is due. */
  async function fire(id: number): Promise<void> {
    const schedule = load(id);
    // Whoever has changed it since it was found due may have put it off.
    if (
      !schedule ||
      scheduleState(schedule) !== "pending" ||
      (schedule.next ?? 0) > now() + EARLY_MS
    )
      return;
    if (schedule.re !== null) {
      const root = tables.message(schedule.re);
      if (!root || root.deleted) return end(id, "thread_deleted");
    }
    const access = await creatorAccess(schedule);
    if (!access) return end(id, "revoked");
    // The creator (or a manager) may have canceled while access was being read: a canceled schedule posts nothing.
    const current = load(id);
    if (
      !current ||
      scheduleState(current) !== "pending" ||
      current.sent !== schedule.sent
    )
      return;
    try {
      noteSent(id, schedule, await send(schedule, access));
    } catch (e) {
      if (!(e instanceof BoardError && e.code === "dropped")) throw e;
      end(id, "dropped");
    }
  }
  /** Notes a send that failed: tried again later, and given up after a few tries. One that could not learn its creator's access is never given up for that. */
  function noteFailure(id: number, error: unknown): void {
    write(() => {
      const schedule = load(id);
      if (!schedule) return;
      const state = scheduleState(schedule);
      if (error instanceof AccessUnreadable) {
        if (transition(scheduleLifecycle, state, "access_unreadable").ok)
          save(schedule, now() + OUTAGE_RETRY_MS);
        return;
      }
      const failures = schedule.failures + 1;
      const failed = transition(scheduleLifecycle, state, "send_failed", {
        failures,
        tries: SEND_TRIES,
        repeat: !!schedule.repeat,
      });
      if (!failed.ok) return;
      if (failed.state === "pending")
        save({ ...schedule, failures }, now() + RETRY_MS * failures);
      else
        stop(
          { ...schedule, failures },
          failed.state === "off" ? "off" : "canceled",
          "failed",
        );
    });
  }

  return {
    all,
    save,
    add,
    /** Makes a schedule as it was asked for. Runs inside the caller's transaction. */
    create(
      identity: Identity,
      body: Input<"schedule">,
      re: number | undefined,
      attachments: Attachment[],
    ): Output<"schedule"> {
      const { principal, author, actor } = identity;
      const { channel, target } = writes.authorizePost(principal.access, {
        ...body,
        re,
      });
      if (target?.deleted)
        throw notFound(`message not found: #${target.id}`, "message_not_found");
      const schedule = add({
        channel,
        re: target && (target.re ?? target.id),
        text: body.text,
        labels: body.labels ?? {},
        noSync: body.noSync ?? false,
        attachments,
        ...timingOf(body, now()),
        as: { author, principal: knownOf(principal), actor },
        blind: !principal.access.readable(channel),
      });
      return {
        schedule: scheduleView(schedule, people.mapOf([actor.id]), identity),
      };
    },
    /**
     * Its creator may cancel it while they can post there, and so may `manage` in its channel.
     * Anyone else gets 403 where they can read it, and 404 where they cannot. Canceling twice is a no-op.
     */
    cancel(identity: Identity, id: number): Output<"cancelSchedule"> {
      const missing = (): HttpError =>
        notFound(`schedule not found: s${id}`, "schedule_not_found");
      const schedule = load(id);
      if (!schedule || schedule.repeat) throw missing();
      if (!isCreatedBy(schedule, identity))
        authorize(
          identity.principal.access,
          "manage",
          schedule.channel,
          missing,
        );
      const canceled = transition(
        scheduleLifecycle,
        scheduleState(schedule),
        "cancel",
      ).ok;
      const left = canceled
        ? save({
            ...schedule,
            next: null,
            canceled: { by: identity.author, reason: "canceled" },
          })
        : schedule;
      return {
        schedule: scheduleView(
          left,
          people.mapOf([left.as.actor.id]),
          identity,
        ),
        canceled,
      };
    },
    /** The schedules a caller may see: the ones still pending, or `all`; with `root`, the ones that reply in that thread. An automation is its person's own, and listed by them alone. */
    list(
      identity: Identity,
      {
        channel,
        by,
        all: over = false,
        root,
      }: Omit<Input<"schedules">, "re"> & {
        readonly root?: number | undefined;
      },
    ): ScheduleView[] {
      const { access } = identity.principal;
      const creator = by === "me" ? identity.actor.id : by;
      const found = all().filter(
        (schedule) =>
          !schedule.repeat &&
          (access.readable(schedule.channel) ||
            isCreatedBy(schedule, identity)) &&
          (over || scheduleState(schedule) === "pending") &&
          (root === undefined || schedule.re === root) &&
          (channel === undefined || schedule.channel === channel) &&
          (creator === undefined ||
            schedule.as.actor.id === creator ||
            schedule.as.actor.handle.toLowerCase() === creator.toLowerCase()),
      );
      const actors = people.mapOf(
        found.map((schedule) => schedule.as.actor.id),
      );
      return found.map((schedule) => scheduleView(schedule, actors, identity));
    },
    /** Makes every send that is due, one schedule at a time. */
    async fireDue(): Promise<void> {
      const due = store.rows<{ id: number }>(
        "select id from board_schedules where next is not null and next <= ? order by next, id limit ?",
        now() + EARLY_MS,
        DUE_MAX,
      );
      for (const { id } of due) {
        try {
          await fire(id);
        } catch (e) {
          console.warn(`[board] a scheduled send failed: ${errorMessage(e)}`);
          noteFailure(id, e);
        }
      }
    },
  };
}
export type Schedules = ReturnType<typeof createSchedules>;
