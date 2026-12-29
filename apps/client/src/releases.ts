// src/releases.ts -- the release checks as what their page and their line in Settings say of them (src/app/
// ReleaseChecks.tsx). The state is what gateway answered (its src/release-checks.js), read here and nowhere else.
// Plain TypeScript (releases.test.ts).
//
//   off       a manager may turn them on
//   sign-in   on, and waiting for a GitHub account to read the projects with
//   start     the account is there and nothing was looked at yet: the page starts the first look
//   stopped   whoever turned them on left the team, so nothing is looked at any more
//   looking   a look is under way
//   on        looked, or about to at its time of day

import type { IntegrationApp, ReleaseChecks } from './api.ts';
import { lineOf, oneOf } from './connectors.ts';

export type ReleasesAt = 'off' | 'sign-in' | 'start' | 'stopped' | 'looking' | 'on';

export function releasesAt(c: ReleaseChecks): ReleasesAt {
  if (!c.on) return 'off';
  if (c.stopped) return 'stopped';
  if (!c.connected) return 'sign-in';
  if (!c.started) return 'start';
  return c.running ? 'looking' : 'on';
}

/** Whether they are worth a line: they are on, or they could be, since GitHub is connected and there are projects to look at. */
export function offered(c: ReleaseChecks, apps: readonly IntegrationApp[]): boolean {
  if (c.on) return true;
  const github = oneOf(apps, 'GitHub');
  return c.canManage && c.projects.length > 0 && !!github && lineOf(github, true).is === 'connected';
}

/** The channel offered first, whether it is there yet or not: suggestions stay out of where people talk. */
const CHANNEL = 'releases';
export const channelsFrom = (channels: readonly string[], now?: string): string[] => [...new Set([...(now ? [now] : []), CHANNEL, ...channels])];

/** What a thing is called, without what kind of thing it is. */
export const nameOf = (key: string): string => key.slice(key.indexOf(':') + 1);
