import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { devicesOf } from "../src/providers/access/tailscale.ts";

describe("devicesOf", () => {
  it("reads `connectedToControl` as `online` where the API sends only that", () => {
    const d = devicesOf(
      JSON.stringify({
        devices: [
          { id: "1", name: "a.ts.net", connectedToControl: true },
          { id: "2", name: "b.ts.net", connectedToControl: false },
        ],
      }),
    );
    assert.deepEqual(
      d.map((x) => x.online),
      [true, false],
    );
  });

  it("keeps an `online` the API does send, and leaves a device with neither unset", () => {
    const d = devicesOf(
      JSON.stringify({
        devices: [
          { id: "1", name: "a", online: false, connectedToControl: true },
          { id: "2", name: "b" },
        ],
      }),
    );
    assert.equal(d[0]!.online, false);
    assert.equal(d[1]!.online, undefined);
  });
});
