// Scheduled messages: a row per schedule in `board_schedules`, its next send timed on the object's
// alarm. A send posts as the schedule's creator through board() (so the middleware sees it as any
// post), under an id derived from the schedule and the send, so one that lands twice posts once.
import { BoardError, duration, HttpError } from "@vercel/board";
import { step } from "../../lib/machine-kit.mjs";
import { authorView, indexOf, ref, scheduleRef, viaOfRecord } from "./model.js";
import { nextTime } from "./automations.js";
import { scheduleMachine, scheduleState } from "./schedule.machine.js";
import { badRequest, blindText, deploymentIdentity, derivedId, notFound, authorize, wroteAs } from "./support.js";

/** A timer that fires this early counts as on time. */
const EARLY_MS = 1000;
const YEAR_MS = 316224e5;
/** How many times a send that fails is tried before the schedule is given up. */
const SEND_TRIES = 5;
const RETRY_MS = 30_000;
/** How long a send waits when what it needs to know (its creator's access) could not be read: not the send's own failure. */
const OUTAGE_RETRY_MS = 60_000;

/** An error of reading the creator's access or admission, not of the send: tried again later without counting against the schedule. */
class AccessUnreadable extends Error {}
const SYSTEM = deploymentIdentity("board:schedule", "schedule");

const parse = (row) => (row === undefined ? null : JSON.parse(String(row.data)));
/** A schedule's id as a client may write it: `s12`, `12`, or the `ss12` an older client adds to what it was given. */
export function scheduleAt(value) {
  const bare = value.replace(/^s{1,2}/, "");
  const index = indexOf(bare);
  if (index === null || index === 0) throw notFound(`schedule not found: s${bare}`, "schedule_not_found");
  return index;
}

/** The send after one due at `at`: the next slot after now, so downtime skips missed slots instead of replaying them. */
function nextSend(schedule, n, at, now) {
  if (schedule.repeat) return nextTime(schedule.repeat, Math.max(at, now));
  if (schedule.every === null) return null;
  if (schedule.times !== null && n + 1 >= schedule.times) return null;
  const next = at + schedule.every * Math.max(1, Math.floor((now - at) / schedule.every) + 1);
  return schedule.until !== null && next > schedule.until ? null : next;
}

/**
 * Whether `identity` is the schedule's creator, as far as seeing and canceling it goes. A principal
 * ID is coarser than access, so it also needs `post` there now, as it would to create it. A profile
 * owns only what was scheduled as it; its principal, as no profile, owns all of them.
 */
const createdBy = (schedule, identity) =>
  wroteAs(identity, { principal: schedule.as.principal.id, actor: schedule.as.actor.id }) &&
  identity.principal.access.can("post", schedule.channel) &&
  (schedule.blind || identity.principal.access.readable(schedule.channel));

const scheduleView = (schedule, actors) => {
  const author = actors.get(schedule.as.actor.id) ?? schedule.as.actor;
  const via = viaOfRecord({ id: schedule.as.actor.id, handle: author.handle, via: author.via });
  return {
    id: scheduleRef(schedule.id),
    channel: schedule.channel,
    re: schedule.re === null ? null : ref(schedule.re),
    text: schedule.text,
    labels: { ...schedule.labels },
    noSync: schedule.noSync,
    attachments: schedule.attachments,
    first: new Date(schedule.first).toISOString(),
    every: schedule.every,
    until: schedule.until === null ? null : new Date(schedule.until).toISOString(),
    times: schedule.times,
    sent: schedule.sent,
    next: schedule.next === null ? null : new Date(schedule.next).toISOString(),
    last: schedule.last === null ? null : ref(schedule.last),
    state: scheduleState(schedule),
    canceled: schedule.canceled && { ...schedule.canceled, by: authorView(schedule.canceled.by) },
    by: authorView(schedule.as.author),
    author: { kind: author.kind, handle: author.handle, name: author.name, avatar: author.avatar, ...(via ? { via } : {}) },
    createdAt: schedule.createdAt,
  };
};
/** A schedule as its creator sees it where it cannot read: its text as a blind writer's message's is. */
const blindSchedule = (schedule, access, own) => (access.readable(schedule.channel) ? schedule : { ...schedule, text: blindText(schedule.text, own) });
/** A refusal (a 403, or a 404 for a thread the creator can no longer read) as null; anything else still throws. */
const refused = (error) => {
  if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return null;
  throw error;
};

/** The schedule methods over what the backend gives them (`ctx`). */
export function createSchedules(ctx) {
  const { clock, exec } = ctx;
  const load = (id) => parse(exec("select data from board_schedules where id = ?", id)[0]);
  /** Stores a schedule; `wake` is when its row next wakes the object, which a send that failed pushes out. */
  function save(schedule, wake = schedule.next) {
    exec("update board_schedules set data = ?, next = ? where id = ?", JSON.stringify(schedule), wake, schedule.id);
    ctx.timersChanged();
  }
  const all = () => exec("select data from board_schedules order by id").map(parse);

  /** `visible`: which schedules the caller may see. */
  function list(query, visible = () => true) {
    const actors = ctx.actorMap(all().map((schedule) => schedule.as.actor.id));
    return all()
      // An automation is its person's own, listed and changed by src/board/automations.js alone.
      .filter((s) => !s.repeat)
      .filter(visible)
      .filter((s) => (query.all ? true : scheduleState(s) === "pending"))
      .filter((s) => (query.root === undefined ? true : s.re === query.root))
      .filter((s) => (query.channel === undefined ? true : s.channel === query.channel))
      .filter((s) => (query.by === undefined ? true : s.as.actor.id === query.by || s.as.actor.handle.toLowerCase() === query.by.toLowerCase()))
      .map((s) => scheduleView(s, actors));
  }

  /** The board itself stops a schedule: for good, or an automation until its person turns it on again. */
  function stop(schedule, state, reason) {
    schedule.next = null;
    if (state === "off") schedule.off = { reason };
    else schedule.canceled = { by: SYSTEM.author, reason };
    save(schedule);
  }

  /** Records that a schedule ended without sending again: once, whatever raced. */
  function end(id, reason) {
    return ctx.writing(() => {
      const schedule = load(id);
      const ended = schedule && step(scheduleMachine, scheduleState(schedule), "end", { repeat: !!schedule.repeat });
      if (ended?.ok) stop(schedule, ended.state, reason);
    });
  }

  /** Makes the send of schedule `id` that is due, as its creator. */
  async function fire(id) {
    const schedule = load(id);
    if (!schedule || scheduleState(schedule) !== "pending") return;
    const n = schedule.sent;
    const at = schedule.next;
    if (clock() < at - EARLY_MS) return;
    if (schedule.re !== null) {
      const root = ctx.message(schedule.re);
      if (!root || root.deleted) return end(id, "thread_deleted");
    }
    // The host's own admission first (organisation, repository and user gates, a team, a guest's invitation, a peer's team,
    // the token the schedule was made with): a person who is no longer let in posts nothing, whatever the board's grants say.
    // A definite no ends the schedule; a host that cannot say makes it wait, and it never posts without the answer.
    if (ctx.admit) {
      const admitted = await Promise.resolve()
        .then(() => ctx.admit(schedule.as.principal, schedule.token ?? null))
        .catch((error) => {
          throw Object.assign(new AccessUnreadable(error instanceof Error ? error.message : String(error)), { cause: error });
        });
      if (admitted?.ok !== true) return end(id, "revoked");
    }
    const access = await ctx.accessNow(schedule.as.principal).catch((error) => {
      throw Object.assign(new AccessUnreadable(error instanceof Error ? error.message : String(error)), { cause: error });
    });
    const target = schedule.re === null ? { channel: schedule.channel } : { re: schedule.re };
    const proofs = access && (() => {
      try {
        return ctx.authorizePost(access, { ...target, labels: schedule.labels });
      } catch (error) {
        return refused(error);
      }
    })();
    if (!access || !proofs) return end(id, "revoked");
    const input = {
      id: derivedId("board-schedule", String(id), String(n)),
      text: schedule.text,
      labels: schedule.labels,
      noSync: schedule.noSync,
      ...(schedule.attachments.length ? { attachments: schedule.attachments.map((file) => file.id) } : {}),
    };
    const as = {
      identity: { ...schedule.as, principal: { ...schedule.as.principal, expiresAt: null, access } },
      origin: { via: { kind: "schedule", id }, schedule: { id, n } },
    };
    // The creator (or a manager) may have cancelled while access was being read: a cancelled schedule posts nothing.
    const live = load(id);
    if (!live || scheduleState(live) !== "pending" || live.sent !== n) return;
    let posted;
    try {
      const handle = ctx.handle(as);
      const sent = schedule.re === null ? await handle.post(schedule.channel, input) : await handle.reply(ref(schedule.re), input);
      posted = indexOf(sent.id);
    } catch (error) {
      if (error instanceof BoardError && error.code === "dropped") return end(id, "dropped");
      throw error;
    }
    const next = nextSend(schedule, n, at, clock());
    ctx.writing(() => {
      const current = load(id);
      if (!current || current.sent !== n) return;
      const landed = step(scheduleMachine, scheduleState(current), "sent", { more: next !== null });
      // Turned off while it was being sent: it stays off, and what was sent counts, for the next one's id is made from the count.
      if (!landed.ok && !current.repeat) return;
      current.sent += 1;
      current.last = posted;
      if (!landed.ok) return save(current);
      current.next = landed.state === "pending" ? next : null;
      current.failures = 0;
      save(current);
    });
  }

  return {
    list,
    all,
    save,
    /** Makes a schedule: its first send is armed on the alarm. Runs inside the caller's transaction. */
    create(identity, body, attachments) {
      const now = clock();
      const every = body.every === undefined ? null : duration(body.every);
      if (every !== null && every < 60_000) throw badRequest("`every` is at least 1m");
      if (every !== null && every > YEAR_MS) throw badRequest("`every` is at most a year");
      const first = body.at !== undefined ? Date.parse(body.at) : now + duration(body.in ?? body.every);
      if (body.times !== undefined && (!Number.isInteger(body.times) || body.times < 1)) throw badRequest("`times` is a whole number, at least 1");
      if (!Number.isFinite(first)) throw badRequest("`at` is not a date and time");
      if (first < now - 60_000) throw badRequest("`at` is in the past");
      const until = body.until !== undefined ? Date.parse(body.until) : body.for !== undefined ? first + duration(body.for) : null;
      if (until !== null && !Number.isFinite(until)) throw badRequest("`until` is not a date and time");
      if (until !== null && until < first) throw badRequest("the schedule stops before its first send");
      if (first > now + YEAR_MS || (until !== null && until > now + YEAR_MS)) throw badRequest("a schedule reaches at most a year out: its first send and its stop");
      let channel = body.channel;
      let re = null;
      if (body.re !== undefined) {
        const target = ctx.message(body.re);
        if (!target || target.deleted) throw notFound(`message not found: #${body.re}`, "message_not_found");
        re = target.re ?? target.id;
        channel = target.channel;
      }
      const id = Number(exec("select coalesce(max(id), 0) + 1 as id from board_schedules")[0].id);
      const { principal, author, actor } = identity;
      const schedule = {
        id,
        channel,
        re,
        text: body.text,
        labels: body.labels ?? {},
        noSync: body.noSync ?? false,
        attachments,
        first,
        every,
        until,
        times: body.times ?? null,
        as: {
          author,
          principal: { id: principal.id, kind: principal.kind, handle: principal.handle, ...(principal.facts ? { facts: principal.facts } : {}), ...(principal.scope !== undefined ? { scope: principal.scope } : {}) },
          actor,
        },
        createdAt: new Date(now).toISOString(),
        blind: !principal.access.readable(channel),
        sent: 0,
        next: first,
        last: null,
        canceled: null,
        failures: 0,
      };
      exec("insert into board_schedules (id, data, next, created_at) values (?, ?, ?, ?)", id, JSON.stringify(schedule), first, now);
      ctx.timersChanged();
      return { schedule: scheduleView(schedule, ctx.actorMap([actor.id])) };
    },
    /**
     * Its creator may cancel it while they can post there, and so may `manage` in its channel.
     * Anyone else gets 403 where they can read it, and 404 where they cannot. Canceling twice is a no-op.
     */
    cancel(identity, id) {
      const schedule = load(id);
      const missing = () => notFound(`schedule not found: s${id}`, "schedule_not_found");
      if (!schedule || schedule.repeat) throw missing();
      if (!createdBy(schedule, identity)) authorize(identity.principal.access, "manage", schedule.channel, missing);
      const canceled = step(scheduleMachine, scheduleState(schedule), "cancel").ok;
      if (canceled) {
        schedule.next = null;
        schedule.canceled = { by: identity.author, reason: "canceled" };
        save(schedule);
      }
      return { schedule: blindSchedule(scheduleView(schedule, ctx.actorMap([schedule.as.actor.id])), identity.principal.access, identity.actor.id), canceled };
    },
    /** The schedules visible to a caller, as the caller sees them. */
    visible(identity, query) {
      const { principal, actor } = identity;
      const by = query.by === "me" ? actor.id : query.by;
      const visible = (schedule) => principal.access.readable(schedule.channel) || createdBy(schedule, { principal, actor });
      return list({ ...query, ...(by !== undefined ? { by } : {}) }, visible).map((schedule) => blindSchedule(schedule, principal.access, actor.id));
    },
    /** Makes every send that is due, one schedule at a time. One that fails is tried again later, and given up after a few tries; one that could not learn its creator's access waits for it and is never given up for that. */
    async fireDue() {
      const now = clock();
      const due = exec("select id from board_schedules where next is not null and next <= ? order by next, id limit 100", now + EARLY_MS).map((row) => Number(row.id));
      let failure = null;
      for (const id of due) {
        try {
          await fire(id);
        } catch (error) {
          failure ??= error;
          ctx.writing(() => {
            const schedule = load(id);
            if (!schedule) return;
            const state = scheduleState(schedule);
            if (error instanceof AccessUnreadable) {
              if (step(scheduleMachine, state, "access_unreadable").ok) save(schedule, clock() + OUTAGE_RETRY_MS);
              return;
            }
            const failures = (schedule.failures ?? 0) + 1;
            const failed = step(scheduleMachine, state, "send_failed", { failures, tries: SEND_TRIES, repeat: !!schedule.repeat });
            if (!failed.ok) return;
            schedule.failures = failures;
            if (failed.state !== "pending") stop(schedule, failed.state, "failed");
            else save(schedule, clock() + RETRY_MS * schedule.failures);
          });
        }
      }
      if (failure) console.warn("[board] a scheduled send failed:", failure instanceof Error ? failure.message : failure);
    },
  };
}
