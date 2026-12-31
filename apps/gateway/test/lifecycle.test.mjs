// packages/coordinator/src/lifecycle.mjs is the lifecycle kit as the pod's plain JavaScript: generated from
// packages/common/src/core/lifecycle.ts (scripts/lifecycle.ts), never edited, and it must be the
// same lifecycle the shared kit defines.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  defineLifecycle,
  enumerate,
  transition,
} from "../../../packages/coordinator/src/lifecycle.mjs";
import { OUTPUT, generate } from "../scripts/lifecycle.ts";
import { expectTable } from "./kit.mjs";

test("the client's lifecycle.mjs is the kit's source, generated: byte for byte", async () => {
  assert.equal(
    readFileSync(OUTPUT, "utf8"),
    await generate(),
    "run `node scripts/lifecycle.ts` and commit the result",
  );
});

test("the generated kit defines, steps and enumerates, and the shared table helper decides its tables", () => {
  const lamp = defineLifecycle({
    name: "lamp",
    initial: "off",
    events: ["flip", "break"],
    states: {
      off: {
        on: { flip: { to: "on", effects: ["glow"] }, break: { to: "dead" } },
      },
      on: { on: { flip: { to: "off" }, break: { to: "dead" } } },
      dead: { terminal: true },
    },
  });
  assert.deepEqual(transition(lamp, "off", "flip"), {
    ok: true,
    state: "on",
    effects: ["glow"],
  });
  assert.equal(transition(lamp, "dead", "flip").ok, false);
  assert.equal(enumerate(lamp).length, 6);
  assert.equal(
    expectTable(lamp, {
      off: { flip: { to: "on", effects: ["glow"] }, break: { to: "dead" } },
      on: { flip: { to: "off" }, break: { to: "dead" } },
      dead: { flip: { refused: true }, break: { refused: true } },
    }),
    6,
  );
  assert.throws(() =>
    expectTable(lamp, { off: { flip: { to: "on", effects: ["glow"] } } }),
  );
});
