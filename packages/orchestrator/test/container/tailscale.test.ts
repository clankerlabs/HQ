import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mintContainerAuthKey,
  removeContainerDevices,
  selectContainerDevices,
  tailscaleClient,
} from "../../src/container/tailscale.ts";
import { isHostDeviceName } from "../../src/providers/access/tailscale.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";
import { CONTAINER_SECRETS, loadInput } from "./helpers.ts";

/**
 * The device matcher is EXACT: `name.split('.')[0] === hostname
 * || /^hostname-\d+$/`. A substring or prefix match would delete
 * `dev-alice` when removing `dev-al`. The behavioural case: devices `dev-al`,
 * `dev-alice`, `alice-repoA`, `alice-repoB`.
 */
const TAILNET = [
  { id: "1", name: "dev-al.tail.ts.net" },
  { id: "2", name: "dev-alice.tail.ts.net" },
  { id: "3", name: "alice-repoA.tail.ts.net" },
  { id: "4", name: "alice-repoB.tail.ts.net" },
  { id: "5", name: "dev-al-1.tail.ts.net" },
  { id: "6", name: "dev-al-x.tail.ts.net" },
  { id: "7", name: "dev-alice-12.tail.ts.net" },
];

describe("the device-name predicate (`isHostDeviceName`)", () => {
  for (const [hostname, device, expected] of [
    ["dev-al", "dev-al.tail.ts.net", true],
    ["dev-al", "dev-al-1.tail.ts.net", true],
    ["dev-al", "dev-alice.tail.ts.net", false],
    ["dev-al", "dev-al-x.tail.ts.net", false],
    ["dev-alice", "dev-al.tail.ts.net", false],
    ["dev-alice", "dev-alice.tail.ts.net", true],
    ["dev-alice", "dev-alice-12.tail.ts.net", true],
    ["alice-repoA", "alice-repoA.tail.ts.net", true],
    ["alice-repoA", "alice-repoB.tail.ts.net", false],
    ["alice-repoA", "alice-repoAB.tail.ts.net", false],
    ["alice-repo", "alice-repoA.tail.ts.net", false],
    ["dev-alice", "dev-alice", true],
  ] as [string, string, boolean][])
    it(`hostname ${hostname} vs device ${device} → ${expected}`, () => {
      assert.equal(isHostDeviceName(hostname, device), expected);
    });
});

describe("selectContainerDevices over the plan's tailnet", () => {
  it("removing dev-al selects dev-al and dev-al-1 ONLY — never dev-alice", () => {
    assert.deepEqual(
      selectContainerDevices("dev-al", TAILNET).map((d) => d.id),
      ["1", "5"],
    );
  });
  it("removing dev-alice selects dev-alice and dev-alice-12, not dev-al", () => {
    assert.deepEqual(
      selectContainerDevices("dev-alice", TAILNET).map((d) => d.id),
      ["2", "7"],
    );
  });
  it("alice-repoA and alice-repoB are distinct containers", () => {
    assert.deepEqual(
      selectContainerDevices("alice-repoA", TAILNET).map((d) => d.id),
      ["3"],
    );
    assert.deepEqual(
      selectContainerDevices("alice-repoB", TAILNET).map((d) => d.id),
      ["4"],
    );
  });
  it("ONE device per pod: the pod's name selects itself and its -N duplicates only — never a per-repo name", () => {
    const withResidue = [
      ...TAILNET,
      { id: "8", name: "dev-alice-web.tail.ts.net" },
      { id: "9", name: "dev-alice-storefront.tail.ts.net" },
    ];
    assert.deepEqual(
      selectContainerDevices("dev-alice", withResidue).map((d) => d.name),
      ["dev-alice.tail.ts.net", "dev-alice-12.tail.ts.net"],
    );
    assert.equal(isHostDeviceName("dev-alice", "dev-alice-web"), false);
  });
});

describe("removeContainerDevices", () => {
  it("DELETEs exactly the selected devices with the exchanged bearer, reports failures, honours keep()", async () => {
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.url.endsWith("/oauth/token")
          ? { body: { access_token: "bearer-1" } }
          : undefined,
      (c) =>
        c.url.endsWith("/tailnet/-/devices")
          ? { body: { devices: TAILNET } }
          : undefined,
      (c) =>
        c.url.endsWith("/device/7") && c.method === "DELETE"
          ? { status: 500, body: {} }
          : undefined,
      (c) =>
        c.url.includes("/device/") && c.method === "DELETE"
          ? { body: {} }
          : undefined,
    ]);
    const r = await removeContainerDevices("dev-alice", {
      fetch,
      clientId: "id",
      clientSecret: "s",
    });
    assert.deepEqual(
      r.removed.map((d) => d.id),
      ["2"],
    );
    assert.deepEqual(
      r.failed.map((d) => d.id),
      ["7"],
    );
    const deletes = calls.filter((c) => c.method === "DELETE");
    assert.deepEqual(
      deletes.map((c) => c.url),
      [
        "https://api.tailscale.com/api/v2/device/2",
        "https://api.tailscale.com/api/v2/device/7",
      ],
    );
    assert.equal(deletes[0]!.headers.Authorization, "Bearer bearer-1");
    // The OAuth client is exchanged, never sent as a bearer.
    assert.equal(
      deletes.some((c) => c.headers.Authorization?.includes("id")),
      false,
    );

    const kept = fakeFetch([
      (c) =>
        c.url.endsWith("/oauth/token")
          ? { body: { access_token: "b" } }
          : undefined,
      (c) =>
        c.url.endsWith("/tailnet/-/devices")
          ? { body: { devices: TAILNET } }
          : undefined,
      (c) => (c.method === "DELETE" ? { body: {} } : undefined),
    ]);
    const k = await removeContainerDevices(
      "dev-alice",
      { fetch: kept.fetch, clientId: "id", clientSecret: "s" },
      {
        keep: (d) => d.id === "2",
      },
    );
    assert.deepEqual(
      k.removed.map((d) => d.id),
      ["7"],
    );
  });
});

describe("removeContainerDevices with a recorded device id", () => {
  const delivered = async (
    devices: object[],
    opts: Parameters<typeof removeContainerDevices>[2],
  ) => {
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.url.endsWith("/oauth/token")
          ? { body: { access_token: "b" } }
          : undefined,
      (c) =>
        c.url.endsWith("/tailnet/-/devices")
          ? { body: { devices } }
          : undefined,
      (c) => (c.method === "DELETE" ? { body: {} } : undefined),
    ]);
    const r = await removeContainerDevices(
      "dev-alice",
      { fetch, clientId: "id", clientSecret: "s" },
      opts,
    );
    return {
      removed: r.removed.map((d) => d.id),
      deletes: calls.filter((c) => c.method === "DELETE").length,
    };
  };

  it("never deletes a live device of the same name that is not the recorded one (another host's pod of that login)", async () => {
    // This host's pod registered as dev-alice-1 (the name was taken by the other host's live pod).
    const r = await delivered(
      [
        { id: "other", name: "dev-alice.tail.ts.net", online: true },
        { id: "ours", name: "dev-alice-1.tail.ts.net", online: true },
      ],
      { deviceId: "ours" },
    );
    assert.deepEqual(r.removed, ["ours"]);
  });

  it("still clears the offline leftovers of its own name beside the recorded device", async () => {
    const r = await delivered(
      [
        { id: "ours", name: "dev-alice.tail.ts.net", online: true },
        { id: "stale", name: "dev-alice-2.tail.ts.net", online: false },
      ],
      { deviceId: "ours" },
    );
    assert.deepEqual(r.removed.sort(), ["ours", "stale"]);
  });

  it("without a recorded id (an older record) the name decides, as before", async () => {
    const r = await delivered(
      [{ id: "x", name: "dev-alice.tail.ts.net", online: true }],
      {},
    );
    assert.deepEqual(r.removed, ["x"]);
  });
});

describe("mintContainerAuthKey", () => {
  it("mints a single-use, non-ephemeral, pre-authorised key carrying the host's tag, 1h TTL, described per container", async () => {
    const input = await loadInput("engineer", "alice");
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.url.endsWith("/oauth/token")
          ? { body: { access_token: "b" } }
          : undefined,
      (c) =>
        c.url.endsWith("/tailnet/-/keys")
          ? { body: { key: "tskey-auth-1" } }
          : undefined,
    ]);
    const client = tailscaleClient(input.spec, CONTAINER_SECRETS, fetch)!;
    assert.equal(client.clientId, "ts-client-id-LEAK-CANARY");
    const key = await mintContainerAuthKey(
      input.spec,
      client,
      "orchestrator container dev-alice provision",
    );
    assert.equal(key, "tskey-auth-1");
    assert.deepEqual(
      JSON.parse(calls.find((c) => c.url.endsWith("/keys"))!.body!),
      {
        capabilities: {
          devices: {
            create: {
              reusable: false,
              ephemeral: false,
              preauthorized: true,
              tags: ["tag:dev"],
            },
          },
        },
        expirySeconds: 3600,
        description: "orchestrator container dev-alice provision",
      },
    );
  });

  it("a pod's key carries `podTag` when the host spec names one, and the host's own tag otherwise", async () => {
    const input = await loadInput("engineer", "alice");
    const spec = structuredClone(input.spec);
    spec.access.tailscale!.podTag = "tag:dev-pod";
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.url.endsWith("/oauth/token")
          ? { body: { access_token: "b" } }
          : undefined,
      (c) =>
        c.url.endsWith("/tailnet/-/keys")
          ? { body: { key: "tskey-auth-2" } }
          : undefined,
    ]);
    const client = tailscaleClient(spec, CONTAINER_SECRETS, fetch)!;
    await mintContainerAuthKey(
      spec,
      client,
      "orchestrator container dev-alice",
    );
    const body = JSON.parse(calls.find((c) => c.url.endsWith("/keys"))!.body!);
    assert.deepEqual(body.capabilities.devices.create.tags, ["tag:dev-pod"]);
  });

  it("is undefined on a host without Tailscale, and refuses an unresolved OAuth client", async () => {
    const direct = await loadInput("minimal", "bob");
    assert.equal(
      tailscaleClient(direct.spec, CONTAINER_SECRETS, fakeFetch([]).fetch),
      undefined,
    );
    const ts = await loadInput("engineer", "alice");
    assert.throws(() => tailscaleClient(ts.spec, {}, fakeFetch([]).fetch), {
      message: /Tailscale OAuth client/,
    });
  });
});
