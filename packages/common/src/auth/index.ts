/**
 * `@clankerlabs/common/auth`: the ONE auth stack of the family. Better Auth is the login
 * layer (`createAuth`, in `./auth/better-auth`), admission is enforced at its boundary
 * by the two hooks the factory wires (`./access-gate`). Runtime-neutral
 * (no `node:`, no `better-auth` import but types).
 */
// `createAuth` is `@clankerlabs/common/auth/better-auth`: it imports `better-auth` (ESM-only),
// which this entry never does, so a product's CommonJS test runner can load the gate
// without the login library.
export { AUTH_BASE_PATH } from "./base-path.ts";
export {
  AccessGateRefusedError,
  ORG_REFUSAL_CODE,
  accessGateAccountCreateBefore,
  accessGateSessionCreateBefore,
  enforceAccessGate,
  isAccessRefusal,
  type AccessGateDeps,
  type AccessGateRefusal,
  type AccessRefusal,
  type AdmitInput,
  type GateAccount,
  type GateContext,
} from "./access-gate.ts";
export {
  SIGN_UP_REFUSED_ERROR,
  SignUpRefusedError,
  providerOfUserCreation,
  refuseSignUpFromSignInOnlyProviders,
} from "./sign-in-only.ts";
