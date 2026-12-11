import {
  CLASSICAL_PROTOCOL,
  HYBRID_PROTOCOL,
  assessKeyExchange,
  podDeviceMatcher,
} from "../src/container/key-exchange.js";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../src/tailscale-pin.js";

/**
 * Whether a connection's key exchange is the hybrid post-quantum one is read from
 * `tailscale status --json`: `Version` of the client and `Protocol` of each peer's session
 * (`wg-v1-ts-pqh-v1` hybrid, `wg-v1` standard; the field exists from 1.106.4). The outputs
 * below are faked: no Tailscale client runs here.
 */
function status(
  version: string | undefined,
  peers: Record<string, { name: string; protocol?: string }> = {},
  backend = "Running",
): string {
  return JSON.stringify({
    ...(version === undefined ? {} : { Version: version }),
    BackendState: backend,
    Peer: Object.fromEntries(
      Object.entries(peers).map(([key, p]) => [
        key,
        {
          HostName: p.name,
          DNSName: `${p.name}.tail1234.ts.net.`,
          Online: true,
          ...(p.protocol === undefined ? {} : { Protocol: p.protocol }),
        },
      ]),
    ),
  });
}

describe("the minimum Tailscale version", () => {
  it("is 1.106, the first release with the hybrid key exchange (tests/tailscale-pin.test.ts holds it equal to the pin file)", () => {
    expect(TAILSCALE_MIN_VERSION).toBe("1.106");
  });

  it.each([
    ["1.106.4", true],
    ["1.106.0", true],
    ["1.106", true],
    ["1.107.0-t1a2b3c4d5-gabcdef", true],
    ["1.200.1", true],
    ["2.0.0", true],
    ["1.105.9", false],
    ["1.99.0", false],
    ["1.6.0", false],
    ["", false],
    ["not a version", false],
  ])("%s at least 1.106: %s", (have, want) => {
    expect(tailscaleVersionAtLeast(have)).toBe(want);
  });
});

describe("assessKeyExchange", () => {
  it("hybrid: every connection of the device uses the hybrid handshake", () => {
    const r = assessKeyExchange(
      status("1.106.4-tabc-gdef", {
        "nodekey:a": { name: "dev-alice", protocol: HYBRID_PROTOCOL },
      }),
      { peer: "dev-alice" },
    );
    expect(r.state).toBe("hybrid");
    expect(r.peers).toEqual([{ name: "dev-alice", state: "hybrid" }]);
    expect(r.message).toContain("hybrid post-quantum key exchange");
    expect(r.message).toContain("ML-KEM-768 with X25519");
  });

  it("classical: a connection on the standard handshake says which device to update", () => {
    const current = assessKeyExchange(
      status("1.106.4", {
        "nodekey:a": { name: "dev-alice", protocol: CLASSICAL_PROTOCOL },
      }),
      { peer: "dev-alice" },
    );
    expect(current.state).toBe("classical");
    expect(current.message).toContain("update Tailscale on dev-alice to 1.106");

    // This client is older too: it is named first.
    const both = assessKeyExchange(
      status("1.104.0", {
        "nodekey:a": { name: "dev-alice", protocol: CLASSICAL_PROTOCOL },
      }),
      { peer: "dev-alice" },
    );
    expect(both.state).toBe("classical");
    expect(both.message).toContain("Tailscale 1.104.0 on this device");
    expect(both.message).toContain("update Tailscale on this device");
  });

  it("one classical connection among hybrid ones makes the device classical, and names only that peer", () => {
    const r = assessKeyExchange(
      status("1.106.4", {
        "nodekey:a": { name: "laptop", protocol: HYBRID_PROTOCOL },
        "nodekey:b": { name: "old-phone", protocol: CLASSICAL_PROTOCOL },
        "nodekey:c": { name: "idle" },
      }),
      { where: "the pod" },
    );
    expect(r.state).toBe("classical");
    expect(r.peers.map((p) => `${p.name}:${p.state}`)).toEqual([
      "laptop:hybrid",
      "old-phone:classical",
    ]);
    expect(r.message).toContain("old-phone");
    expect(r.message).not.toContain("laptop");
  });

  it("an older client that lacks the field: below 1.106 it is classical, from 1.106 to 1.106.3 it is hybrid but not shown", () => {
    const old = assessKeyExchange(
      status("1.98.2", { "nodekey:a": { name: "dev-alice" } }),
      { peer: "dev-alice" },
    );
    expect(old.state).toBe("older-client");
    expect(old.message).toContain("uses the classical key exchange");
    expect(old.message).toContain("update Tailscale on this device to 1.106.4");

    const hidden = assessKeyExchange(
      status("1.106.2", { "nodekey:a": { name: "dev-alice" } }),
      { peer: "dev-alice" },
    );
    expect(hidden.state).toBe("older-client");
    expect(hidden.message).toContain("does not show it");
    expect(hidden.message).toContain("to 1.106.4 or later to see it");
  });

  it("no connection: a stopped client, an empty answer, a missing device and a device without a session", () => {
    const stopped = assessKeyExchange(status("1.106.4", {}, "Stopped"), {
      peer: "dev-alice",
    });
    expect(stopped.state).toBe("no-connection");
    expect(stopped.message).toContain("not connected to the tailnet");

    for (const out of ["", "{}", "not json", "[]"])
      expect(assessKeyExchange(out, { peer: "dev-alice" }).state).toBe(
        "no-connection",
      );

    const missing = assessKeyExchange(
      status("1.106.4", { "nodekey:a": { name: "other" } }),
      { peer: "dev-alice" },
    );
    expect(missing.state).toBe("no-connection");
    expect(missing.message).toContain("sees no dev-alice device");

    const idle = assessKeyExchange(
      status("1.106.4", { "nodekey:a": { name: "dev-alice" } }),
      { peer: "dev-alice" },
    );
    expect(idle.state).toBe("no-connection");
    expect(idle.message).toContain("tailscale ping dev-alice");

    expect(assessKeyExchange(status("1.106.4", {})).message).toContain(
      "no device is connected",
    );
  });

  it("an output of the wrong shape or a very large one is read without throwing: fields of another type read as absent", () => {
    const shapes = [
      '{"BackendState":"Running","Version":"1.106.4","Peer":{"a":null}}',
      '{"BackendState":"Running","Version":"1.106.4","Peer":[{"Protocol":"wg-v1"}]}',
      '{"BackendState":"Running","Version":"1.106.4","Peer":"abc"}',
      '{"BackendState":"Running","Version":1.5,"Peer":{}}',
      '{"BackendState":"Running","Version":"1.106.4","Peer":{"a":{"DNSName":5,"HostName":7,"Protocol":9}}}',
      '{"BackendState":"Running","Peer":null}',
      "null",
      '"text"',
      "12",
    ];
    for (const out of shapes) {
      expect(() => assessKeyExchange(out)).not.toThrow();
      expect(() =>
        assessKeyExchange(out, { peer: "dev-alice", match: (n) => n === "x" }),
      ).not.toThrow();
    }
    // A client that prints a number as its version is an unreadable one, not a current one.
    expect(
      assessKeyExchange('{"BackendState":"Running","Version":1.5,"Peer":{}}')
        .state,
    ).toBe("older-client");

    const peers = Object.fromEntries(
      Array.from({ length: 50_000 }, (_, i) => [
        `nodekey:${i}`,
        { name: `dev-u${i}`, protocol: HYBRID_PROTOCOL },
      ]),
    );
    const started = Date.now();
    const big = assessKeyExchange(status("1.106.4", peers));
    expect(big.state).toBe("hybrid");
    expect(big.peers).toHaveLength(50_000);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("a pod's device template stands for every developer's pod, and only for those", () => {
    const m = podDeviceMatcher("dev-{user}");
    expect(m("dev-alice")).toBe(true);
    expect(m("dev-al-ice2")).toBe(true);
    expect(m("dev-")).toBe(false);
    expect(m("laptop-dev-alice")).toBe(false);
    expect(m("dev-alice.tail1234.ts.net")).toBe(false);
    expect(podDeviceMatcher("pods.{user}")("podsXalice")).toBe(false);

    const r = assessKeyExchange(
      status("1.106.4", {
        "nodekey:a": { name: "dev-alice", protocol: HYBRID_PROTOCOL },
        "nodekey:b": { name: "laptop", protocol: CLASSICAL_PROTOCOL },
      }),
      { peer: "dev-{user}", match: m },
    );
    expect(r.state).toBe("hybrid");
    expect(r.peers.map((p) => p.name)).toEqual(["dev-alice"]);
  });
});
