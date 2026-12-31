import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import type {
  ExportedResource,
  HostEngineDeps,
  OpenStackArgs,
  StackHandle,
} from "../src/host/deps.ts";
import { hostConverge } from "../src/host/converge-run.ts";
import { hostDown } from "../src/host/down.ts";
import { engineProbe } from "../src/runtime/compose/engine.ts";
import type { Step } from "../src/host/dns-gate.ts";
import type { PodModel } from "../src/pod/model.ts";
import {
  applyPod,
  describeStep,
  removalSteps,
  removeImages,
  removePod,
} from "../src/runtime/compose/stage.ts";
import { fakeSecretStore } from "./helpers/fake-infra.ts";
import { REPO_ROOT, localHost } from "./helpers/specs.ts";
import { hermeticStateEnv } from "./helpers/state-env.ts";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

const urn = (stage: string, type: string, name: string) =>
  `urn:pulumi:${stage}::hq-host::${type}::${name}`;
const res = (stage: string, type: string, name: string): ExportedResource => ({
  type,
  urn: urn(stage, type, name),
});

const POD = "dev-alice-hello";
const STAGE = `local-${POD}`;
const podResources = [
  res(STAGE, "pulumi:pulumi:Stack", `hq-host-${STAGE}`),
  res(STAGE, "pulumi:providers:docker", "default_4_11_2"),
  res(STAGE, "docker:index/volume:Volume", `${POD}_home`),
  res(STAGE, "docker:index/network:Network", `${POD}-front`),
  res(STAGE, "command:local:Command", `${POD}-front-traefik`),
  res(STAGE, "docker:index/container:Container", `${POD}-app-1`),
  res(STAGE, "command:local:Command", `${POD}-app-1-pids`),
];

interface Call {
  stage: string;
  op: "open" | "preview" | "up" | "destroy" | "export" | "refresh";
  input?: unknown;
  secrets?: Record<string, string>;
}

function fakeAutomation(held: Record<string, ExportedResource[]>) {
  const calls: Call[] = [];
  const automation = {
    open: async (args: OpenStackArgs): Promise<StackHandle> => {
      const stage = args.entry.stage;
      calls.push({
        stage,
        op: "open",
        input: args.entry.input,
        secrets: args.entry.secrets,
      });
      const resources = held[stage] ?? [];
      return {
        preview: async () => {
          calls.push({ stage, op: "preview" });
          return {
            steps: resources.length
              ? []
              : [["create", "docker:index/container:Container", "urn:x::c"]],
            summary: {},
            // The diff was read: a stage that holds its resources has nothing to change.
            ...(resources.length ? { unchanged: true } : {}),
          };
        },
        up: async () => {
          calls.push({ stage, op: "up", input: args.entry.input });
          return {};
        },
        refresh: async () => {
          calls.push({ stage, op: "refresh" });
        },
        destroy: async () => {
          calls.push({ stage, op: "destroy" });
          return { steps: [] };
        },
        outputs: async () => ({}),
        export: async () => {
          calls.push({ stage, op: "export" });
          return { resources };
        },
      };
    },
  };
  return { calls, automation };
}

const stageDeps = (held: Record<string, ExportedResource[]>) => {
  const fake = fakeAutomation(held);
  const lines: string[] = [];
  return {
    ...fake,
    lines,
    deps: {
      automation: fake.automation,
      env: { ...STATE_ENV },
      // The host's own secret store, empty: the providers are not installed and nothing is dialled (this lane has no network).
      infra: fakeSecretStore({}).io,
      fetch: async () => {
        throw new Error("no network in this test");
      },
      log: (l: string) => lines.push(l),
    },
  };
};

describe("a removal, as a person reads it", () => {
  it("names each container, network and volume; the stack and providers are not steps", () => {
    const steps = removalSteps(
      podResources,
      (r) => r.type === "docker:index/volume:Volume",
    );
    assert.deepEqual(steps.map(describeStep), [
      `keep volume ${POD}_home`,
      `delete network ${POD}-front`,
      `delete command ${POD}-front-traefik`,
      `delete container ${POD}-app-1`,
      `delete command ${POD}-app-1-pids`,
    ]);
  });
});

describe("container teardown and purge", () => {
  it("a dry run lists the pod's stage by name and changes nothing", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    const steps = await removePod(localHost(), t.deps, POD, {
      removeVolumes: false,
      dryRun: true,
    });
    assert.ok(steps.map(describeStep).includes(`keep volume ${POD}_home`));
    assert.ok(
      steps.map(describeStep).includes(`delete container ${POD}-app-1`),
    );
    assert.deepEqual(
      t.calls.map((c) => c.op),
      ["open", "export"],
    );
  });

  it("teardown applies the volumes alone, kept, then removes the stage", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    await removePod(localHost(), t.deps, POD, { removeVolumes: false });
    const up = t.calls.find((c) => c.op === "up")!;
    assert.equal(up.stage, STAGE);
    assertParts(up.input, {
      host: "local",
      keepVolumes: true,
      only: "volumes",
      model: { name: POD, volumes: ["home"], containers: [] },
    });
    const { model } = up.input as {
      model: { volumes: unknown[]; containers: unknown[] };
    };
    assert.equal(model.volumes.length, 1);
    assert.equal(model.containers.length, 0);
    assert.deepEqual(t.calls.map((c) => c.op).slice(-2), ["up", "destroy"]);
    assert.match(t.lines.join("\n"), /removed in .* s \(volumes kept\)/);
  });

  it("purge lets the volumes go with the stage", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    const steps = await removePod(localHost(), t.deps, POD, {
      removeVolumes: true,
    });
    assert.ok(steps.map(describeStep).includes(`delete volume ${POD}_home`));
    assertParts(t.calls.find((c) => c.op === "up")!.input, {
      keepVolumes: false,
    });
  });

  it("a cache volume the pod shares with others is kept even by a purge, and is not declared again for the removal", async () => {
    const cache = "hq-cache-hello-pnpm-amd64-0123456789abcdef";
    const held = [
      ...podResources,
      res(STAGE, "docker:index/volume:Volume", cache),
    ];
    const t = stageDeps({ [STAGE]: held });
    const steps = await removePod(localHost(), t.deps, POD, {
      removeVolumes: true,
    });
    assert.ok(steps.map(describeStep).includes(`keep volume ${cache}`));
    assert.ok(steps.map(describeStep).includes(`delete volume ${POD}_home`));
    const up = t.calls.find((c) => c.op === "up")!;
    assert.deepEqual(
      (up.input as { model: { volumes: string[] } }).model.volumes,
      ["home"],
    );
  });

  it("a pod with no stage has nothing to remove", async () => {
    const t = stageDeps({});
    assert.deepEqual(
      await removePod(localHost(), t.deps, POD, { removeVolumes: false }),
      [],
    );
    assert.equal(
      t.calls.some((c) => c.op === "destroy"),
      false,
    );
  });
});

describe("container provision", () => {
  const model: PodModel = {
    kind: "container",
    name: POD,
    user: "alice",
    containers: [],
    networks: [],
    volumes: ["home"],
    routes: [],
  };

  it("applies the pod's stage with its secrets beside the input, never in it", async () => {
    const t = stageDeps({});
    const r = await applyPod(localHost(), t.deps, {
      model,
      keepVolumes: true,
      secrets: { FACTORY_BROKER_SECRET: "s" },
      traefik: "traefik",
      inputs: "abc",
    });
    assert.equal(r.steps.length, 1);
    const open = t.calls.find((c) => c.op === "open")!;
    assert.equal(open.stage, STAGE);
    assert.deepEqual(open.input, {
      host: "local",
      model,
      keepVolumes: true,
      traefik: "traefik",
      inputs: "abc",
    });
    assert.ok(!JSON.stringify(open.input).includes('"s"'));
    assert.deepEqual(open.secrets, { FACTORY_BROKER_SECRET: "s" });
    // A new stage has nothing to read back.
    assert.deepEqual(
      t.calls.map((c) => c.op),
      ["open", "export", "preview", "up"],
    );
    assert.match(t.lines.join("\n"), /applied in \d+\.\d s/);
    assert.ok(
      t.lines
        .join("\n")
        .includes(`pod stage ${STAGE}: 1 change(s): create container c`),
    );
  });

  it("reads the machine back first, and applies an unchanged pod no further", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    await applyPod(localHost(), t.deps, {
      model,
      keepVolumes: true,
      secrets: {},
    });
    // A container removed by hand would be in the preview after the refresh, and made again.
    assert.deepEqual(
      t.calls.map((c) => c.op),
      ["open", "export", "refresh", "preview"],
    );
    assert.match(t.lines.join("\n"), /unchanged, checked in/);
  });
});

describe("host down on a machine whose runtime is declared as stage resources", () => {
  const imagesStage = "local-images";
  const images = [
    res(imagesStage, "docker:index/image:Image", "localhost/hq/factory-base:5"),
  ];
  const engineDeps = (
    containers: string,
    held: Record<string, ExportedResource[]>,
  ): { deps: HostEngineDeps; calls: Call[] } => {
    const t = stageDeps(held);
    return {
      calls: t.calls,
      deps: {
        ...t.deps,
        ssh: {
          run: async () => containers,
          waitReady: async () => {},
        },
        now: () => new Date("2026-12-17T00:00:00Z"),
        root: "/nonexistent-hq-test/.hq",
      },
    };
  };

  it("refuses while a container is still provisioned, naming it", async () => {
    const { deps, calls } = engineDeps(`${POD}-app-1\n`, {});
    await assert.rejects(hostDown(localHost(), deps, { dryRun: true }), {
      message: new RegExp(
        `run container teardown for each first: ${POD}-app-1`,
      ),
    });
    assert.deepEqual(calls, []);
  });

  it("a dry run lists the images it keeps and the host's resources by name", async () => {
    const hostStage = "local";
    const { deps } = engineDeps("", { [imagesStage]: images });
    const destroyed: Step[] = [
      [
        "delete",
        "docker:index/container:Container",
        urn(hostStage, "docker:index/container:Container", "traefik"),
      ],
      [
        "delete",
        "docker:index/network:Network",
        urn(hostStage, "docker:index/network:Network", "traefik-public"),
      ],
    ];
    const open = deps.automation.open.bind(deps.automation);
    deps.automation = {
      open: async (args) => {
        const h = await open(args);
        return args.entry.stage === hostStage
          ? { ...h, destroy: async () => ({ steps: destroyed }) }
          : h;
      },
    };
    const steps = await hostDown(localHost(), deps, { dryRun: true });
    assert.deepEqual(steps.map(describeStep), [
      "keep image localhost/hq/factory-base:5",
      "delete container traefik",
      "delete network traefik-public",
    ]);
  });

  it("host converge applies the host's stack, read back first, before the converge script", async () => {
    const hostStage = "local";
    const scripts: string[] = [];
    const { deps, calls } = engineDeps("", {
      [hostStage]: [
        res(hostStage, "docker:index/container:Container", "traefik"),
      ],
    });
    deps.ssh = {
      run: async (_t, script) => {
        // The engine's own probe is answered as a machine with Docker would.
        if (script === engineProbe("docker"))
          return "engine=docker\npresent=docker\nanswers=yes\ncompose=yes\n";
        scripts.push(script);
        calls.push({ stage: "machine", op: "export", input: "converge" });
        return "";
      },
      waitReady: async () => {},
    };
    const open = deps.automation.open.bind(deps.automation);
    deps.automation = {
      open: async (args) => {
        const h = await open(args);
        return {
          ...h,
          up: async () => (await h.up(), { serverIp: "127.0.0.1" }),
        };
      },
    };
    // The converge reads the engine's own host files.
    await hostConverge(localHost(), {
      ...deps,
      root: REPO_ROOT,
      probeTcp: async () => false,
    });
    const host = calls.filter((c) => c.stage === hostStage).map((c) => c.op);
    assert.deepEqual(host, ["open", "export", "refresh", "preview", "up"]);
    // The stack is applied before the machine is converged.
    const upAt = calls.findIndex((c) => c.stage === hostStage && c.op === "up");
    const convergeAt = calls.findIndex((c) => c.stage === "machine");
    assert.ok(upAt >= 0);
    assert.ok(convergeAt > upAt);
    assert.ok(scripts.length > 0);
  });

  it("removes the images' stage and leaves the images on the machine", async () => {
    const t = stageDeps({ [imagesStage]: images });
    const steps = await removeImages(localHost(), t.deps);
    assert.deepEqual(steps.map(describeStep), [
      "keep image localhost/hq/factory-base:5",
    ]);
    assert.deepEqual(
      t.calls.map((c) => c.op),
      ["open", "export", "destroy"],
    );
  });
});
