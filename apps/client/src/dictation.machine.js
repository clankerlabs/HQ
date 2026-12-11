// src/dictation.machine.js -- dictation (speech typed into the composer) as ONE machine.
//
//   off        nothing is listening
//   listening  the browser's recognition is on, writing into the composer it was started in
//
// Dictation belongs to one composer (a board, a channel, a thread): `rekey` (the composer
// now shows another channel or thread) ends it, so words never land in another channel's
// text. `denied` (the microphone was refused, or the recognition keeps stalling) ends it
// too, once, with a word to the person: it never starts over by itself. The controller is
// src/voice-control.js; the table is decided in dictation.machine.test.js.

import { defineMachine } from '@clankerlabs/common/core/machine';

export const dictation = defineMachine({
  name: 'dictation',
  initial: 'off',
  events: ['start', 'stop', 'denied', 'rekey', 'teardown'],
  states: {
    off: {
      on: {
        start: { to: 'listening', effects: ['listen'] },
        teardown: { to: 'off' },
      },
    },
    listening: {
      on: {
        stop: { to: 'off', effects: ['stop-listening'] },
        denied: { to: 'off', effects: ['stop-listening', 'say-refused'] },
        rekey: { to: 'off', effects: ['stop-listening'] },
        teardown: { to: 'off', effects: ['stop-listening'] },
      },
    },
  },
});
