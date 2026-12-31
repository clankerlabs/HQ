import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import {
  hostKeyEffects,
  hostKeyLifecycle,
  hostKeyStateOf,
  withRekeyIntent,
} from "../src/host/host-key-lifecycle.js";
import { parseHostKeyLine } from "../src/host/hostkey.js";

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
    expect(pairs).toBe(9);
  });

  it("reads the state from the stored value, and the intent is a comment a reader of the line ignores", () => {
    expect(hostKeyStateOf(undefined)).toBe("unrecorded");
    expect(hostKeyStateOf(LINE)).toBe("pinned");
    expect(hostKeyStateOf(`${LINE} root@box`)).toBe("pinned");
    expect(hostKeyStateOf(withRekeyIntent(`${LINE} root@box`))).toBe(
      "rekey-pending",
    );
    expect(withRekeyIntent(LINE)).toBe(`${LINE} rekey-pending`);
    expect(parseHostKeyLine(withRekeyIntent(LINE))).toEqual(
      parseHostKeyLine(LINE),
    );
    expect(hostKeyStateOf("not a key line rekey-pending")).toBe("pinned");
    expect(hostKeyEffects("pinned", "connect")).toEqual(["pin"]);
    expect(hostKeyEffects("rekey-pending", "connect")).toEqual(["record-key"]);
  });
});
