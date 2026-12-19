import {
  admitNewPod,
  podCeilingGib,
  sizePods,
} from "../../src/container/admission.js";
import { memoryToMib } from "../../src/schema/fleet.js";
import { parseDisk, podUsageMib, renderMib } from "../../src/container/disk.js";
import { provisionPod } from "../../src/container/lifecycle.js";
import type { HostSpec } from "../../src/schema/host.js";
import { containerFake, findScript, podInputFor } from "./helpers.js";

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
    expect(memoryToMib("3g")).toBe(3072);
    expect(memoryToMib("512m")).toBe(512);
    expect(() => memoryToMib("3 GB")).toThrow(/not a memory size/);
  });

  it("a pod's ceilings are its members' plus what the pod holds beside them; none without a member limit", () => {
    expect(podCeilingGib(SHAPE)).toBe(7);
    expect(
      podCeilingGib({ ...SHAPE, memberMemory: undefined }),
    ).toBeUndefined();
  });

  it("no `pods` block admits anything", () => {
    expect(admitNewPod(host(undefined), SHAPE, 500)).toBeUndefined();
  });

  it("`pods.max`: the pod after the last one is refused and the refusal names the number", () => {
    const h = host({ max: 3 });
    expect(admitNewPod(h, SHAPE, 2)).toBeUndefined();
    expect(admitNewPod(h, SHAPE, 3)).toMatch(/`pods\.max` is 3/);
  });

  it("`pods.memoryOvercommit`: ceilings past the factor times the host's memory are refused, naming both numbers", () => {
    const h = host({ memoryOvercommit: 2 }); // 32 GiB admitted, 7 GiB a pod
    expect(admitNewPod(h, SHAPE, 3)).toBeUndefined(); // 28
    const refusal = admitNewPod(h, SHAPE, 4); // 35
    expect(refusal).toMatch(/35 GiB/);
    expect(refusal).toMatch(/admits 32 GiB/);
    expect(refusal).toMatch(/`pods\.memoryOvercommit: 2`/);
  });

  it("a host with no known memory, or a fleet with no member limit, is not refused on memory", () => {
    expect(
      admitNewPod(host({ memoryOvercommit: 1 }, null), SHAPE, 99),
    ).toBeUndefined();
    expect(
      admitNewPod(
        host({ memoryOvercommit: 1 }),
        { ...SHAPE, memberMemory: undefined },
        99,
      ),
    ).toBeUndefined();
  });

  it("`sizePods` says whether n pods fit, and by how much they do not", () => {
    const text = sizePods(
      host({ max: 5, memoryOvercommit: 2 }),
      SHAPE,
      10,
    ).join("\n");
    expect(text).toMatch(/70 GiB for 10/);
    expect(text).toMatch(/does not fit without overcommit: 54 GiB over/);
    expect(text).toMatch(/NOT admitted at `pods\.memoryOvercommit: 2`/);
    expect(text).toMatch(/past `pods\.max: 5` by 5/);
    const fits = sizePods(host({ max: 5, memoryOvercommit: 2 }), SHAPE, 2).join(
      "\n",
    );
    expect(fits).toMatch(/fits with no overcommit/);
    expect(fits).toMatch(/within `pods\.max: 5`/);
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
    await expect(provisionPod(podInputFor(f), f.deps)).rejects.toThrow(
      /`pods\.max` is 2/,
    );
    expect(() => findScript(f, "pod-selected=")).toThrow(/no ssh script/);
  });

  it("a new pod past `pods.memoryOvercommit` is refused naming the number", async () => {
    const f = await withPods({ memoryOvercommit: 0.1 }, 0);
    await expect(provisionPod(podInputFor(f, LIMITED), f.deps)).rejects.toThrow(
      /`pods\.memoryOvercommit: 0\.1`/,
    );
  });

  it("a host under both numbers provisions", async () => {
    const f = await withPods({ max: 5, memoryOvercommit: 16 }, 1);
    await expect(
      provisionPod(podInputFor(f, LIMITED), f.deps),
    ).resolves.toBeDefined();
  });
});

describe("the disk: a floor of free space, and what each pod holds", () => {
  it("`pods.minFreeGib` refuses a new pod under the floor, naming the number", () => {
    const h = host({ minFreeGib: 20 });
    expect(admitNewPod(h, SHAPE, 0, 20)).toBeUndefined();
    expect(admitNewPod(h, SHAPE, 0, 19)).toMatch(
      /19 GiB free.*`pods\.minFreeGib` is 20/,
    );
    expect(admitNewPod(h, SHAPE, 0, undefined)).toBeUndefined();
  });

  it("provision under the floor is refused before any pod script ran", async () => {
    const f = await containerFake({ hostDiskFreeGib: 3 });
    (f.input as { spec: HostSpec }).spec = {
      ...f.input.spec,
      pods: { minFreeGib: 10 },
    };
    await expect(provisionPod(podInputFor(f), f.deps)).rejects.toThrow(
      /3 GiB free.*`pods\.minFreeGib` is 10/,
    );
    expect(() => findScript(f, "pod-selected=")).toThrow(/no ssh script/);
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
    expect(r.freeGib).toBe(83);
    expect(podUsageMib(r, "dev-al")).toBe(3072);
    expect(podUsageMib(r, "dev-al-2")).toBe(500);
    expect(renderMib(3072)).toBe("3 GiB");
    expect(renderMib(500)).toBe("500 MiB");
    expect(parseDisk("").freeGib).toBeUndefined();
  });
});
