// src/chat/failure.ts -- what a thrown value says, for the screens that word a refusal.
// What is thrown is an `ApiError` (src/api.ts) most of the time, but anything can be.

/** The `message` of what was thrown, when it has one. */
export function messageOf(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'message' in e && typeof e.message === 'string' ? e.message : undefined;
}

/** The `name` of what was thrown (`TypeError`, `AbortError`), when it has one. */
export function nameOf(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'name' in e && typeof e.name === 'string' ? e.name : undefined;
}

/** The HTTP `status` of what was thrown, when it has one (an `ApiError`). */
export function statusOf(e: unknown): number | undefined {
  return typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : undefined;
}
