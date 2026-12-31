import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  localHostFleetWarnings,
  localHostLimitErrors,
  sizePods,
} from "../src/container/admission.ts";
import { podPaths } from "../src/container/layout.ts";
import { planPod } from "../src/plan/plan.ts";
import { loadContainerInput } from "../src/container/load-input.ts";
import {
  fleetCrossCheck,
  validateFleetText,
} from "../src/validate/validate.ts";
import { containerFake } from "./container/helpers.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { podComposeDocument, type PodComposeInput } from "./helpers/compose.ts";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * A host that is this machine (`transport.provider: local`) runs pods on the computer its owner works
 * on. Its pods share the processors and the memory, so the fleet file must name a ceiling for each
 * member (`pod.limits.memory` and `pod.limits.cpus`), and both land in the pod's compose file.
 */
const ONE_MACHINE = path.join(
  REPO_ROOT,
  "examples/teams/one-machine/.hq/hosts/one-machine.yml",
);
const machineHost = (): HostSpec =>
  HostSpecSchema.parse(yaml.parse(fs.readFileSync(ONE_MACHINE, "utf8")));

const MEMBER = memberFile(3000, "web");
const entries = [{ slug: "acme/app", text: MEMBER }];

/** The fleet's pod block, on the machine host, as the cross-checks see it. */
const crossCheck = (limits: Record<string, unknown> | undefined) => {
  const warnings: string[] = [];
  const read = podRead(entries, {
    host: machineHost(),
    pod: { default: "acme/app", ...(limits ? { limits } : {}) },
  });
  return { errors: fleetCrossCheck(read, warnings), read };
};

describe("a host that is this machine takes a pod fleet that names its ceilings", () => {
  it("a server is never held to it", () => {
    assert.deepEqual(localHostLimitErrors(acmeHost(), undefined), []);
    assert.deepEqual(localHostLimitErrors(acmeHost(), { memory: "3g" }), []);
  });

  it("this machine without `pod.limits` is refused, naming the host and both numbers", () => {
    const [e, ...rest] = localHostLimitErrors(machineHost(), undefined);
    assert.deepEqual(rest, []);
    assert.ok(e?.includes("host one-machine is this machine"), e);
    assert.ok(e?.includes("`pod.limits`"), e);
    assert.ok(e?.includes("`memory`"), e);
    assert.ok(e?.includes("`cpus`"), e);
  });

  it("names only the number that is missing", () => {
    const memory = localHostLimitErrors(machineHost(), { cpus: 2 }).join("\n");
    assert.ok(memory.includes("`memory`"), memory);
    assert.ok(!memory.includes("`cpus`"), memory);
    const cpus = localHostLimitErrors(machineHost(), { memory: "3g" }).join(
      "\n",
    );
    assert.ok(cpus.includes("`cpus`"), cpus);
    assert.ok(!cpus.includes("`memory`"), cpus);
    assert.deepEqual(
      localHostLimitErrors(machineHost(), { memory: "3g", cpus: 2 }),
      [],
    );
  });

  it("the pod cross-check (validate and provision) refuses a fleet without them", () => {
    for (const limits of [undefined, { memory: "3g" }, { cpus: 2 }]) {
      const { errors } = crossCheck(limits);
      assert.equal(
        errors.filter((e) => e.includes("is this machine")).length,
        1,
      );
    }
    assert.deepEqual(crossCheck({ memory: "3g", cpus: 2 }).errors, []);
  });

  it("the same fleet on a server is not refused", () => {
    const read = podRead(entries, { pod: { default: "acme/app" } });
    const errors = fleetCrossCheck(read, []);
    assert.deepEqual(
      errors.filter((e) => e.includes("is this machine")),
      [],
    );
  });
});

describe("a fleet with no `pod:` block on this machine says it has no ceiling", () => {
  it("warns once on this machine, never on a server and never for a pod fleet", () => {
    const [w, ...rest] = localHostFleetWarnings(machineHost(), {});
    assert.deepEqual(rest, []);
    assert.ok(w?.includes("host one-machine is this machine"), w);
    assert.ok(w?.includes("no memory or processor ceiling"), w);
    assert.deepEqual(localHostFleetWarnings(acmeHost(), {}), []);
    assert.deepEqual(localHostFleetWarnings(machineHost(), { pod: {} }), []);
  });
});

/**
 * The real verbs, not the helpers under them: `validateFleetText` (what `hq validate` runs, offline and
 * with the repositories read) and `loadContainerInput` (what provision runs). A fleet on the machine
 * host in a temporary folder, its repository served by the fake GitHub.
 */
describe("the verbs on a fleet that names this machine", () => {
  const SHA = "ab".repeat(20);
  const github = {
    "acme/app": {
      branches: { main: SHA },
      files: { ".devcontainer/devcontainer.json": MEMBER },
    },
  };
  const FLEET = (pod: string) => `version: 1
host: ./hosts/one-machine.yml
${pod}repos:
  - url: acme/app
    ref: main
    access:
      github:
        org: acme
`;

  const fleetDir = (text: string): string => {
    const dir = tempDir("local-host-limits-");
    fs.mkdirSync(path.join(dir, "hosts"));
    fs.copyFileSync(ONE_MACHINE, path.join(dir, "hosts", "one-machine.yml"));
    const file = path.join(dir, "factory.yml");
    fs.writeFileSync(file, text);
    return file;
  };

  const resolversFor = async () => {
    const f = await containerFake({ github });
    return {
      env: {},
      fetchText: async (url: string, headers: Record<string, string>) => {
        const r = await f.deps.fetch(url, { headers });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        return r.text();
      },
    };
  };

  const validate = async (text: string, offline: boolean) => {
    const file = fleetDir(text);
    return validateFleetText(fs.readFileSync(file, "utf8"), {
      baseDir: path.dirname(file),
      label: file,
      resolvers: await resolversFor(),
      ...(offline ? { offline: true } : {}),
    });
  };

  const NO_CEILING =
    /host one-machine is this machine.*no memory or processor ceiling/s;

  it("validate refuses a `pod:` block without limits, and passes the one with both", async () => {
    const bad = await validate(FLEET("pod:\n  default: acme/app\n"), false);
    assert.equal(bad.ok, false);
    const refused = bad.errors.filter((e) => e.includes("is this machine"));
    assert.equal(refused.length, 1);
    assert.ok(refused[0]?.includes("`pod.limits`"));

    const good = await validate(
      FLEET("pod:\n  default: acme/app\n  limits: { memory: 3g, cpus: 2 }\n"),
      false,
    );
    assert.deepEqual(good.errors, []);
    assert.equal(good.ok, true);
  });

  it("validate warns when there is no `pod:` block, offline and read", async () => {
    for (const offline of [true, false]) {
      const r = await validate(FLEET(""), offline);
      assert.deepEqual(r.errors, []);
      assert.equal(r.warnings.filter((w) => NO_CEILING.test(w)).length, 1);
    }
    // a fleet with a `pod:` block never gets the warning
    const pod = await validate(
      FLEET("pod:\n  default: acme/app\n  limits: { memory: 3g, cpus: 2 }\n"),
      false,
    );
    assert.deepEqual(
      pod.warnings.filter((w) => NO_CEILING.test(w)),
      [],
    );
  });

  it("provision refuses the same fleet before anything is planned", async () => {
    const run = async (text: string) =>
      loadContainerInput({
        env: {},
        root: "/nonexistent",
        resolvers: await resolversFor(),
        manifestPath: fleetDir(text),
        user: "alice",
        verb: "provision",
      });
    const bad = await run(FLEET("pod:\n  default: acme/app\n"));
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.ok(bad.errors.join("\n").includes("is this machine"));
    const good = await run(
      FLEET("pod:\n  default: acme/app\n  limits: { memory: 3g, cpus: 2 }\n"),
    );
    assert.equal(good.ok, true);
  });
});

describe("the compose file of a pod on this machine carries the fleet's ceilings", () => {
  const compose = (limits: Record<string, unknown>) => {
    const host = machineHost();
    const read = podRead(entries, {
      host,
      pod: { default: "acme/app", limits },
    });
    const pod = planPod(read, "alice", host);
    const paths = podPaths(host, pod.project);
    const input: PodComposeInput = {
      pod,
      paths,
      netEnvNames: ["FACTORY_USER"],
      members: pod.members.map((m) => {
        const r = read.repos.find((x) => x.slug === m.slug)!;
        if (r.kind !== "container" || r.devcontainer.status !== "resolved")
          throw new Error(`member ${m.slug} did not resolve`);
        return {
          member: m,
          manifest: r.devcontainer.manifest,
          paths: paths.member(m.service),
          reservedNames: [
            "FACTORY_USER",
            "FACTORY_BROKER_SECRET",
            "FACTORY_POD_ROLE",
            "FACTORY_POD_FILE",
            "FACTORY_SSH_PORT",
          ],
        };
      }),
    };
    return {
      pod,
      doc: podComposeDocument(input) as {
        services: Record<string, Record<string, unknown>>;
      },
    };
  };

  it("memory (and swap) and cpus on every member, a small fixed ceiling on the pod's own containers", () => {
    const { pod, doc } = compose({ memory: "3g", cpus: 2 });
    assertParts(pod.limits, { memory: "3g", cpus: 2 });
    for (const m of pod.members) {
      const s = doc.services[m.service]!;
      assert.equal(s.mem_limit, "3g");
      assert.equal(s.memswap_limit, "3g");
      assert.equal(s.cpus, 2);
      assert.equal(s.pids_limit, 4096);
    }
    // net runs no build: its ceiling is fixed and the fleet does not change it
    assert.equal(doc.services.net!.mem_limit, "256m");
    assert.equal(doc.services.net!.cpus, undefined);
  });

  it("another ceiling is another number in the file, not a default of the engine", () => {
    const { pod, doc } = compose({ memory: "1536m", cpus: 0.5 });
    const s = doc.services[pod.members[0]!.service]!;
    assert.equal(s.mem_limit, "1536m");
    assert.equal(s.cpus, 0.5);
  });
});

/**
 * Docker enforcing the ceilings. The numbers come from the generated compose service of a member and
 * are given to `docker run` as the same limits (`mem_limit` is `--memory`, `memswap_limit` is
 * `--memory-swap`, `cpus` is `--cpus`, `pids_limit` is `--pids-limit`), on the engine's own base image
 * (`localhost/hq/factory-base:5`, built by `hq host images`). The container reads its own cgroup. It
 * runs only where Docker answers and that image is built.
 */
const BASE_IMAGE = "localhost/hq/factory-base:5";
const docker = (args: string[]) =>
  spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
const haveImage =
  docker(["version"]).status === 0 &&
  docker(["image", "inspect", BASE_IMAGE]).status === 0;
(haveImage ? describe : describe.skip)(
  "Docker holds a pod member to the ceilings of its compose service",
  () => {
    it("memory, swap, processors and process cap come back as the container's own limits", () => {
      const host = machineHost();
      const read = podRead(entries, {
        host,
        pod: { default: "acme/app", limits: { memory: "256m", cpus: 0.5 } },
      });
      const pod = planPod(read, "alice", host);
      const paths = podPaths(host, pod.project);
      const m = pod.members[0]!;
      const r = read.repos.find((x) => x.slug === m.slug)!;
      if (r.kind !== "container" || r.devcontainer.status !== "resolved")
        throw new Error("member did not resolve");
      const doc = podComposeDocument({
        pod,
        paths,
        netEnvNames: ["FACTORY_USER"],
        members: [
          {
            member: m,
            manifest: r.devcontainer.manifest,
            paths: paths.member(m.service),
            reservedNames: ["FACTORY_USER"],
          },
        ],
      }) as { services: Record<string, Record<string, unknown>> };
      const s = doc.services[m.service]!;
      // `create` shows what Docker accepted; the container's own cgroup shows what it enforces
      // (the file is `memory.max` under cgroup v2 and `memory/memory.limit_in_bytes` under v1).
      const limits = [
        "--memory",
        String(s.mem_limit),
        "--memory-swap",
        String(s.memswap_limit),
        "--cpus",
        String(s.cpus),
        "--pids-limit",
        String(s.pids_limit),
      ];
      const name = `hq-limits-${process.pid}`;
      try {
        const made = docker([
          "create",
          "--name",
          name,
          "--entrypoint",
          "sh",
          ...limits,
          BASE_IMAGE,
          "-c",
          "cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null",
        ]);
        assert.equal(made.stderr, "");
        const host = JSON.parse(
          docker(["inspect", name, "--format", "{{json .HostConfig}}"]).stdout,
        ) as Record<string, number>;
        assert.equal(host.Memory, 256 * 1024 * 1024);
        assert.equal(host.MemorySwap, 256 * 1024 * 1024);
        assert.equal(host.NanoCpus, 500_000_000);
        assert.equal(host.PidsLimit, 4096);
        const run = docker(["start", "-a", name]);
        assert.ok(
          run.stdout
            .trim()
            .split("\n")
            .includes(String(256 * 1024 * 1024)),
        );
      } finally {
        docker(["rm", "-f", name]);
      }
    });
  },
);

describe("`plan host --pods` on this machine counts the processors too", () => {
  it("prints the cpu ceilings a pod holds against the host's processors", () => {
    const text = sizePods(
      machineHost(),
      { members: 1, memberMemory: "3g", memberCpus: 2, fixedMib: 512 },
      4,
    ).join("\n");
    assert.ok(
      text.includes("1 member(s) at 2 cpu(s) = up to 2 cpu(s) a pod"),
      text,
    );
    assert.ok(text.includes("8 for 4, on 8 cpu(s)"), text);
    assert.ok(text.includes("never reserved"), text);
  });

  it("says nothing of cpus when the fleet names none", () => {
    const text = sizePods(
      machineHost(),
      { members: 1, memberMemory: "3g", fixedMib: 512 },
      4,
    ).join("\n");
    assert.ok(!text.includes("cpu(s)"), text);
  });
});
