/**
 * Access refusals, read by CODE, in the two places a client meets them:
 *
 *   - at sign-in: the session bridge answers 403 `ORG_MEMBERSHIP_REQUIRED` when the
 *     person's team holds no access (`details.reason` says which: not a member, no grant,
 *     seats full, or the check could not be made), and a provider redirect can carry the
 *     same as `?error=org_membership_required` on the login URL;
 *   - after sign-in: any route answers 403 `ACCESS_REQUIRED` for a valid credential whose
 *     person holds no access any more. Not a payment state, not an expired session: the app
 *     signs out locally and says so.
 *
 * The messages are prose and are never matched.
 */
import { ErrorCodes } from "./error-envelope.js";

export const ORG_MEMBERSHIP_REQUIRED_CODE = ErrorCodes.ORG_MEMBERSHIP_REQUIRED;
export const ORG_MEMBERSHIP_REQUIRED_QUERY = "org_membership_required";
export const ACCESS_REQUIRED = ErrorCodes.ACCESS_REQUIRED;

export type SignInRefusalCode = typeof ORG_MEMBERSHIP_REQUIRED_CODE;

/** Why the server refused, as `details.reason` states it; an unknown value is kept as given. */
export type SignInRefusalReason =
  | "not_member"
  | "no_grant"
  | "seats_full"
  | "unverifiable"
  | (string & {});

export class SignInRefusedError extends Error {
  override readonly name = "SignInRefusedError";
  readonly code: SignInRefusalCode;
  readonly reason: SignInRefusalReason | null;
  constructor(
    code: SignInRefusalCode,
    reason: SignInRefusalReason | null = null,
  ) {
    super(`Sign-in refused (${code})`);
    this.code = code;
    this.reason = reason;
  }
}

/** The refusal in a session-bridge response, or null when the response is not one. */
export function refusalFromBridgeResponse(
  status: number,
  body: unknown,
): SignInRefusedError | null {
  if (status !== 403) return null;
  const error = (
    body as {
      error?: { code?: unknown; details?: { reason?: unknown } | null };
    } | null
  )?.error;
  if (error?.code !== ORG_MEMBERSHIP_REQUIRED_CODE) return null;
  const reason = error.details?.reason;
  return new SignInRefusedError(
    ORG_MEMBERSHIP_REQUIRED_CODE,
    typeof reason === "string" ? reason : null,
  );
}

/** Does a login URL's query string carry the org refusal? */
export function isOrgRefusalQuery(search: string): boolean {
  return (
    new URLSearchParams(search).get("error") === ORG_MEMBERSHIP_REQUIRED_QUERY
  );
}

/**
 * Any other `?error=` on the login URL, so the screen can say sign-in did not complete.
 * A refused code exchange also carries the provider's own reason as `?reason=`, shown
 * beside the code (`invalid_code: bad_verification_code`). Unsafe values are dropped.
 */
export function otherSignInErrorFromQuery(search: string): string | null {
  const params = new URLSearchParams(search);
  const value = params.get("error");
  if (!value || value === ORG_MEMBERSHIP_REQUIRED_QUERY) return null;
  const safe = /^[a-z0-9_]{1,64}$/i;
  if (!safe.test(value)) return null;
  const reason = params.get("reason");
  return reason && safe.test(reason) ? `${value}: ${reason}` : value;
}

/** True when a parsed envelope body is the access refusal. */
export function isAccessRequiredBody(body: unknown): boolean {
  const error = (body as { error?: unknown } | null)?.error;
  return (
    !!error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === ACCESS_REQUIRED
  );
}

/**
 * True when a thrown request error is the access refusal: a `403: <json>` message, or a
 * bare envelope thrown as the message.
 */
export function isAccessRequiredError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).trim();
  const m = /^403:\s*([\s\S]*)$/.exec(msg);
  try {
    return isAccessRequiredBody(JSON.parse(m ? m[1]! : msg));
  } catch {
    return false;
  }
}

/** A 403 whose body is the access refusal. Reads a clone, never the original. */
export async function isAccessRequiredResponse(res: {
  status: number;
  clone(): { json(): Promise<unknown> };
}): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    return isAccessRequiredBody(await res.clone().json());
  } catch {
    return false;
  }
}
