// test/first-steps.test.ts -- what there is to do the first time on Home.

import test from "node:test";
import assert from "node:assert/strict";

import { allDone, firstSteps } from "../src/home/first-steps.ts";

const said = (at: Parameters<typeof firstSteps>[0]) =>
  firstSteps(at).map((s) => `${s.id}${s.done ? " done" : ""}`);

test("three things, each done when it is true; one that cannot be done here is not in the list", () => {
  assert.deepEqual(
    said({ asked: false, connected: false, notify: "install" }),
    ["ask", "connect", "phone"],
  );
  assert.deepEqual(said({ asked: true, connected: true, notify: "on" }), [
    "ask done",
    "connect done",
    "phone done",
  ]);
  assert.deepEqual(said({ asked: true, connected: null, notify: "ask" }), [
    "ask done",
    "phone",
  ]);
  for (const notify of ["off", "blocked", "unsupported"] as const)
    assert.deepEqual(
      said({ asked: false, connected: false, notify }),
      ["ask", "connect"],
      notify,
    );
  assert.equal(
    allDone(firstSteps({ asked: true, connected: true, notify: "blocked" })),
    true,
  );
  assert.equal(
    allDone(firstSteps({ asked: true, connected: false, notify: "on" })),
    false,
  );
});
