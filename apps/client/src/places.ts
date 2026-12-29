// src/places.ts -- where everything is: the four places of the app, and the ONE table of its addresses.
// The bar, the title, the back arrow and the old addresses all read it, so a screen cannot be in two
// places or in none. Plain TypeScript (places.test.ts); docs/app.md is the same map for people.
//
//   home    talk: your agents and the channels of the open board
//   inbox   what waits on you, whoever asked and wherever it is, and nothing else
//   work    what is being made: Reviews, Tasks, Workflows, History
//   agents  who works here, what each is doing, and the computer it runs on
//
// Settings is not a place: it is yours, behind your name at the top of Home.

import { parseBoardPath } from './view.ts';

export type Place = 'home' | 'inbox' | 'work' | 'agents';

/** The views of Work, in order. Tasks are a board's, so their address is the board's (`/boards/<board>/tasks`). */
export const WORK_VIEWS = ['reviews', 'tasks', 'workflows', 'history'] as const;
export type WorkView = (typeof WORK_VIEWS)[number];

export interface Where {
  /** The place that is lit. Null for the sign-in page and an address that is not one. */
  place: Place | null;
  /** Is it the front of a place: the phone's bar shows, and nothing is behind it. */
  root: boolean;
}

const at = (place: Place | null, root = false): Where => ({ place, root });

export function whereIs(path: string): Where {
  if (path === '/') return at('home', true);
  if (path === '/inbox') return at('inbox', true);
  if (path === '/work') return at('work', true);
  if (path === '/agents') return at('agents', true);
  if (path === '/settings' || path === '/search') return at('home');
  if (path.startsWith('/reviews/')) return at('work');
  // Where a link from outside lands: an account being connected, and what an agent asks.
  if (path.startsWith('/account/') || path.startsWith('/approve/')) return at('home');
  // Managing an integration's apps: behind Settings, for whoever goes there.
  if (path.startsWith('/manage/')) return at('home');
  const b = parseBoardPath(path);
  if (!b) return at(null);
  if (b.channel) return at('home');
  if (b.page === null) return at('home', true);
  if (b.page === 'inbox') return at('inbox', true);
  if (b.page === 'tasks') return at('work', true);
  return at('home');
}

/** The pages that manage an integration's apps, all behind its card in Settings. */
export const managePath = (integration: string, rest: string): string => `/manage/${encodeURIComponent(integration)}/${rest}`;

/** The release checks, behind their line among the connectors. */
export const releasesPath = (integration: string): string => managePath(integration, 'releases');

export const workPath = (view: Exclude<WorkView, 'tasks'>): string => `/work?tab=${view}`;

const isView = (v: string | null): v is WorkView => WORK_VIEWS.some((x) => x === v);
/** The view an address of Work names; Reviews when it names none. */
export const workView = (search: string): WorkView => {
  const tab = new URLSearchParams(search).get('tab');
  return isView(tab) ? tab : 'reviews';
};

/** Where an address of an earlier version went to, or null when it is a current one. */
export function movedTo(path: string, search = ''): string | null {
  const p = new URLSearchParams(search);
  if (path === '/pod' || path === '/overview') return '/agents';
  if (path === '/review') return workPath('reviews');
  if (path === '/activity') return workPath('history');
  if (path !== '/agents') return null;
  // The consent page of a service used to come back to Agents; what it says is in Settings.
  if (p.has('connected') || p.has('connect_error')) return `/settings?${p}`;
  const tab = p.get('tab');
  if (tab === null) return null;
  return tab === 'reviews' || tab === 'changes' ? workPath('reviews') : tab === 'history' ? workPath('history') : '/agents';
}
