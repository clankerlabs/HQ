// src/connectors/manage.ts -- how the pages that manage an app say things: a tool's name and a schedule's time, in words.
// Plain TypeScript (manage.test.ts); the pages are app/ManageApp.tsx and its neighbours.

import type { Schedule } from "../api/answers.ts";
import { plural } from "../team/workspace.ts";

/** A name out of code, as words: `syncEveryHour` is "Sync every hour". */
export function wordsOf(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_.]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const UNITS: readonly (readonly [number, string])[] = [
  [86_400_000, "day"],
  [3_600_000, "hour"],
  [60_000, "minute"],
  [1000, "second"],
];

/** Minutes `zone` is ahead of UTC at `at`; null for a name this browser does not know. */
function aheadOf(zone: string | undefined, at: number): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    }).formatToParts(at);
    const n = (type: string) =>
      Number(parts.find((p) => p.type === type)?.value);
    return Math.round(
      Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute")) /
        60_000 -
        Math.floor(at / 60_000),
    );
  } catch {
    return null;
  }
}

/**
 * When it runs. One time each day is said on the clock of whoever reads it (`here`, or this device's). Another timetable is
 * said as it is written: every word for it would be a guess.
 */
export function timingOf(
  { every, cron, timezone }: Pick<Schedule, "every" | "cron" | "timezone">,
  now: number,
  here?: string,
): string {
  if (cron) {
    const zone = timezone ? ` (${timezone})` : "";
    const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron);
    if (!daily) return `On the timetable ${cron}${zone}`;
    const [there, mine] = [aheadOf(timezone || "UTC", now), aheadOf(here, now)];
    const known = there !== null && mine !== null;
    const at =
      (Number(daily[2]) * 60 +
        Number(daily[1]) +
        (known ? mine - there : 0) +
        2880) %
      1440;
    return `Every day at ${String(Math.floor(at / 60)).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}${known ? "" : zone}`;
  }
  const ms = every ?? 0;
  const unit = UNITS.find(([size]) => ms >= size && ms % size === 0);
  if (!unit) return "";
  const n = ms / unit[0];
  return n === 1 ? `Every ${unit[1]}` : `Every ${plural(n, unit[1])}`;
}

/** What to show of a webhook, from the status the integration gives it. */
export function webhookState(hook: {
  settings: unknown;
  id?: string;
  status?: string;
  failed?: boolean;
}): "over" | "off" | "failed" | "setup" | "on" | "soon" {
  if (hook.settings === null) return "over";
  if (!hook.id) return "off";
  if (hook.status === "setup-required") return "setup";
  if (hook.failed || hook.status === "failed") return "failed";
  return hook.status === "active" ? "on" : "soon";
}
