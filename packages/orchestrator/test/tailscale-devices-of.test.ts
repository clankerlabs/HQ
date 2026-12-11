import { devicesOf } from "../src/providers/access/tailscale.js";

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
    expect(d.map((x) => x.online)).toEqual([true, false]);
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
    expect(d[0]!.online).toBe(false);
    expect(d[1]!.online).toBeUndefined();
  });
});
