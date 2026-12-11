/**
 * `@clankerlabs/common/react`: the hooks over `./core`. No DOM import: the platform is read
 * through `globalThis`, so a native client takes what applies (`useNow`,
 * `useRelativeTimeTick`) and a web app the rest.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  applyStoredTheme,
  applyTheme,
  prefersLight,
  resolveTheme,
  writeThemeMode,
  type ApplyStoredThemeOptions,
  type ThemeGlobals,
  type ThemeMode,
} from "../core/theme.js";

interface MediaQueryLike {
  matches: boolean;
  addEventListener(type: "change", cb: () => void): void;
  removeEventListener(type: "change", cb: () => void): void;
}

type Platform = Omit<ThemeGlobals, "matchMedia"> & {
  matchMedia?: (query: string) => MediaQueryLike;
};

const platform = (): Platform => globalThis as unknown as Platform;

/** A clock that ticks every `every` ms, for "typing…" and "5m ago". */
export function useNow(every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

/** A counter that advances every `intervalMs`, so a relative time re-renders instead of freezing at first paint. */
export function useRelativeTimeTick(intervalMs = 60_000): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return tick;
}

// One list and one subscribe/read pair per query, made once: a fresh subscribe function
// each render makes React unsubscribe and subscribe again on every render.
const queries = new Map<
  string,
  { subscribe: (cb: () => void) => () => void; read: () => boolean }
>();

function mediaOf(query: string) {
  let q = queries.get(query);
  if (!q) {
    const list = platform().matchMedia?.(query) ?? null;
    q = {
      subscribe: (cb) => {
        if (!list) return () => {};
        list.addEventListener("change", cb);
        return () => list.removeEventListener("change", cb);
      },
      read: () => (list ? list.matches : false),
    };
    queries.set(query, q);
  }
  return q;
}

const never = () => false;

/** Does the media query match? False where the platform cannot be asked (a server render). */
export function useMedia(query: string): boolean {
  const q = mediaOf(query);
  return useSyncExternalStore(q.subscribe, q.read, never);
}

export type UseThemeOptions = ApplyStoredThemeOptions;

/**
 * The theme choice and its setter. On mount the stored choice (a legacy key moved over)
 * is applied to the document; `system` follows the platform while it is selected. Call
 * `applyStoredTheme(globalThis, opts)` once before React renders to avoid a flash.
 * `opts` is read on the first render only.
 */
export function useTheme(
  opts: UseThemeOptions = {},
): [ThemeMode, (mode: ThemeMode) => void] {
  const [options] = useState(() => opts);
  const [mode, setMode] = useState<ThemeMode>(
    () => applyStoredTheme(platform(), options).mode,
  );
  useEffect(() => {
    const g = platform();
    applyTheme(g.document, resolveTheme(mode, prefersLight(g)), options);
    if (mode !== "system" || !g.matchMedia) return undefined;
    const list = g.matchMedia("(prefers-color-scheme: light)");
    const on = () =>
      applyTheme(g.document, resolveTheme("system", list.matches), options);
    list.addEventListener("change", on);
    return () => list.removeEventListener("change", on);
  }, [mode, options]);
  const set = useCallback(
    (next: ThemeMode) => {
      writeThemeMode(platform().localStorage, next, options);
      setMode(next);
    },
    [options],
  );
  return [mode, set];
}
