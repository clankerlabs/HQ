// src/composer/recorder-lifecycle.ts -- the voice note recorder as ONE lifecycle.
//
//   idle        nothing is open
//   requesting  the browser is asking for the microphone (a person may take any time to answer)
//   recording   the microphone is open and a note is being made
//   saving      the note was ended: its bytes are being collected
//
// One recording at a time: a second tap while the microphone is being asked for, or while
// a note is made or saved, is refused and not a second stream. Every way out of
// `recording` and `requesting` names the effect that lets the microphone go, so no path
// leaves a stream open: `teardown` (the composer left, the channel changed) cancels
// whatever is open, even a request the person has not answered yet (`abandon-request`:
// the stream that arrives late is stopped on arrival). The controller around it is
// src/composer/voice-control.ts; the table is decided in recorder-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const recorder = defineLifecycle({
  name: "recorder",
  initial: "idle",
  events: [
    "start",
    "granted",
    "refused",
    "finish",
    "saved",
    "failed",
    "cancel",
    "teardown",
    "lost",
  ],
  states: {
    idle: {
      on: {
        start: { to: "requesting", effects: ["request-microphone"] },
        teardown: { to: "idle" },
      },
    },
    requesting: {
      on: {
        granted: { to: "recording", effects: ["begin-note"] },
        refused: { to: "idle", effects: ["say-refused"] },
        cancel: { to: "idle", effects: ["abandon-request"] },
        teardown: { to: "idle", effects: ["abandon-request"] },
      },
    },
    recording: {
      on: {
        finish: { to: "saving", effects: ["stop-note"] },
        cancel: { to: "idle", effects: ["cancel-note"] },
        teardown: { to: "idle", effects: ["cancel-note"] },
        lost: { to: "idle", effects: ["say-lost"] },
      },
    },
    saving: {
      on: {
        saved: { to: "idle", effects: ["add-note"] },
        failed: { to: "idle", effects: ["say-failed"] },
        teardown: { to: "idle", effects: ["discard-note"] },
      },
    },
  },
});

export type RecorderState = (typeof recorder.stateNames)[number];
