import test from "node:test";
import assert from "node:assert/strict";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";

import type { Message } from "../src/api/answers.ts";
import {
  devSwitch,
  nextSwitch,
  SWITCH_WAIT_MS,
  type Switch,
  type SwitchState,
} from "../src/team/dev-switch-lifecycle.ts";

const no = { refused: true } as const;
/** The queued `/select` message the agent was sent. */
const queued = (id: string): Message => ({
  id,
  channel: "agents/ada/pod",
  text: "/select acme/web",
  createdAt: "2026-12-01T00:00:00.000Z",
});
const to = <S extends SwitchState>(state: S, effects?: readonly string[]) =>
  effects ? { to: state, effects } : { to: state };

test("every (state, event) pair of switching the dev URL is decided", () => {
  const pairs = expectTable(devSwitch, {
    idle: {
      pick: to("sending"),
      sent: no,
      send_failed: no,
      landed: no,
      timeout: no,
      cancel: no,
    },
    sending: {
      pick: no,
      sent: to("waiting"),
      send_failed: to("idle"),
      landed: no,
      timeout: no,
      cancel: no,
    },
    waiting: {
      pick: no,
      sent: no,
      send_failed: no,
      landed: to("idle"),
      timeout: to("no_change"),
      cancel: to("idle", ["withdraw"]),
    },
    no_change: {
      pick: to("sending", ["withdraw"]),
      sent: no,
      send_failed: no,
      landed: to("idle"),
      timeout: no,
      cancel: to("idle", ["withdraw"]),
    },
  });
  assert.equal(pairs, 24);
});

test('a switch: asked, then waiting for the pod to say so; after the window it says "no change yet" and Cancel takes the request back', () => {
  const idle: Switch = { state: "idle", slug: null, at: 0, request: null };
  let s = idle;
  s = nextSwitch(s, "pick", { slug: "acme/web", now: 1000 });
  assert.deepEqual([s.state, s.slug], ["sending", "acme/web"]);
  s = nextSwitch(s, "sent", { request: queued("41"), now: 1500 });
  assert.deepEqual([s.state, s.request], ["waiting", queued("41")]);
  // Not yet: the pod still shows the old one, inside the window.
  assert.equal(
    nextSwitch(s, "tick", {
      selected: "acme/api",
      now: 1500 + SWITCH_WAIT_MS - 1,
    }).state,
    "waiting",
  );
  // The window is over.
  const late = nextSwitch(s, "tick", {
    selected: "acme/api",
    now: 1500 + SWITCH_WAIT_MS,
  });
  assert.equal(late.state, "no_change");
  // The pod changed after all.
  assert.equal(
    nextSwitch(late, "tick", {
      selected: "acme/web",
      now: 1500 + SWITCH_WAIT_MS + 10,
    }).state,
    "idle",
  );
  // Or the person gives up: the queued `/select` is to be withdrawn.
  const gaveUp = nextSwitch(late, "cancel", {});
  assert.deepEqual([gaveUp.state, gaveUp.withdraw], ["idle", queued("41")]);
  assert.equal(gaveUp.request, null);
  // A failed send leaves nothing waiting.
  assert.equal(
    nextSwitch(
      nextSwitch(idle, "pick", { slug: "a", now: 1 }),
      "send_failed",
      {},
    ).state,
    "idle",
  );
  // A second tap while it waits changes nothing.
  assert.equal(nextSwitch(s, "pick", { slug: "acme/api", now: 2000 }), s);
});
