// src/app/hooks.ts -- the small browser facts the screens share.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { boardPath, type BoardPathOptions } from '@/view.ts';
import { needsHomeScreen } from '@/notify-state.ts';
import type { AppSettings } from './AppContext.tsx';

/** The address of a board's page (or channel); the app's root while no board is open. */
export function boardAt(board: string | null, opts?: BoardPathOptions): string {
  return board === null ? '/' : boardPath(board, opts);
}

/** What a thrown value says: its `message` when it has one, else nothing (an empty, falsy string). */
export function messageOf(e: unknown): string {
  return typeof e === 'object' && e !== null && 'message' in e && typeof e.message === 'string' ? e.message : '';
}

// The wide breakpoint: below it the conversation list is the home screen and
// a conversation, a thread or the info each takes the whole screen.
const WIDE = '(min-width: 860px)';

// One MediaQueryList and one subscribe/read pair per query, made once: a
// fresh subscribe function each render would make React unsubscribe and
// subscribe again on every render of every component that asks.
interface Media {
  subscribe: (cb: () => void) => () => void;
  read: () => boolean;
}
const queries = new Map<string, Media>();
function mediaOf(query: string): Media {
  let q = queries.get(query);
  if (!q) {
    const list = globalThis.matchMedia ? globalThis.matchMedia(query) : null;
    q = {
      subscribe: (cb: () => void) => {
        if (!list) return () => {};
        list.addEventListener('change', cb);
        return () => list.removeEventListener('change', cb);
      },
      read: () => (list ? list.matches : false),
    };
    queries.set(query, q);
  }
  return q;
}

const never = () => false;

export function useMedia(query: string): boolean {
  const q = mediaOf(query);
  return useSyncExternalStore(q.subscribe, q.read, never);
}

export const useNarrow = () => !useMedia(WIDE);

/** A clock that ticks, for "typing" and "5m ago". */
export function useNow(every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

// Bottom sheets that are open (an action list in a drawer).  A drawer
// positions itself against the keyboard (vaul's own input handling) and fixes
// the page while it is open; the scroll correction below would pull the page
// the other way under it, so it stands down while one is open.
let bottomSheets = 0;
let resync = () => {};

/** Mark a bottom sheet (a vaul drawer) as open for as long as `open` is true. */
export function useBottomSheet(open: boolean): void {
  useEffect(() => {
    if (!open) return undefined;
    bottomSheets += 1;
    return () => {
      bottomSheets -= 1;
      resync();
    };
  }, [open]);
}

// The VISIBLE height, as --app-height on the document: mobile Safari shrinks
// only the visual viewport when the keyboard comes up, so a `100dvh` layout
// put the composer under the keys.  With the layout sized to the visual
// viewport the composer sits on top of them.  --app-top is where that visible
// part starts (iOS also scrolls the page up under the keys): a full-screen
// page of a form is fixed to exactly this box, so the keyboard only ever
// covers what is below it.
export function useViewportHeight(): void {
  useEffect(() => {
    const vv = globalThis.visualViewport;
    const root = globalThis.document && globalThis.document.documentElement;
    if (!vv || !root) return undefined;
    const apply = () => {
      root.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
      root.style.setProperty('--app-top', `${Math.round(vv.offsetTop)}px`);
      // iOS scrolls the page up under the keys; the layout already moved.
      if (vv.offsetTop > 0 && !bottomSheets && globalThis.scrollTo) globalThis.scrollTo(0, 0);
    };
    resync = apply;
    apply();
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    return () => {
      resync = () => {};
      vv.removeEventListener('resize', apply);
      vv.removeEventListener('scroll', apply);
    };
  }, []);
}

/**
 * Copy to the clipboard: `[copied, copy]`, `copied` true for a moment after a
 * copy took (every Copy button shows the same tick). `copy` resolves false
 * when the browser has no clipboard; the text stays selectable then.
 */
export function useCopy(ms = 1500): [boolean, (text: string) => Promise<boolean>] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(
    async (text: string) => {
      try {
        await globalThis.navigator.clipboard.writeText(text);
      } catch (e) {
        return false;
      }
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), ms);
      return true;
    },
    [ms],
  );
  return [copied, copy];
}

/** An iPhone or iPad with the app in a browser tab: it gives notifications only from the Home Screen. */
export function mustInstall(): boolean {
  const nav = globalThis.navigator as Navigator & { standalone?: boolean };
  return needsHomeScreen({ userAgent: nav.userAgent, touchPoints: nav.maxTouchPoints || 0, standalone: nav.standalone === true || Boolean(globalThis.matchMedia?.('(display-mode: standalone)').matches) });
}

/** The browser's notification permission, or 'unsupported'. */
export function notificationPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** May a notification be shown now: the setting is on and the browser lets us. */
export const notificationsAllowed = (setting: string | undefined): boolean => setting !== 'off' && notificationPermission() === 'granted';

/**
 * Turning notifications on, from wherever it is offered (the list's banner,
 * Settings): ask the browser if it has not been asked, then keep the choice.
 */
export async function enableNotifications(remember: (next: Partial<AppSettings>) => Promise<void>): Promise<void> {
  if (notificationPermission() === 'default') {
    try {
      await Notification.requestPermission();
    } catch (e) {
      /* the browser said no */
    }
  }
  return remember({ notifications: 'on' });
}
