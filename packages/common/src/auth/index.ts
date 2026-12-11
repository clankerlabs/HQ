/**
 * `@clankerlabs/common/auth`: the ONE auth stack of the family. Better Auth is the login
 * layer (`createAuth`, in `./auth/better-auth`), admission is enforced at its boundary
 * (`accessGate` and the two hooks the factory wires), and a product's own session is an
 * opaque hashed token the bridge mints (`createSessionBridge`). Runtime-neutral
 * (WebCrypto, no `node:`, no `better-auth` import but types).
 */
// `createAuth` is `@clankerlabs/common/auth/better-auth`: it imports `better-auth` (ESM-only),
// which this entry never does, so a product's CommonJS test runner can load the gate, the
// bridge and the helpers without the login library.
export { AUTH_BASE_PATH } from "./base-path.js";
export {
  ACCESS_REFUSAL_CODE,
  AccessGateRefusedError,
  OAUTH_SESSIONLESS_PATHS,
  ORG_REFUSAL_CODE,
  accessGate,
  accessGateAccountCreateBefore,
  accessGateOAuthHook,
  accessGateSessionCreateBefore,
  accessGateTokenHook,
  enforceAccessGate,
  isAccessRefusal,
  isGatedOAuthPath,
  type AccessGateDeps,
  type AccessGateRefusal,
  type AccessRefusal,
  type AdmitInput,
  type GateAccount,
  type GateContext,
} from "./access-gate.js";
export {
  SIGN_UP_REFUSED_ERROR,
  SignUpRefusedError,
  providerOfUserCreation,
  refuseSignUpFromSignInOnlyProviders,
} from "./sign-in-only.js";
export {
  DEFAULT_SESSION_TTL_MS,
  SOCIAL_PROVIDERS,
  createSessionBridge,
  loginProviderSlug,
  type SessionBridge,
  type SessionBridgeOptions,
  type SessionTokenStore,
} from "./session-bridge.js";
export { bytesToHex, generateToken, hashToken, verifyToken } from "./token.js";
export {
  GITHUB_TOKEN_ENDPOINT,
  githubExchange,
  githubReason,
  instrumentGithubExchange,
  recordReason,
  takeReason,
  withReason,
  type ExchangeHelpers,
} from "./github-exchange.js";
export {
  GITHUB_API,
  GithubHttpError,
  githubApi,
  githubUserIdFrom,
  type GithubAccount,
  type GithubApi,
  type GithubApiOptions,
  type GithubOrgAdminCheck,
  type GithubOrgRef,
} from "./github.js";
