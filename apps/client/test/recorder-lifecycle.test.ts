// test/recorder-lifecycle.test.ts -- every (state, event) pair of the voice note recorder is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate, transition } from "@clankerlabs/common/core/lifecycle";
import { recorder } from "../src/composer/recorder-lifecycle.ts";

const no = { refused: true } as const;

test("the recorder lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(recorder, {
    idle: {
      start: { to: "requesting", effects: ["request-microphone"] },
      granted: no,
      refused: no,
      finish: no,
      saved: no,
      failed: no,
      cancel: no,
      teardown: { to: "idle" },
      lost: no,
    },
    requesting: {
      start: no, // single flight: a second tap while the browser asks is not a second stream
      granted: { to: "recording", effects: ["begin-note"] },
      refused: { to: "idle", effects: ["say-refused"] },
      finish: no,
      saved: no,
      failed: no,
      cancel: { to: "idle", effects: ["abandon-request"] },
      teardown: { to: "idle", effects: ["abandon-request"] },
      lost: no,
    },
    recording: {
      start: no,
      granted: no,
      refused: no,
      finish: { to: "saving", effects: ["stop-note"] },
      saved: no,
      failed: no,
      cancel: { to: "idle", effects: ["cancel-note"] },
      teardown: { to: "idle", effects: ["cancel-note"] },
      lost: { to: "idle", effects: ["say-lost"] },
    },
    saving: {
      start: no,
      granted: no,
      refused: no,
      finish: no,
      saved: { to: "idle", effects: ["add-note"] },
      failed: { to: "idle", effects: ["say-failed"] },
      cancel: no,
      teardown: { to: "idle", effects: ["discard-note"] },
      lost: no,
    },
  });
  assert.equal(pairs, enumerate(recorder).length);
});

test("liveness: whatever state it is in, teardown or an answer brings it to idle", () => {
  for (const state of ["idle", "requesting", "recording", "saving"]) {
    const r = transition(recorder, state, "teardown");
    assert.ok(r.ok && r.state === "idle", state);
  }
});

test("every way out of an open microphone names the effect that lets it go", () => {
  const exits: [string, string][] = [
    ["requesting", "cancel"],
    ["requesting", "teardown"],
    ["recording", "cancel"],
    ["recording", "teardown"],
    ["recording", "finish"],
    ["saving", "teardown"],
  ];
  for (const [state, event] of exits) {
    const r = transition(recorder, state, event);
    assert.ok(r.ok && r.effects.length > 0, `${state} + ${event}`);
  }
});
