// Automations: what a person has their own agent do again and again, "every weekday at 9, tell me what broke". One is
// a schedule (src/board/schedules.js sends it, asks first whether its person is still let in, and tries again when a send
// fails) that repeats on days of the week at a time of day where the person lives, and is a message of theirs in
// their own agent's channel: that is what starts the agent. Every send begins a conversation of its own.
//
//   GET    /b/<board>/x/automations        {automations: [Automation]}: the caller's own, the newest first
//   POST   /b/<board>/x/automations {channel, text, days, time, zone}    201 {automation}. The same one again is that
//                                          one, turned on: a second tap makes no second one
//   PATCH  /b/<board>/x/automations/<id> {on}                            {automation}
//   DELETE /b/<board>/x/automations/<id>                                 204
//
// Automation  {id, channel, text, days: [1 (Monday) to 7], time: "09:00", zone: "Europe/Madrid", on, next, last, stopped}:
//             `last` is the message it sent last; `stopped` says why it went off by itself: revoked (its person may not write
//             there any more), failed or dropped
//
// Only the PERSON makes or changes one, in the app: an agent can propose it, and its token is refused (src/boards.js).
// It is not tied to the sign-in it was made with, as a schedule made with a token is: signing out of a phone does not end
// what somebody asked for every morning. Whether they are still admitted is asked before every send.

import { indexOf, ref, scheduleRef } from "./model.js";
import { scheduleMachine, scheduleState } from "./schedule.machine.js";
import { step } from "../../lib/machine-kit.mjs";

/** The most one person has on a board. */
export const AUTOMATIONS_MAX = 50;
const TEXT_MAX = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const clocks = new Map(); // zone -> its formatter
function clockOf(zone) {
  let clock = clocks.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    clocks.set(zone, clock);
  }
  return clock;
}
/** What the clocks of `zone` show at `at`, written as if it were UTC. */
function wallAt(zone, at) {
  const p = Object.fromEntries(clockOf(zone).formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** The first moment after `after` at which it is one of `days` and `time` in `zone`. A time the clocks skip that day is an hour later. */
export function nextTime({ days, time, zone }, after) {
  const [, hour, minute] = TIME_RE.exec(time);
  const midnight = Math.floor(wallAt(zone, after) / DAY_MS) * DAY_MS;
  for (let n = 0; n <= 8; n += 1) {
    const wall = midnight + n * DAY_MS + (Number(hour) * 60 + Number(minute)) * 60_000;
    if (!days.includes(new Date(wall).getUTCDay() || 7)) continue;
    // Off by the zone's distance from UTC, which is asked for where the answer lies: it may change that very day.
    const near = wall - (wallAt(zone, wall) - wall);
    const at = wall - (wallAt(zone, near) - near);
    if (at > after) return at;
  }
  return null;
}

/** When it repeats, checked: `{days, time, zone}`, or null. */
export function repeatOf({ days, time, zone } = {}) {
  if (!Array.isArray(days) || !days.length || !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7) || !TIME_RE.test(time ?? "")) return null;
  if (typeof zone !== "string" || zone.length > 64) return null;
  try {
    clockOf(zone);
  } catch {
    return null;
  }
  return { days: [...new Set(days)].sort(), time, zone };
}

const refusal = (status, code, message) => Object.assign(new Error(message), { refusal: { status, code } });
const viewOf = (s) => ({
  id: scheduleRef(s.id),
  channel: s.channel,
  text: s.text,
  ...s.repeat,
  on: scheduleState(s) === "pending",
  next: s.next === null ? null : new Date(s.next).toISOString(),
  last: s.last === null ? null : ref(s.last),
  stopped: s.off?.reason ?? null,
});

/** The four calls, over the schedules' own storage. `identity` is the person's, with what they may do now. */
export function createAutomations({ clock, exec, all, save, writing, authorizePost, timersChanged }) {
  const mine = (identity) => all().filter((s) => s.repeat && s.as.actor.id === identity.actor.id && scheduleState(s) !== "canceled");
  function own(identity, id) {
    const index = /^s\d{1,15}$/.test(id) ? indexOf(id.slice(1)) : null;
    const schedule = index ? mine(identity).find((s) => s.id === index) : null;
    if (!schedule) throw refusal(404, "automation_not_found", "no such automation of yours");
    return schedule;
  }
  function turn(schedule, on) {
    const moved = step(scheduleMachine, scheduleState(schedule), on ? "turn_on" : "turn_off", { repeat: true });
    if (!moved.ok) return schedule; // it is so already
    schedule.off = on ? null : { reason: null };
    schedule.next = on ? nextTime(schedule.repeat, clock()) : null;
    if (on) schedule.failures = 0;
    save(schedule);
    return schedule;
  }
  return {
    list: (identity) => ({ automations: mine(identity).reverse().map(viewOf) }),
    add(identity, body) {
      const repeat = repeatOf(body);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!repeat || !text || text.length > TEXT_MAX) throw refusal(400, "invalid_automation", `\`text\` (at most ${TEXT_MAX} characters), \`days\` (1 is Monday), \`time\` (09:00) and \`zone\``);
      const { principal, author, actor } = identity;
      const channel = String(body.channel ?? "").toLowerCase();
      if (!channel.startsWith(`agents/${principal.handle.toLowerCase()}/`)) throw refusal(403, "not_your_agent", "an automation is for an agent of your own");
      return writing(() => {
        authorizePost(principal.access, { channel });
        const there = mine(identity);
        const same = there.find((s) => s.channel === channel && s.text === text && JSON.stringify(s.repeat) === JSON.stringify(repeat));
        if (same) return { automation: viewOf(turn(same, true)) };
        if (there.length >= AUTOMATIONS_MAX) throw refusal(409, "too_many_automations", `you have ${AUTOMATIONS_MAX} automations: delete one first`);
        const now = clock();
        const id = Number(exec("select coalesce(max(id), 0) + 1 as id from board_schedules")[0].id);
        const next = nextTime(repeat, now);
        const schedule = { id, channel, re: null, text, labels: {}, noSync: false, attachments: [], first: next, every: null, until: null, times: null, repeat, off: null, as: { author, principal: { id: principal.id, kind: principal.kind, handle: principal.handle }, actor }, createdAt: new Date(now).toISOString(), blind: false, sent: 0, next, last: null, canceled: null, failures: 0 };
        exec("insert into board_schedules (id, data, next, created_at) values (?, ?, ?, ?)", id, JSON.stringify(schedule), next, now);
        timersChanged();
        return { automation: viewOf(schedule) };
      });
    },
    set: (identity, id, { on }) => {
      if (typeof on !== "boolean") throw refusal(400, "invalid_automation", "`on` is true or false");
      return writing(() => {
        const schedule = own(identity, id);
        if (on) authorizePost(identity.principal.access, { channel: schedule.channel });
        return { automation: viewOf(turn(schedule, on)) };
      });
    },
    remove: (identity, id) =>
      writing(() => {
        const schedule = own(identity, id);
        // Its row stays, as every schedule's does: the ids of its messages were made from it.
        Object.assign(schedule, { next: null, canceled: { by: identity.author, reason: "canceled" } });
        save(schedule);
      }),
  };
}
