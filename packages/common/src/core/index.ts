/**
 * `@clankerlabs/common/core`: what every runtime that uses it shares and no DOM is needed for.
 * Zero dependencies; `fetch`, `URL` and `Response` are the only platform globals used.
 */
export {
  ApiError,
  ErrorCodes,
  STATUS_CODES,
  codeForStatus,
  defineErrorCodes,
  errorBody,
  errorResponse,
  isErrorCode,
  readErrorEnvelope,
  type CodeForStatusOptions,
  type ErrorBody,
  type ErrorCode,
  type ErrorCodeTable,
  type ErrorEnvelope,
} from "./error-envelope.js";
export {
  ACCESS_REQUIRED,
  ORG_MEMBERSHIP_REQUIRED_CODE,
  ORG_MEMBERSHIP_REQUIRED_QUERY,
  SignInRefusedError,
  isAccessRequiredBody,
  isAccessRequiredError,
  isAccessRequiredResponse,
  isOrgRefusalQuery,
  otherSignInErrorFromQuery,
  refusalFromBridgeResponse,
  type SignInRefusalCode,
  type SignInRefusalReason,
} from "./access-refusal.js";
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
export {
  defineThemeTokens,
  themeCss,
  tokensToCssVars,
  type ThemeTokens,
  type TokenValues,
} from "./tokens.js";
export { parseSSEChunk, type SSECallbacks } from "./sse.js";
export {
  formatFutureTime,
  formatRelativeTime,
  type RelativeTimeOptions,
} from "./time.js";
export {
  contrastRatio,
  ensureContrast,
  parseHex,
  readableForeground,
  relativeLuminance,
  toHex,
} from "./color.js";
export {
  CODE_ALPHABET,
  CODE_LENGTH,
  codeFromBytes,
  formatCode,
  isCompleteCode,
  normalizeCode,
} from "./link-code.js";
export { constantTimeEqual } from "./compare.js";
export {
  MachineSpecError,
  defineMachine,
  enumerate,
  step,
  type Machine,
  type MachineSpec,
  type Pair,
  type RefusalReason,
  type StateSpec,
  type StepResult,
  type Transition,
} from "./machine.js";
