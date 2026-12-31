import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  admitNewPod,
  podCeilingGib,
  sizePods,
} from "../../src/container/admission.ts";
import { memoryToMib } from "../../src/schema/fleet.ts";
import { parseDisk, podUsageMib, renderMib } from "../../src/container/disk.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import type { HostSpec } from "../../src/schema/host.ts";
import { containerFake, findScript, podInputFor } from "./helpers.ts";

/** A host of 16 GiB, one number set at a time (each refusal has its own fixture). */
const host = (pods: HostSpec["pods"], capacity: number | null = 16): HostSpec =>
  ({
    id: "h",
    machine: {
      provider: "existing",
      ...(capacity === null ? {} : { capacity: { memoryGb: capacity } }),
    },
    runtime: "compose",
    transport: { provider: "ssh" },
    pods,
  }) as unknown as HostSpec;

const SHAPE = { members: 2, memberMemory: "3g", fixedMib: 1024 };

describe("what a host admits (`pods` in the host spec)", () => {
  it("memory sizes read in MiB and anything else is refused", () => {
    assert.equal(memoryToMib("3g"), 3072);
    assert.equal(memoryToMib("512m"), 512);
    assert.throws(() => memoryToMib("3 GB"), { message: /not a memory size/ });
  });

  it("a pod's ceilings are its members' plus what the pod holds beside them; none without a member limit", () => {
    assert.equal(podCeilingGib(SHAPE), 7);
    assert.equal(
      podCeilingGib({ ...SHAPE, memberMemory: undefined }),
      undefined,
    );
  });

  it("no `pods` block admits anything", () => {
    assert.equal(admitNewPod(host(undefined), SHAPE, 500), undefined);
  });

  it("`pods.max`: the pod after the last one is refused and the refusal names the number", () => {
    const h = host({ max: 3 });
    assert.equal(admitNewPod(h, SHAPE, 2), undefined);
    assert.match(admitNewPod(h, SHAPE, 3)!, /`pods\.max` is 3/);
  });

  it("`pods.memoryOvercommit`: ceilings past the factor times the host's memory are refused, naming both numbers", () => {
    const h = host({ memoryOvercommit: 2 }); // 32 GiB admitted, 7 GiB a pod
    assert.equal(admitNewPod(h, SHAPE, 3), undefined); // 28
    const refusal = admitNewPod(h, SHAPE, 4); // 35
    assert.match(refusal!, /35 GiB/);
    assert.match(refusal!, /admits 32 GiB/);
    assert.match(refusal!, /`pods\.memoryOvercommit: 2`/);
  });

  it("a host with no known memory, or a fleet with no member limit, is not refused on memory", () => {
    assert.equal(
      admitNewPod(host({ memoryOvercommit: 1 }, null), SHAPE, 99),
      undefined,
    );
    assert.equal(
      admitNewPod(
        host({ memoryOvercommit: 1 }),
        { ...SHAPE, memberMemory: undefined },
        99,
      ),
      undefined,
    );
  });

  it("`sizePods` says whether n pods fit, and by how much they do not", () => {
    const text = sizePods(
      host({ max: 5, memoryOvercommit: 2 }),
      SHAPE,
      10,
    ).join("\n");
    assert.match(text, /70 GiB for 10/);
    assert.match(text, /does not fit without overcommit: 54 GiB over/);
    assert.match(text, /NOT admitted at `pods\.memoryOvercommit: 2`/);
    assert.match(text, /past `pods\.max: 5` by 5/);
    const fits = sizePods(host({ max: 5, memoryOvercommit: 2 }), SHAPE, 2).join(
      "\n",
    );
    assert.match(fits, /fits with no overcommit/);
    assert.match(fits, /within `pods\.max: 5`/);
  });
});

const LIMITED = {
  pod: { default: "acme/other", limits: { memory: "3g" } },
};

describe("provision asks the host before it writes anything", () => {
  const withPods = async (pods: HostSpec["pods"], hostPodCount: number) => {
    const f = await containerFake({ hostPodCount });
    (f.input as { spec: HostSpec }).spec = {
      ...f.input.spec,
      machine: {
        ...f.input.spec.machine,
        capacity: { cpus: 4, memoryGb: 16, diskGb: 160 },
      },
      pods,
    };
    return f;
  };

  it("a new pod past `pods.max` is refused and no pod script ran", async () => {
    const f = await withPods({ max: 2 }, 2);
    await assert.rejects(provisionPod(podInputFor(f), f.deps), {
      message: /`pods\.max` is 2/,
    });
    assert.throws(() => findScript(f, "pod-selected="), {
      message: /no ssh script/,
    });
  });

  it("a new pod past `pods.memoryOvercommit` is refused naming the number", async () => {
    const f = await withPods({ memoryOvercommit: 0.1 }, 0);
    await assert.rejects(provisionPod(podInputFor(f, LIMITED), f.deps), {
      message: /`pods\.memoryOvercommit: 0\.1`/,
    });
  });

  it("a host under both numbers provisions", async () => {
    const f = await withPods({ max: 5, memoryOvercommit: 16 }, 1);
    assert.notEqual(
      await provisionPod(podInputFor(f, LIMITED), f.deps),
      undefined,
    );
  });
});

describe("the disk: a floor of free space, and what each pod holds", () => {
  it("`pods.minFreeGib` refuses a new pod under the floor, naming the number", () => {
    const h = host({ minFreeGib: 20 });
    assert.equal(admitNewPod(h, SHAPE, 0, 20), undefined);
    assert.match(
      admitNewPod(h, SHAPE, 0, 19)!,
      /19 GiB free.*`pods\.minFreeGib` is 20/,
    );
    assert.equal(admitNewPod(h, SHAPE, 0, undefined), undefined);
  });

  it("provision under the floor is refused before any pod script ran", async () => {
    const f = await containerFake({ hostDiskFreeGib: 3 });
    (f.input as { spec: HostSpec }).spec = {
      ...f.input.spec,
      pods: { minFreeGib: 10 },
    };
    await assert.rejects(provisionPod(podInputFor(f), f.deps), {
      message: /3 GiB free.*`pods\.minFreeGib` is 10/,
    });
    assert.throws(() => findScript(f, "pod-selected="), {
      message: /no ssh script/,
    });
  });

  it("the sync's report reads the free space and sums a pod's volumes by its project", () => {
    const r = parseDisk(
      [
        "disk-free-gib=83",
        "disk-volume=dev-al_web-repo-data:2097152",
        "disk-volume=dev-al_web-postgres-data:1048576",
        "disk-volume=dev-al-2_web-repo-data:512000",
        "disk-done=1",
      ].join("\n"),
    );
    assert.equal(r.freeGib, 83);
    assert.equal(podUsageMib(r, "dev-al"), 3072);
    assert.equal(podUsageMib(r, "dev-al-2"), 500);
    assert.equal(renderMib(3072), "3 GiB");
    assert.equal(renderMib(500), "500 MiB");
    assert.equal(parseDisk("").freeGib, undefined);
  });
});
