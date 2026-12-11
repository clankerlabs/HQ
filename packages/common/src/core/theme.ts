/**
 * ONE theme contract for every surface that uses it: a site, a web app, a native app.
 *
 *   - Three modes, `system | dark | light`, kept under ONE storage key.
 *     `migrateLegacyThemeKey` moves a choice kept under an earlier key over.
 *   - `system` follows the platform preference; dark is the fallback when nothing is known,
 *     because the palettes are dark-first and a light flash on a dark page is the visible
 *     failure.
 *   - A resolved theme is written as BOTH `data-theme="<theme>"` on the root element (what a
 *     site's `:root[data-theme="light"]` rules read) and the `dark` class (what a Tailwind
 *     `@custom-variant dark` reads), so either styling convention keeps working.
 *
 * No DOM types here: the document and the storage are passed in, structurally typed, so
 * this file runs anywhere and is tested without a browser. The inline script a page runs
 * BEFORE its styles does the same on the real DOM, and reads the same key.
 */
export const THEME_STORAGE_KEY = "clanker-theme";

export const THEME_MODES = ["system", "dark", "light"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];
export type ResolvedTheme = "dark" | "light";

export function isThemeMode(value: unknown): value is ThemeMode {
  return (THEME_MODES as readonly unknown[]).includes(value);
}

/** The storage a choice is kept in (`localStorage`, or anything with its two methods). */
export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ThemeKeyOptions {
  key?: string;
}

/** The stored mode, `fallback` (default `system`) when none is stored, unreadable or unknown. */
export function readThemeMode(
  storage: ThemeStorage | null | undefined,
  opts: ThemeKeyOptions & { fallback?: ThemeMode } = {},
): ThemeMode {
  const fallback = opts.fallback ?? "system";
  if (!storage) return fallback;
  try {
    const v = storage.getItem(opts.key ?? THEME_STORAGE_KEY);
    return isThemeMode(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

/** Stores the mode; false when the storage refused (private mode): the theme still applies for the session. */
export function writeThemeMode(
  storage: ThemeStorage | null | undefined,
  mode: ThemeMode,
  opts: ThemeKeyOptions = {},
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(opts.key ?? THEME_STORAGE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

/** `system` resolves by the platform preference; unknown preference means dark. */
export function resolveTheme(
  mode: ThemeMode,
  prefersLight: boolean | undefined,
): ResolvedTheme {
  if (mode === "dark" || mode === "light") return mode;
  return prefersLight ? "light" : "dark";
}

/** The two colours a `meta[name="theme-color"]` shows, per theme. */
export interface ThemeColors {
  dark: string;
  light: string;
}

/** What `applyTheme` needs of a document. */
export interface ThemeDocument {
  documentElement: {
    setAttribute(name: string, value: string): void;
    classList: { toggle(name: string, force?: boolean): unknown };
  };
  querySelector(
    selector: string,
  ): { setAttribute(name: string, value: string): void } | null;
}

export function applyTheme(
  doc: ThemeDocument | null | undefined,
  theme: ResolvedTheme,
  opts: { metaColors?: ThemeColors } = {},
): void {
  if (!doc) return;
  doc.documentElement.setAttribute("data-theme", theme);
  doc.documentElement.classList.toggle("dark", theme === "dark");
  if (opts.metaColors) {
    const meta = doc.querySelector('meta[name="theme-color"]:not([media])');
    if (meta) meta.setAttribute("content", opts.metaColors[theme]);
  }
}

/**
 * A choice stored under an older key moves under the one key: when nothing is stored
 * under `key` and a legacy key holds a mode, it is written under `key` and the legacy
 * entry removed. The mode moved, or null.
 */
export function migrateLegacyThemeKey(
  storage: ThemeStorage | null | undefined,
  legacyKeys: readonly string[],
  opts: ThemeKeyOptions = {},
): ThemeMode | null {
  if (!storage) return null;
  const key = opts.key ?? THEME_STORAGE_KEY;
  try {
    if (isThemeMode(storage.getItem(key))) return null;
    for (const legacy of legacyKeys) {
      const v = storage.getItem(legacy);
      if (!isThemeMode(v)) continue;
      storage.setItem(key, v);
      storage.removeItem?.(legacy);
      return v;
    }
  } catch {
    /* unreadable storage: nothing to move */
  }
  return null;
}

/** The platform globals `applyStoredTheme` reads, so a caller passes `globalThis` or a fake. */
export interface ThemeGlobals {
  localStorage?: ThemeStorage;
  document?: ThemeDocument;
  matchMedia?: (query: string) => { matches: boolean };
}

export interface ApplyStoredThemeOptions extends ThemeKeyOptions {
  metaColors?: ThemeColors;
  /** The mode when none is stored. Default `system`. */
  defaultMode?: ThemeMode;
  /** Older keys a choice may still sit under. */
  legacyKeys?: readonly string[];
}

/** The platform's answer, or undefined where it cannot be asked. */
export function prefersLight(g: ThemeGlobals): boolean | undefined {
  try {
    return g.matchMedia?.("(prefers-color-scheme: light)").matches;
  } catch {
    return undefined;
  }
}

/**
 * Before the first paint: read (after moving a legacy choice), resolve, apply. Returns the
 * mode and the theme it resolved to.
 */
export function applyStoredTheme(
  g: ThemeGlobals,
  opts: ApplyStoredThemeOptions = {},
): { mode: ThemeMode; theme: ResolvedTheme } {
  if (opts.legacyKeys?.length)
    migrateLegacyThemeKey(g.localStorage, opts.legacyKeys, opts);
  const mode = readThemeMode(g.localStorage, {
    ...opts,
    fallback: opts.defaultMode ?? "system",
  });
  const theme = resolveTheme(mode, prefersLight(g));
  applyTheme(g.document, theme, opts);
  return { mode, theme };
}
