// Every request this client makes: its end (a timeout, a caller's cancellation), the rule that a token
// goes over https only, and the refusal a server answers with.
import { AsyncLocalStorage } from "node:async_hooks";
import { cleartextProblem } from "./gateways.ts";
import type { Refusal } from "./wire.ts";

/**
 * A call that its caller may stop. `cancellation.run(signal, fn)` makes `signal` the one that every request
 * to the server made inside `fn` ends with, and the one a sync or a publish looks at before each repository.
 * A git command that is already running is left to finish: stopped half way it could leave a checkout between
 * two commits. The MCP server uses it for a cancelled tool call.
 */
export const cancellation = new AsyncLocalStorage<AbortSignal>();

export function stopIfCancelled(): void {
  if (cancellation.getStore()?.aborted) throw new Error("cancelled");
}

/**
 * One path segment from a name or an id that a caller (a tool input, a config file) chose.
 * `encodeURIComponent` leaves `.` and `..` alone and a URL's dot segments are resolved before the
 * request is sent, so `..` would name the parent route instead of the object.
 */
export function pathSegment(value: unknown): string {
  const s = String(value);
  if (s === "" || s === "." || s === "..")
    throw new Error(`\`${s}\` is not a valid name or id`);
  return encodeURIComponent(s);
}

/** How long a request waits for its answer; a long poll (a `wait` in its query) waits longer. */
const REQUEST_TIMEOUT_MS = 30_000;
const LONG_POLL_TIMEOUT_MS = 10 * 60_000;
const timeoutFor = (url: string): number =>
  Number(new URL(url).searchParams.get("wait")) > 0
    ? LONG_POLL_TIMEOUT_MS
    : REQUEST_TIMEOUT_MS;

/**
 * `fetch` with an end: every request of this client goes through it. `init.signal` (a caller's
 * cancellation) still ends it; `timeoutMs` (default: by the URL, see timeoutFor) ends it too, with an
 * error that says which server did not answer. `secret: true` says the request carries a token, which
 * goes over https only, or over http to this machine (gateways.ts cleartextProblem).
 */
export async function timedFetch(
  url: string,
  {
    secret = false,
    timeoutMs = timeoutFor(url),
    ...init
  }: RequestInit & { secret?: boolean; timeoutMs?: number } = {},
): Promise<Response> {
  const insecure = secret ? cleartextProblem(url) : null;
  if (insecure) throw new Error(insecure);
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  } catch (e) {
    if (timeout.aborted && !init.signal?.aborted)
      throw new Error(
        `${new URL(url).origin} did not answer in ${timeoutMs / 1000} s`,
      );
    throw e;
  }
}

/** The words of a refusal: its detail, its error, or all of it. */
export function refusalText(data: unknown): string {
  if (typeof data === "string") return data;
  const { detail, error } = (data ?? {}) as Refusal;
  if (detail) return detail;
  if (typeof error === "string") return error;
  return error?.message ?? JSON.stringify(data);
}

/** A refusal from the server: the HTTP status, its JSON body, and that body's stable `code`. */
export class GatewayError extends Error {
  readonly status: number;
  readonly data: unknown;
  readonly code: string | undefined;
  constructor(status: number, data: unknown) {
    super(refusalText(data));
    this.status = status;
    this.data = data;
    this.code = (data as Refusal | null)?.code;
  }
}
