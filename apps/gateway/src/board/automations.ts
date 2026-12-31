// Automations: what a person has their own agent do again and again, "every weekday at 9, tell me what broke". One is
// a schedule (src/board/schedules.ts sends it, asks first whether its person is still let in, and tries again when a send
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
// Only the PERSON makes or changes one, in the app: an agent can propose it, and its token is refused (src/board/routes.ts).
// It is not tied to the sign-in it was made with, as a schedule made with a token is: signing out of a phone does not end
// what somebody asked for every morning. Whether they are still admitted is asked before every send.

import { transition } from "@clankerlabs/common/core/lifecycle";
import type { Identity } from "@vercel/board";
import { Refused } from "../shared/http.ts";
import { type JsonObject, string } from "../shared/json.ts";
import { indexOf, ref, scheduleRef } from "./model.ts";
import { scheduleLifecycle, scheduleState } from "./schedule-lifecycle.ts";
import { knownOf, type Schedule, type Schedules } from "./schedules.ts";
import type { Writes } from "./writes.ts";

/** The most one person has on a board. */
export const AUTOMATIONS_MAX = 50;
const TEXT_MAX = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Which days of the week (1 is Monday), at what time of day, on whose clocks. */
export interface Repeat {
  readonly days: readonly number[];
  readonly time: string;
  readonly zone: string;
}
type Automation = Schedule & { readonly repeat: Repeat };
export interface AutomationView extends Repeat {
  readonly id: string;
  readonly channel: string;
  readonly text: string;
  readonly on: boolean;
  readonly next: string | null;
  readonly last: string | null;
  readonly stopped: string | null;
}

/** What the clocks of a zone show, one formatter for each: making one is slow. */
const clocks = new Map<string, Intl.DateTimeFormat>();
function clockOf(zone: string): Intl.DateTimeFormat {
  const clock =
    clocks.get(zone) ??
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  clocks.set(zone, clock);
  return clock;
}
/** What the clocks of `zone` show at `at`, written as if it were UTC. */
function wallAt(zone: string, at: number): number {
  const shown = clockOf(zone).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(shown.find((p) => p.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}

/** The first moment after `after` at which it is one of `days` and `time` in `zone`. A time the clocks skip that day is an hour later. */
export function nextTime({ days, time, zone }: Repeat, after: number): number {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  const midnight = Math.floor(wallAt(zone, after) / DAY_MS) * DAY_MS;
  for (let n = 0; ; n += 1) {
    const wall = midnight + n * DAY_MS + (hour * 60 + minute) * 60_000;
    if (!days.includes(new Date(wall).getUTCDay() || 7)) continue;
    // Off by the zone's distance from UTC, which is asked for where the answer lies: it may change that very day.
    const near = wall - (wallAt(zone, wall) - wall);
    const at = wall - (wallAt(zone, near) - near);
    if (at > after) return at;
  }
}

const isDay = (day: unknown): day is number =>
  typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 7;
/** When it repeats, as somebody asked for it, or null when that is no such thing. */
export function repeatOf({ days, time, zone }: JsonObject): Repeat | null {
  if (!Array.isArray(days) || !days.length || !days.every(isDay)) return null;
  if (
    typeof time !== "string" ||
    !TIME_RE.test(time) ||
    typeof zone !== "string" ||
    zone.length > 64
  )
    return null;
  try {
    clockOf(zone);
  } catch {
    return null;
  }
  return { days: [...new Set(days)].sort(), time, zone };
}

const isAutomation = (schedule: Schedule): schedule is Automation =>
  schedule.repeat !== undefined;
const viewOf = (automation: Automation): AutomationView => ({
  id: scheduleRef(automation.id),
  channel: automation.channel,
  text: automation.text,
  ...automation.repeat,
  on: scheduleState(automation) === "pending",
  next:
    automation.next === null ? null : new Date(automation.next).toISOString(),
  last: automation.last === null ? null : ref(automation.last),
  stopped: automation.off?.reason ?? null,
});

interface Parts {
  readonly now: () => number;
  readonly schedules: Schedules;
  readonly writes: Writes;
  readonly write: <T>(work: () => T) => T;
}

/** The four calls, over the schedules' own rows. `identity` is the person's, with what they may do now. */
export function createAutomations({ now, schedules, writes, write }: Parts) {
  const ownedBy = ({ actor }: Identity): Automation[] =>
    schedules
      .all()
      .filter(isAutomation)
      .filter(
        (one) =>
          one.as.actor.id === actor.id && scheduleState(one) !== "canceled",
      );
  function find(identity: Identity, id: string): Automation {
    const index = /^s\d{1,15}$/.test(id) ? indexOf(id.slice(1)) : null;
    const automation = ownedBy(identity).find((one) => one.id === index);
    if (!automation)
      throw new Refused(
        404,
        "automation_not_found",
        "no such automation of yours",
      );
    return automation;
  }
  function turn(automation: Automation, on: boolean): Automation {
    const turned = transition(
      scheduleLifecycle,
      scheduleState(automation),
      on ? "turn_on" : "turn_off",
      { repeat: true },
    );
    if (!turned.ok) return automation; // it is so already
    const changed: Automation = on
      ? {
          ...automation,
          off: null,
          next: nextTime(automation.repeat, now()),
          failures: 0,
        }
      : { ...automation, off: { reason: null }, next: null };
    schedules.save(changed);
    return changed;
  }
  return {
    list: (identity: Identity): { automations: AutomationView[] } => ({
      automations: ownedBy(identity).reverse().map(viewOf),
    }),
    add(identity: Identity, body: JsonObject): { automation: AutomationView } {
      const repeat = repeatOf(body);
      const text = string(body.text).trim();
      if (!repeat || !text || text.length > TEXT_MAX)
        throw new Refused(
          400,
          "invalid_automation",
          `\`text\` (at most ${TEXT_MAX} characters), \`days\` (1 is Monday), \`time\` (09:00) and \`zone\``,
        );
      const { principal, author, actor } = identity;
      const channel = string(body.channel).toLowerCase();
      if (!channel.startsWith(`agents/${principal.handle.toLowerCase()}/`))
        throw new Refused(
          403,
          "not_your_agent",
          "an automation is for an agent of your own",
        );
      return write(() => {
        writes.authorizePost(principal.access, { channel });
        const there = ownedBy(identity);
        const same = there.find(
          (one) =>
            one.channel === channel &&
            one.text === text &&
            JSON.stringify(one.repeat) === JSON.stringify(repeat),
        );
        if (same) return { automation: viewOf(turn(same, true)) };
        if (there.length >= AUTOMATIONS_MAX)
          throw new Refused(
            409,
            "too_many_automations",
            `you have ${AUTOMATIONS_MAX} automations: delete one first`,
          );
        const first = nextTime(repeat, now());
        const automation = {
          channel,
          re: null,
          text,
          labels: {},
          noSync: false,
          attachments: [],
          first,
          every: null,
          until: null,
          times: null,
          as: { author, principal: knownOf(principal), actor },
          blind: false,
        };
        return {
          automation: viewOf({
            ...schedules.add({ ...automation, repeat }),
            repeat,
          }),
        };
      });
    },
    set(
      identity: Identity,
      id: string,
      { on }: JsonObject,
    ): { automation: AutomationView } {
      if (typeof on !== "boolean")
        throw new Refused(400, "invalid_automation", "`on` is true or false");
      return write(() => {
        const automation = find(identity, id);
        if (on)
          writes.authorizePost(identity.principal.access, {
            channel: automation.channel,
          });
        return { automation: viewOf(turn(automation, on)) };
      });
    },
    /** Its row stays, as every schedule's does: the ids of its messages were made from it. */
    remove(identity: Identity, id: string): void {
      write(() =>
        schedules.save({
          ...find(identity, id),
          next: null,
          canceled: { by: identity.author, reason: "canceled" },
        }),
      );
    },
  };
}
