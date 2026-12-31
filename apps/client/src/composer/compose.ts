// src/composer/compose.ts -- text put into a composer from outside it ("edit and resend", "ask
// about this"): `{channel, re, text, nonce}` waiting in the chat provider for the composer
// of that channel and thread to take it. Plain TypeScript (compose.test.ts).
//
// The wait is bounded: a composer that never comes (the person went elsewhere, the
// channel is gone) would leave the text there to land in some other composer much later,
// so a request older than COMPOSE_TTL_MS is cleared and never taken.

export const COMPOSE_TTL_MS = 30 * 1000;

/** Text waiting for a composer: for the thread `re` of `channel` (null: a new thread), made at `nonce` (ms). */
export interface ComposeRequest {
  readonly channel: string;
  readonly re?: string | null;
  readonly text: string;
  readonly nonce: number;
}

export type ComposeVerdict = "none" | "take" | "wait" | "stale";

// A request that was not made by the book (no nonce) counts as made at 0: long ago.
const madeAt = (compose: Partial<ComposeRequest>): number =>
  typeof compose.nonce === "number" && Number.isFinite(compose.nonce)
    ? compose.nonce
    : 0;

/**
 * What the composer for (`channel`, `re`) does with the request now:
 *   'none'  there is none
 *   'take'  it is for this composer: put the text in and clear it
 *   'wait'  it is for another composer: leave it (that one may be mounted, or about to be)
 *   'stale' it is too old, whoever it was for: clear it, put nothing anywhere
 */
export function composeFor(
  compose: Partial<ComposeRequest> | null | undefined,
  { channel, re = null }: { channel: string; re?: string | null },
  now: number = Date.now(),
  ttl: number = COMPOSE_TTL_MS,
): ComposeVerdict {
  if (!compose || typeof compose.text !== "string") return "none";
  const age = now - madeAt(compose);
  if (age > ttl) return "stale";
  if (compose.channel !== channel || (compose.re || null) !== (re || null))
    return "wait";
  return "take";
}

/** Milliseconds until a request that was not taken is cleared (0 when it already may be). */
export function composeExpiresIn(
  compose: Partial<ComposeRequest> | null | undefined,
  now: number = Date.now(),
  ttl: number = COMPOSE_TTL_MS,
): number {
  if (!compose) return 0;
  return Math.max(0, madeAt(compose) + ttl - now);
}
