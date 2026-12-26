// src/confirm.machine.ts -- an action that asks first (make a channel private, remove an app), as ONE machine.
//
//   closed   the button that asks
//   asking   what will happen is on screen, with Yes and Cancel
//   working  Yes was pressed: both are off until the answer
//   failed   it did not take: the reason is shown, Yes tries again, Cancel leaves it as it was
//
// The component is src/app/Confirmed.tsx; the table is decided in confirm.machine.test.ts.

import { defineMachine } from '@clankerlabs/common/core/machine';

export const confirmation = defineMachine({
  name: 'confirmation',
  initial: 'closed',
  events: ['ask', 'cancel', 'confirm', 'done', 'refused'],
  states: {
    closed: { on: { ask: { to: 'asking' } } },
    asking: { on: { cancel: { to: 'closed' }, confirm: { to: 'working' } } },
    working: { on: { done: { to: 'closed' }, refused: { to: 'failed', effects: ['show-error'] } } },
    failed: { on: { cancel: { to: 'closed' }, confirm: { to: 'working' } } },
  },
});
