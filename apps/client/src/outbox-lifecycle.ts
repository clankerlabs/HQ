// src/outbox-lifecycle.ts -- a post of mine on its way, as ONE lifecycle.
//
// A message is "pending" from the moment the person presses send until the board's own copy
// of it is on screen. What is not known is whether a request that got no answer landed, so
// that is its own state: UNKNOWN. The post's key (its `id` on the board) is made when the
// person presses send and is reused by every retry, so a retry can never post twice: the
// board answers a repeated key with the message it already holds.
//
//   sending    the request is in flight
//   unknown    no answer (a lost response, a timeout, a server error): it may have landed;
//              the feed or a read by its key says so, and Retry is safe
//   failed     the board refused it: nothing landed, the person can retry or discard
//   landed     the board's copy is here (terminal: the pending row is gone)
//   discarded  the person gave up on it (terminal)
//
// Events: answered (the board's answer came), refused (a definite refusal), lost (no usable
// answer), seen (a message with this key arrived on the feed or by a read), retry, discard.

import { defineLifecycle, transition } from '@clankerlabs/common/core/lifecycle';

export type OutboxState = 'sending' | 'unknown' | 'failed' | 'landed' | 'discarded';
export type OutboxEvent = 'answered' | 'refused' | 'lost' | 'seen' | 'retry' | 'discard';

export const outbox = defineLifecycle<OutboxState, OutboxEvent>({
  name: 'outbox_item',
  initial: 'sending',
  events: ['answered', 'refused', 'lost', 'seen', 'retry', 'discard'],
  states: {
    sending: {
      on: {
        answered: { to: 'landed' },
        refused: { to: 'failed' },
        lost: { to: 'unknown' },
        seen: { to: 'landed' },
      },
    },
    unknown: {
      on: {
        answered: { to: 'landed' },
        refused: { to: 'failed' },
        seen: { to: 'landed' },
        retry: { to: 'sending', effects: ['post'] },
        discard: { to: 'discarded' },
      },
    },
    failed: {
      on: {
        seen: { to: 'landed' },
        retry: { to: 'sending', effects: ['post'] },
        discard: { to: 'discarded' },
      },
    },
    landed: { terminal: true },
    discarded: { terminal: true },
  },
});

/** The state an item moves to on an event, or null when the lifecycle refuses the pair. */
export function moveOf(state: string, event: OutboxEvent): OutboxState | null {
  const r = transition(outbox, state, event);
  return r.ok ? r.state : null;
}

/** A thrown failure that may carry an HTTP status (an ApiError, a FeedError). */
const isFailure = (e: unknown): e is { readonly status?: unknown } => typeof e === 'object' && e !== null;

/** What a failed request means: a definite refusal (nothing landed) or no usable answer (it may have). */
export function classify(e: unknown): 'refused' | 'lost' {
  const status = isFailure(e) && typeof e.status === 'number' && Number.isInteger(e.status) ? e.status : null;
  // A client error says no. A timeout, a dropped connection and a 5xx leave it open.
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'refused' : 'lost';
}
