// src/manage.ts -- how the pages that manage an app say things: a tool's name and a schedule's time, in words.
// Plain TypeScript (manage.test.ts); the pages are app/ManageApp.tsx and its neighbours.

import type { Schedule } from './api.ts';
import { plural } from './view.ts';

/** A name out of code, as words: `syncEveryHour` is "Sync every hour". */
export function wordsOf(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const UNITS: readonly (readonly [number, string])[] = [
  [86_400_000, 'day'],
  [3_600_000, 'hour'],
  [60_000, 'minute'],
  [1000, 'second'],
];

/** When it runs. A timetable that is not one time each day is said as it is written: every word for it would be a guess. */
export function timingOf({ every, cron, timezone }: Pick<Schedule, 'every' | 'cron' | 'timezone'>): string {
  if (cron) {
    const zone = timezone ? ` (${timezone})` : '';
    const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron);
    return daily ? `Every day at ${(daily[2] ?? '').padStart(2, '0')}:${(daily[1] ?? '').padStart(2, '0')}${zone}` : `On the timetable ${cron}${zone}`;
  }
  const ms = every ?? 0;
  const unit = UNITS.find(([size]) => ms >= size && ms % size === 0);
  if (!unit) return '';
  const n = ms / unit[0];
  return n === 1 ? `Every ${unit[1]}` : `Every ${plural(n, unit[1])}`;
}

/** What to show of a webhook, from the status the integration gives it. */
export function webhookState(hook: { settings: unknown; id?: string; status?: string; failed?: boolean }): 'over' | 'off' | 'failed' | 'setup' | 'on' | 'soon' {
  if (hook.settings === null) return 'over';
  if (!hook.id) return 'off';
  if (hook.status === 'setup-required') return 'setup';
  if (hook.failed || hook.status === 'failed') return 'failed';
  return hook.status === 'active' ? 'on' : 'soon';
}
