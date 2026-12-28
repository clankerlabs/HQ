// src/account-link.machine.ts -- connecting one account of an app at an integration, as ONE machine.
//
//   idle       nothing asked: Connect is offered
//   starting   the integration was asked how the account is given
//   filling    it is given here: a form, or the service's own sign-in (src/app/AccountForm.tsx)
//   waiting    it is given at a page of the integration's: the person opens it and finishes there; the integration is asked every
//              few seconds whether they have
//   connected  the account is there
//   expired    it took too long: start again
//   failed     the integration refused: the reason is shown, start again
//
// A question about the account that got no answer changes nothing (`unread`): it is asked again.
// The hook is src/app/useAccountLink.ts; the table is decided in account-link.machine.test.ts.

import { defineMachine } from '@clankerlabs/common/core/machine';

export const accountLink = defineMachine({
  name: 'account_link',
  initial: 'idle',
  events: ['start', 'form', 'pending', 'completed', 'expired', 'refused', 'unread'],
  states: {
    idle: { on: { start: { to: 'starting', effects: ['ask'] } } },
    starting: {
      on: {
        form: { to: 'filling' },
        pending: { to: 'waiting', effects: ['watch'] },
        completed: { to: 'connected' },
        expired: { to: 'expired' },
        refused: { to: 'failed' },
      },
    },
    filling: { on: { completed: { to: 'connected' } } },
    waiting: {
      on: {
        pending: { to: 'waiting' },
        unread: { to: 'waiting' },
        completed: { to: 'connected' },
        expired: { to: 'expired' },
        refused: { to: 'failed' },
      },
    },
    connected: { terminal: true },
    expired: { on: { start: { to: 'starting', effects: ['ask'] } } },
    failed: { on: { start: { to: 'starting', effects: ['ask'] } } },
  },
});

export type AccountLinkState = (typeof accountLink.stateNames)[number];

/** What a failure to ask about the account means: a refusal ends it, no answer (or a fault there) does not. */
export function unanswered(e: unknown): 'unread' | 'refused' {
  const status = typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : 0;
  return status === 0 || status === 429 || status >= 500 ? 'unread' : 'refused';
}
