// src/composer/dictation-lifecycle.ts -- dictation (speech typed into the composer) as ONE lifecycle.
//
//   off        nothing is listening
//   listening  the browser's recognition is on, writing into the composer it was started in
//
// Dictation belongs to one composer (a board, a channel, a thread): `rekey` (the composer
// now shows another channel or thread) ends it, so words never land in another channel's
// text. `denied` (the microphone was refused, or the recognition keeps stalling) ends it
// too, once, with a word to the person: it never starts over by itself. The controller is
// src/composer/voice-control.ts; the table is decided in dictation-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const dictation = defineLifecycle({
  name: "dictation",
  initial: "off",
  events: ["start", "stop", "denied", "rekey", "teardown"],
  states: {
    off: {
      on: {
        start: { to: "listening", effects: ["listen"] },
        teardown: { to: "off" },
      },
    },
    listening: {
      on: {
        stop: { to: "off", effects: ["stop-listening"] },
        denied: { to: "off", effects: ["stop-listening", "say-refused"] },
        rekey: { to: "off", effects: ["stop-listening"] },
        teardown: { to: "off", effects: ["stop-listening"] },
      },
    },
  },
});
