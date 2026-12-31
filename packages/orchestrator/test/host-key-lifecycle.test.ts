import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  hostKeyEffects,
  hostKeyLifecycle,
  hostKeyStateOf,
  withRekeyIntent,
} from "../src/host/host-key-lifecycle.ts";
import { parseHostKeyLine } from "../src/host/hostkey.ts";

const blob = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 1),
]).toString("base64");
const LINE = `dev-host ssh-ed25519 ${blob}`;

describe("the host key lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const record = { to: "pinned", effects: ["record-key"] } as const;
    const pairs = expectTable(hostKeyLifecycle, {
      unrecorded: {
        connect: record,
        replace_planned: { to: "unrecorded" },
        rekey: record,
      },
      pinned: {
        connect: { to: "pinned", effects: ["pin"] },
        replace_planned: { to: "rekey-pending", effects: ["write-intent"] },
        rekey: record,
      },
      "rekey-pending": {
        connect: record,
        replace_planned: { to: "rekey-pending" },
        rekey: record,
      },
    });
    assert.equal(pairs, 9);
  });

  it("reads the state from the stored value, and the intent is a comment a reader of the line ignores", () => {
    assert.equal(hostKeyStateOf(undefined), "unrecorded");
    assert.equal(hostKeyStateOf(LINE), "pinned");
    assert.equal(hostKeyStateOf(`${LINE} root@box`), "pinned");
    assert.equal(
      hostKeyStateOf(withRekeyIntent(`${LINE} root@box`)),
      "rekey-pending",
    );
    assert.equal(withRekeyIntent(LINE), `${LINE} rekey-pending`);
    assert.deepEqual(
      parseHostKeyLine(withRekeyIntent(LINE)),
      parseHostKeyLine(LINE),
    );
    assert.equal(hostKeyStateOf("not a key line rekey-pending"), "pinned");
    assert.deepEqual(hostKeyEffects("pinned", "connect"), ["pin"]);
    assert.deepEqual(hostKeyEffects("rekey-pending", "connect"), [
      "record-key",
    ]);
  });
});
