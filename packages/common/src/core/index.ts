/**
 * `@clankerlabs/common/core`: what every runtime that uses it shares and no DOM is needed for.
 * Zero dependencies; `fetch`, `URL` and `Response` are the only platform globals used.
 */
export {
  THEME_MODES,
  THEME_STORAGE_KEY,
  applyStoredTheme,
  applyTheme,
  isThemeMode,
  migrateLegacyThemeKey,
  prefersLight,
  readThemeMode,
  resolveTheme,
  writeThemeMode,
  type ApplyStoredThemeOptions,
  type ResolvedTheme,
  type ThemeColors,
  type ThemeDocument,
  type ThemeGlobals,
  type ThemeKeyOptions,
  type ThemeMode,
  type ThemeStorage,
} from "./theme.js";
export { parseSSEChunk, type SSECallbacks } from "./sse.js";
export {
  LifecycleSpecError,
  defineLifecycle,
  enumerate,
  transition,
  type Lifecycle,
  type LifecycleSpec,
  type Pair,
  type RefusalReason,
  type StateSpec,
  type TransitionResult,
  type Transition,
} from "./lifecycle.js";
