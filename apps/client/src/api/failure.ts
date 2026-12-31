// src/api/failure.ts -- what a thrown value says, for the screens that word a refusal.
// What is thrown is an `ApiError` (src/api/api.ts) most of the time, but anything can be.

/** What a failure may carry: an ApiError, a FeedError, a thrown Error, or nothing of the sort. */
interface Failure {
  readonly status?: unknown;
  readonly code?: unknown;
  readonly name?: unknown;
  readonly offline?: unknown;
  readonly timeout?: unknown;
  readonly timedOut?: unknown;
  readonly message?: unknown;
}

export const failureOf = (e: unknown): Failure | null =>
  typeof e === "object" && e !== null ? e : null;

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The `message` of what was thrown; empty when it has none. */
export const messageOf = (e: unknown): string =>
  textOf(failureOf(e)?.message) ?? "";

/** The `name` of what was thrown (`TypeError`, `AbortError`), when it has one. */
export const nameOf = (e: unknown): string | undefined =>
  textOf(failureOf(e)?.name);

/** The gateway's word for what went wrong, when it gave one. */
export const codeOf = (e: unknown): string | null =>
  textOf(failureOf(e)?.code) || null;

/** The HTTP `status` of what was thrown, when it has one (an `ApiError`). */
export function statusOf(e: unknown): number | undefined {
  const status = failureOf(e)?.status;
  return typeof status === "number" && Number.isInteger(status)
    ? status
    : undefined;
}
