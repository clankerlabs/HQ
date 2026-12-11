// src/app/hooks.js -- the small browser facts the screens share.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

// The wide breakpoint: below it the conversation list is the home screen and
// a conversation, a thread or the info each takes the whole screen.
const WIDE = '(min-width: 860px)';

// One MediaQueryList and one subscribe/read pair per query, made once: a
// fresh subscribe function each render would make React unsubscribe and
// subscribe again on every render of every component that asks.
const queries = new Map();
function mediaOf(query) {
  let q = queries.get(query);
  if (!q) {
    const list = globalThis.matchMedia ? globalThis.matchMedia(query) : null;
    q = {
      subscribe: (cb) => {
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

export function useMedia(query) {
  const q = mediaOf(query);
  return useSyncExternalStore(q.subscribe, q.read, never);
}

export const useNarrow = () => !useMedia(WIDE);

/** A clock that ticks, for "typing" and "5m ago". */
export function useNow(every = 1000) {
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
export function useBottomSheet(open) {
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
export function useViewportHeight() {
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
export function useCopy(ms = 1500) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(
    async (text) => {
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

/** The browser's notification permission, or 'unsupported'. */
export function notificationPermission() {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** May a notification be shown now: the setting is on and the browser lets us. */
export const notificationsAllowed = (setting) => setting !== 'off' && notificationPermission() === 'granted';

/**
 * Turning notifications on, from wherever it is offered (the list's banner,
 * Settings): ask the browser if it has not been asked, then keep the choice.
 */
export async function enableNotifications(remember) {
  if (notificationPermission() === 'default') {
    try {
      await Notification.requestPermission();
    } catch (e) {
      /* the browser said no */
    }
  }
  return remember({ notifications: 'on' });
}
