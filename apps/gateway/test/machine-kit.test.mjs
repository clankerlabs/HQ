// lib/machine-kit.mjs (and the client's copy) is the state-machine kit as the pod's plain JavaScript: generated from
// packages/common/src/core/machine.ts (scripts/machine-kit.mjs), never edited, and it must be the
// same machine the shared kit defines.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OUTPUTS, generate } from "../scripts/machine-kit.mjs";
import { defineMachine, enumerate, step } from "../lib/machine-kit.mjs";
import { expectTable } from "./kit.mjs";

test("the server's and the client's machine-kit.mjs are the kit's source, generated: byte for byte", async () => {
  const fresh = await generate();
  for (const file of OUTPUTS) assert.equal(readFileSync(file, "utf8"), fresh, `${file}: run \`node scripts/machine-kit.mjs\` and commit the result`);
});

test("the generated kit defines, steps and enumerates, and the shared table helper decides its tables", () => {
  const lamp = defineMachine({
    name: "lamp",
    initial: "off",
    events: ["flip", "break"],
    states: {
      off: { on: { flip: { to: "on", effects: ["glow"] }, break: { to: "dead" } } },
      on: { on: { flip: { to: "off" }, break: { to: "dead" } } },
      dead: { terminal: true },
    },
  });
  assert.deepEqual(step(lamp, "off", "flip"), { ok: true, state: "on", effects: ["glow"] });
  assert.equal(step(lamp, "dead", "flip").ok, false);
  assert.equal(enumerate(lamp).length, 6);
  assert.equal(
    expectTable(lamp, {
      off: { flip: { to: "on", effects: ["glow"] }, break: { to: "dead" } },
      on: { flip: { to: "off" }, break: { to: "dead" } },
      dead: { flip: { refused: true }, break: { refused: true } },
    }),
    6,
  );
  assert.throws(() => expectTable(lamp, { off: { flip: { to: "on", effects: ["glow"] } } }));
});
