// The gateways this machine is signed in to, as the coordinator says it.
import { isObject } from "../../../coordinator/src/client/wire.ts";
import {
  capture,
  coordinatorBin,
  reasonOf,
  type Env,
} from "../launch/programs.ts";
import { parseJson } from "../shared/text.ts";

export interface SignIn {
  server: string;
  login: string | null;
  /** Null when the gateway could not be asked; `error` says why. */
  signed_in: boolean | null;
  error?: string;
}

export interface SignIns {
  gateways: SignIn[];
  /** Why the coordinator could not say, and its exit code (0 when it could). */
  note: string | null;
  code: number;
}

/** Asks each gateway (`whoami --all`: one JSON object a line). */
export function readSignIns(env: Env): SignIns {
  const r = capture(coordinatorBin(env), ["whoami", "--all"], env);
  const gateways = r.out
    .split("\n")
    .map(parseJson)
    .filter(isObject)
    .map(
      (g): SignIn => ({
        server: String(g.server),
        login: typeof g.login === "string" ? g.login : null,
        signed_in: typeof g.signed_in === "boolean" ? g.signed_in : null,
        ...(g.error ? { error: String(g.error) } : {}),
      }),
    );
  return {
    gateways,
    note: r.code === 0 ? null : reasonOf(r, "whoami"),
    code: r.code,
  };
}

export function signInText({ signed_in, error }: SignIn): string {
  if (signed_in === null) return `not reached${error ? `: ${error}` : ""}`;
  return signed_in ? "signed in" : "signed out by the gateway (hq login)";
}
