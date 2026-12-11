// src/delete.machine.js -- deleting a message of mine as ONE machine.
//
//   idle      nothing asked
//   asking    "Delete this message?" is on screen, asked ONCE (a second tap on Delete does not
//             ask again)
//   deleting  the delete is on its way: the button is busy and a second tap is not a second
//             request
//   gone      deleted (terminal)
//
// A failed delete goes back to `idle` (the message is still there; a word said why). The
// dialog is src/chat/DeleteMessage.jsx; the table is decided in delete.machine.test.js.

import { defineMachine } from '@clankerlabs/common/core/machine';

export const deletion = defineMachine({
  name: 'delete',
  initial: 'idle',
  events: ['ask', 'cancel', 'confirm', 'deleted', 'failed'],
  states: {
    idle: {
      on: {
        ask: { to: 'asking' },
      },
    },
    asking: {
      on: {
        cancel: { to: 'idle' },
        confirm: { to: 'deleting', effects: ['send-delete'] },
      },
    },
    deleting: {
      on: {
        deleted: { to: 'gone' },
        failed: { to: 'idle', effects: ['say-failed'] },
      },
    },
    gone: { terminal: true },
  },
});
