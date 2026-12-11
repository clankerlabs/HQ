import {
  provisionPod,
  purgePod,
  syncPod,
  teardownPod,
  type PodRecord,
} from "../../src/container/lifecycle.js";
import { selectContainerDevices } from "../../src/container/tailscale.js";
import {
  containerFake,
  podInputFor,
  podRecordFixture,
  type TailnetDeviceFixture,
} from "./helpers.js";

/**
 * A pod owns its tailnet device by ID, and a `-N` registration is
 * a duplicate of it only when no other pod holds it. Logins `al` and `al-2` side by side: the pods
 * are `dev-al` and `dev-al-2`, and `dev-al-2` also looks like Tailscale's `-2` duplicate of
 * `dev-al`. Removing or "cleaning up" after `al` must never touch `al-2`'s device.
 */

const AL: TailnetDeviceFixture = {
  id: "d1",
  name: "dev-al.tail.ts.net",
  online: true,
};
const AL2: TailnetDeviceFixture = {
  id: "d2",
  name: "dev-al-2.tail.ts.net",
  online: true,
};
const ONLINE = {
  hostname: "dev-al",
  online: true,
  ip: "100.64.0.5",
  sshd: true,
};
/** What al-2's record claims on the host. */
const AL2_CLAIM = "dev-al-2:dev-al-2:d2";

const deleted = (f: { calls: { method: string; url: string }[] }) =>
  f.calls
    .filter((c) => c.method === "DELETE" && c.url.includes("/device/"))
    .map((c) => c.url.split("/").pop());

const recordFor = (user: string, deviceId?: string) =>
  podRecordFixture({ user }, (r: PodRecord) => {
    if (deviceId) r.pod.tailscaleDeviceId = deviceId;
  });

describe("logins `al` and `al-2` side by side", () => {
  it("provision for al keeps al-2's device: it is a `-N` lookalike another pod's record holds", async () => {
    const f = await containerFake({
      user: "al",
      tailscale: ONLINE,
      devices: [AL, AL2],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d1"),
    });
    await provisionPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual([]);
  });

  it("the machine's own hostname also protects it, with no claim at all", async () => {
    const f = await containerFake({
      user: "al",
      tailscale: ONLINE,
      devices: [AL, { ...AL2, hostname: "dev-al-2" }],
      hostClaims: [],
      hostRecord: await recordFor("al"),
    });
    await provisionPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual([]);
  });

  it("a real stale duplicate of al's own name is still removed (positive control), and al-2's stays", async () => {
    const f = await containerFake({
      user: "al",
      tailscale: ONLINE,
      devices: [
        AL,
        AL2,
        {
          id: "d3",
          name: "dev-al-1.tail.ts.net",
          hostname: "dev-al",
          online: false,
        },
      ],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d1"),
    });
    await provisionPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual(["d3"]);
  });

  it("sync for al keeps al-2's device", async () => {
    const f = await containerFake({
      user: "al",
      tailscale: ONLINE,
      devices: [AL, AL2],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d1"),
    });
    await syncPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual([]);
  });

  it("teardown for al removes the device its record names, and only that", async () => {
    const f = await containerFake({
      user: "al",
      devices: [AL, AL2],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d1"),
    });
    await teardownPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual(["d1"]);
  });

  it("teardown whose device could not be removed keeps the record: the next run finishes it", async () => {
    const f = await containerFake({
      user: "al",
      devices: [AL, AL2],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d1"),
      deleteDeviceStatuses: { d1: 500 },
    });
    await expect(teardownPod(podInputFor(f), f.deps)).rejects.toThrow(/device/);
    // The record goes only when the device is gone.
    expect(f.sshScripts.some((s) => s.script.includes("pod-removed=1"))).toBe(
      false,
    );
  });

  it("purge for al: the same", async () => {
    const f = await containerFake({
      user: "al",
      devices: [AL, AL2],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d1"),
    });
    await purgePod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual(["d1"]);
  });

  it("teardown with no claim read still never removes a device another pod's id is on", async () => {
    // al's record names d2 by mistake-free id d1; al-2 claims d2: a name pattern alone would take both.
    const f = await containerFake({
      user: "al",
      devices: [AL, AL2],
      hostClaims: ["dev-al-2::d2"],
      hostRecord: await recordFor("al", "d1"),
    });
    await teardownPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual(["d1"]);
  });

  it("teardown removes the device by ID even when it no longer carries the pod's name", async () => {
    const f = await containerFake({
      user: "al",
      devices: [
        { id: "d9", name: "dev-al-renamed.tail.ts.net", online: true },
        AL2,
      ],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al", "d9"),
    });
    await teardownPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual(["d9"]);
  });

  it("a record that holds no id yet (an older engine) falls back to the name, still sparing al-2", async () => {
    const f = await containerFake({
      user: "al",
      devices: [AL, AL2],
      hostClaims: [AL2_CLAIM],
      hostRecord: await recordFor("al"),
    });
    await teardownPod(podInputFor(f), f.deps);
    expect(deleted(f)).toEqual(["d1"]);
  });
});

describe("the id is kept in the record", () => {
  it("a verified join writes the device id into the record once, and a provision carries it forward", async () => {
    const f = await containerFake({
      user: "al",
      tailscale: ONLINE,
      devices: [AL],
      hostClaims: [],
      hostRecord: await recordFor("al"),
    });
    await provisionPod(podInputFor(f), f.deps);
    const patches = f.sshScripts.filter((s) =>
      s.script.includes("pod-record-patched=1"),
    );
    expect(patches).toHaveLength(1);
    expect(patches[0]!.script).toContain(
      `'{"pod":{"tailscaleDeviceId":"d1"}}'`,
    );
    expect(patches[0]!.script).toContain("tearing-down");

    // Known already: nothing is written.
    const g = await containerFake({
      user: "al",
      tailscale: ONLINE,
      devices: [AL],
      hostClaims: [],
      hostRecord: await recordFor("al", "d1"),
    });
    const r = await provisionPod(podInputFor(g), g.deps);
    expect(
      g.sshScripts.some((s) => s.script.includes("pod-record-patched=1")),
    ).toBe(false);
    // The record the provision installs still names it.
    const script = g.sshScripts.find((s) =>
      s.script.includes("pod-selected="),
    )!;
    expect(script.script).toContain('"tailscaleDeviceId": "d1"');
    expect(r.pod.members.length).toBeGreaterThan(0);
  });
});

describe("the matcher", () => {
  const tailnet = [
    { id: "1", name: "dev-al.tail.ts.net" },
    { id: "2", name: "dev-al-2.tail.ts.net" },
    { id: "3", name: "dev-al-1.tail.ts.net", hostname: "dev-al" },
    { id: "4", name: "dev-al-3.tail.ts.net", hostname: "dev-al-3" },
  ];
  const claims = (ids: string[], names: string[]) => ({
    ids: new Set(ids),
    names: new Set(names),
  });

  it("without claims the pattern decides, as before", () => {
    expect(
      selectContainerDevices("dev-al", tailnet.slice(0, 3)).map((d) => d.id),
    ).toEqual(["1", "2", "3"]);
  });

  it("an id another pod holds, a name it was given and a hostname the machine reports are each enough to spare a device", () => {
    expect(
      selectContainerDevices("dev-al", tailnet, claims(["2"], [])).map(
        (d) => d.id,
      ),
    ).toEqual(["1", "3"]);
    expect(
      selectContainerDevices("dev-al", tailnet, claims([], ["dev-al-2"])).map(
        (d) => d.id,
      ),
    ).toEqual(["1", "3"]);
    // dev-al-3 reports its own hostname: not a duplicate of dev-al, whatever the claims say.
    expect(
      selectContainerDevices("dev-al", tailnet).map((d) => d.id),
    ).not.toContain("4");
  });

  it("the exact name is always the pod's own", () => {
    expect(
      selectContainerDevices("dev-al", tailnet, claims(["1"], ["dev-al"])).map(
        (d) => d.id,
      ),
    ).toContain("1");
  });
});
