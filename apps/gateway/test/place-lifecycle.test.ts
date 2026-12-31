// The table of a turn's place (packages/coordinator/src/agent/place-lifecycle.ts): every (state, event) pair decided,
// and what the places do with it.
import test from "node:test";
import assert from "node:assert/strict";
import { placeLifecycle } from "@clankerlabs/coordinator/agent/place-lifecycle";
import { Places } from "@clankerlabs/coordinator/agent/places";
import { expectTable } from "./kit.ts";

const no = { refused: true } as const;

test("place: every pair is decided; a turn that waits holds no place, and one that is over leaves the line", () => {
  const n = expectTable(placeLifecycle, {
    working: {
      wait: { to: "waiting", effects: ["free-place"] },
      resume: no,
      granted: no,
      end: { to: "over", effects: ["free-place"] },
    },
    waiting: {
      wait: no,
      resume: { to: "returning", effects: ["join-line"] },
      granted: no,
      end: { to: "over" },
    },
    returning: {
      wait: { to: "waiting", effects: ["leave-line"] },
      resume: no,
      granted: { to: "working" },
      end: { to: "over", effects: ["leave-line"] },
    },
    over: { wait: no, resume: no, granted: no, end: no },
  });
  assert.equal(n, 4 * 4);
});

test("places: a turn that comes back goes before a new one, and one that ends in line is not waited for", async () => {
  let freed = 0;
  const places = new Places(1, () => (freed += 1));
  const first = places.take();
  assert.equal(places.take(), null, "every place is taken");
  first!.wait();
  assert.equal(freed, 1, "others may work while it waits");
  const second = places.take();
  let isBack = false;
  const back = first!.resume().then(() => (isBack = true));
  await Promise.resolve();
  assert.equal(isBack, false, "it stands in line");
  second!.end();
  await back;
  assert.equal(first!.state, "working");
  assert.equal(freed, 1, "the place went to the one in line");

  first!.wait();
  const third = places.take();
  const resumed = first!.resume();
  first!.end();
  await resumed;
  third!.end();
  assert.equal(places.taken, 0);
});
