// src/edit.machine.js -- editing a message of mine, in place, as ONE machine.
//
//   editing  the box is open with the text
//   saving   the edit is on its way: the box is busy, a second save is refused
//   failed   the save did not go: the box STAYS OPEN with the person's text and says so
//            (so the text they had written is never lost)
//   closed   saved, or cancelled (terminal: the box is gone)
//
// The box is src/chat/Editor.jsx; the table is decided in edit.machine.test.js.

import { defineMachine } from '@clankerlabs/common/core/machine';

export const edit = defineMachine({
  name: 'edit',
  initial: 'editing',
  events: ['save', 'saved', 'save_failed', 'typed', 'cancel'],
  states: {
    editing: {
      on: {
        save: { to: 'saving', effects: ['send-edit'] },
        typed: { to: 'editing' },
        cancel: { to: 'closed' },
      },
    },
    saving: {
      on: {
        saved: { to: 'closed' },
        save_failed: { to: 'failed', effects: ['show-error'] },
      },
    },
    failed: {
      on: {
        save: { to: 'saving', effects: ['send-edit'] },
        typed: { to: 'editing' },
        cancel: { to: 'closed' },
      },
    },
    closed: { terminal: true },
  },
});
