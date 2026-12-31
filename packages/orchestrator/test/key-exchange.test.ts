import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLASSICAL_PROTOCOL,
  HYBRID_PROTOCOL,
  assessKeyExchange,
  podDeviceMatcher,
} from "../src/container/key-exchange.ts";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../src/host/tailscale-pin.ts";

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
    assert.equal(TAILSCALE_MIN_VERSION, "1.106");
  });

  for (const [have, want] of [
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
  ] as [string, boolean][])
    it(`${have} at least 1.106: ${want}`, () => {
      assert.equal(tailscaleVersionAtLeast(have), want);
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
    assert.equal(r.state, "hybrid");
    assert.deepEqual(r.peers, [{ name: "dev-alice", state: "hybrid" }]);
    assert.ok(
      r.message.includes("hybrid post-quantum key exchange"),
      r.message,
    );
    assert.ok(r.message.includes("ML-KEM-768 with X25519"), r.message);
  });

  it("classical: a connection on the standard handshake says which device to update", () => {
    const current = assessKeyExchange(
      status("1.106.4", {
        "nodekey:a": { name: "dev-alice", protocol: CLASSICAL_PROTOCOL },
      }),
      { peer: "dev-alice" },
    );
    assert.equal(current.state, "classical");
    assert.ok(
      current.message.includes("update Tailscale on dev-alice to 1.106"),
      current.message,
    );

    // This client is older too: it is named first.
    const both = assessKeyExchange(
      status("1.104.0", {
        "nodekey:a": { name: "dev-alice", protocol: CLASSICAL_PROTOCOL },
      }),
      { peer: "dev-alice" },
    );
    assert.equal(both.state, "classical");
    assert.ok(
      both.message.includes("Tailscale 1.104.0 on this device"),
      both.message,
    );
    assert.ok(
      both.message.includes("update Tailscale on this device"),
      both.message,
    );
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
    assert.equal(r.state, "classical");
    assert.deepEqual(
      r.peers.map((p) => `${p.name}:${p.state}`),
      ["laptop:hybrid", "old-phone:classical"],
    );
    assert.ok(r.message.includes("old-phone"), r.message);
    assert.ok(!r.message.includes("laptop"), r.message);
  });

  it("an older client that lacks the field: below 1.106 it is classical, from 1.106 to 1.106.3 it is hybrid but not shown", () => {
    const old = assessKeyExchange(
      status("1.98.2", { "nodekey:a": { name: "dev-alice" } }),
      { peer: "dev-alice" },
    );
    assert.equal(old.state, "older-client");
    assert.ok(
      old.message.includes("uses the classical key exchange"),
      old.message,
    );
    assert.ok(
      old.message.includes("update Tailscale on this device to 1.106.4"),
      old.message,
    );

    const hidden = assessKeyExchange(
      status("1.106.2", { "nodekey:a": { name: "dev-alice" } }),
      { peer: "dev-alice" },
    );
    assert.equal(hidden.state, "older-client");
    assert.ok(hidden.message.includes("does not show it"), hidden.message);
    assert.ok(
      hidden.message.includes("to 1.106.4 or later to see it"),
      hidden.message,
    );
  });

  it("no connection: a stopped client, an empty answer, a missing device and a device without a session", () => {
    const stopped = assessKeyExchange(status("1.106.4", {}, "Stopped"), {
      peer: "dev-alice",
    });
    assert.equal(stopped.state, "no-connection");
    assert.ok(
      stopped.message.includes("not connected to the tailnet"),
      stopped.message,
    );

    for (const out of ["", "{}", "not json", "[]"])
      assert.equal(
        assessKeyExchange(out, { peer: "dev-alice" }).state,
        "no-connection",
      );

    const missing = assessKeyExchange(
      status("1.106.4", { "nodekey:a": { name: "other" } }),
      { peer: "dev-alice" },
    );
    assert.equal(missing.state, "no-connection");
    assert.ok(
      missing.message.includes("sees no dev-alice device"),
      missing.message,
    );

    const idle = assessKeyExchange(
      status("1.106.4", { "nodekey:a": { name: "dev-alice" } }),
      { peer: "dev-alice" },
    );
    assert.equal(idle.state, "no-connection");
    assert.ok(idle.message.includes("tailscale ping dev-alice"), idle.message);

    assert.ok(
      assessKeyExchange(status("1.106.4", {})).message.includes(
        "no device is connected",
      ),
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
      assert.doesNotThrow(() => assessKeyExchange(out));
      assert.doesNotThrow(() =>
        assessKeyExchange(out, { peer: "dev-alice", match: (n) => n === "x" }),
      );
    }
    // A client that prints a number as its version is an unreadable one, not a current one.
    assert.equal(
      assessKeyExchange('{"BackendState":"Running","Version":1.5,"Peer":{}}')
        .state,
      "older-client",
    );

    const peers = Object.fromEntries(
      Array.from({ length: 50_000 }, (_, i) => [
        `nodekey:${i}`,
        { name: `dev-u${i}`, protocol: HYBRID_PROTOCOL },
      ]),
    );
    const started = Date.now();
    const big = assessKeyExchange(status("1.106.4", peers));
    assert.equal(big.state, "hybrid");
    assert.equal(big.peers.length, 50_000);
    assert.ok(Date.now() - started < 5_000);
  });

  it("a pod's device template stands for every developer's pod, and only for those", () => {
    const m = podDeviceMatcher("dev-{user}");
    assert.equal(m("dev-alice"), true);
    assert.equal(m("dev-al-ice2"), true);
    assert.equal(m("dev-"), false);
    assert.equal(m("laptop-dev-alice"), false);
    assert.equal(m("dev-alice.tail1234.ts.net"), false);
    assert.equal(podDeviceMatcher("pods.{user}")("podsXalice"), false);

    const r = assessKeyExchange(
      status("1.106.4", {
        "nodekey:a": { name: "dev-alice", protocol: HYBRID_PROTOCOL },
        "nodekey:b": { name: "laptop", protocol: CLASSICAL_PROTOCOL },
      }),
      { peer: "dev-{user}", match: m },
    );
    assert.equal(r.state, "hybrid");
    assert.deepEqual(
      r.peers.map((p) => p.name),
      ["dev-alice"],
    );
  });
});
