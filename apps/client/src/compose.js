// src/compose.js -- text put into a composer from outside it ("edit and resend", "ask
// about this"): `{channel, re, text, nonce}` waiting in the chat provider for the composer
// of that channel and thread to take it. Plain JavaScript (compose.test.js).
//
// The wait is bounded: a composer that never comes (the person went elsewhere, the
// channel is gone) would leave the text there to land in some other composer much later,
// so a request older than COMPOSE_TTL_MS is cleared and never taken.

export const COMPOSE_TTL_MS = 30 * 1000;

/**
 * What the composer for (`channel`, `re`) does with the request now:
 *   'none'  there is none
 *   'take'  it is for this composer: put the text in and clear it
 *   'wait'  it is for another composer: leave it (that one may be mounted, or about to be)
 *   'stale' it is too old, whoever it was for: clear it, put nothing anywhere
 */
export function composeFor(compose, { channel, re = null }, now = Date.now(), ttl = COMPOSE_TTL_MS) {
  if (!compose || typeof compose.text !== 'string') return 'none';
  const age = now - (Number.isFinite(compose.nonce) ? compose.nonce : 0);
  if (age > ttl) return 'stale';
  if (compose.channel !== channel || (compose.re || null) !== (re || null)) return 'wait';
  return 'take';
}

/** Milliseconds until a request that was not taken is cleared (0 when it already may be). */
export function composeExpiresIn(compose, now = Date.now(), ttl = COMPOSE_TTL_MS) {
  if (!compose) return 0;
  return Math.max(0, (Number.isFinite(compose.nonce) ? compose.nonce : 0) + ttl - now);
}
