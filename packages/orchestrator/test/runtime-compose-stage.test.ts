import type {
  ExportedResource,
  HostEngineDeps,
  OpenStackArgs,
  StackHandle,
} from "../src/host/engine.js";
import { hostConverge, hostDown } from "../src/host/engine.js";
import { engineProbe } from "../src/runtime/compose/engine.js";
import type { Step } from "../src/host/dns-gate.js";
import type { PodModel } from "../src/pod/model.js";
import {
  applyPod,
  describeStep,
  removalSteps,
  removeImages,
  removePod,
} from "../src/runtime/compose/stage.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { fakeSecretStore } from "./helpers/fake-store.js";
import { REPO_ROOT } from "./helpers/specs.js";
import { hermeticStateEnv } from "./helpers/state-env.js";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

/**
 * THE COMPOSE RUNTIME's STAGES as the verbs drive them: what each opens, applies and removes, and
 * what a preview of a removal says, by name. The automation is a fake that holds each stage's
 * resources (`urn` + `type`, as a state export gives them).
 */
const thisMachine = (over: Record<string, unknown> = {}) =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    ...over,
  } as HostSpecInput);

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
        hostConfig: async () => undefined,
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
      infraRun: fakeSecretStore({}).run,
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
    expect(steps.map(describeStep)).toEqual([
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
    const steps = await removePod(thisMachine(), t.deps, POD, {
      removeVolumes: false,
      dryRun: true,
    });
    expect(steps.map(describeStep)).toContain(`keep volume ${POD}_home`);
    expect(steps.map(describeStep)).toContain(`delete container ${POD}-app-1`);
    expect(t.calls.map((c) => c.op)).toEqual(["open", "export"]);
  });

  it("teardown applies the volumes alone, kept, then removes the stage", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    await removePod(thisMachine(), t.deps, POD, { removeVolumes: false });
    const up = t.calls.find((c) => c.op === "up")!;
    expect(up.stage).toBe(STAGE);
    expect(up.input).toMatchObject({
      host: "local",
      keepVolumes: true,
      only: "volumes",
      model: { name: POD, volumes: ["home"], containers: [] },
    });
    expect(t.calls.map((c) => c.op).slice(-2)).toEqual(["up", "destroy"]);
    expect(t.lines.join("\n")).toMatch(/removed in .* s \(volumes kept\)/);
  });

  it("purge lets the volumes go with the stage", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    const steps = await removePod(thisMachine(), t.deps, POD, {
      removeVolumes: true,
    });
    expect(steps.map(describeStep)).toContain(`delete volume ${POD}_home`);
    expect(t.calls.find((c) => c.op === "up")!.input).toMatchObject({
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
    const steps = await removePod(thisMachine(), t.deps, POD, {
      removeVolumes: true,
    });
    expect(steps.map(describeStep)).toContain(`keep volume ${cache}`);
    expect(steps.map(describeStep)).toContain(`delete volume ${POD}_home`);
    const up = t.calls.find((c) => c.op === "up")!;
    expect(
      (up.input as { model: { volumes: string[] } }).model.volumes,
    ).toEqual(["home"]);
  });

  it("a pod with no stage has nothing to remove", async () => {
    const t = stageDeps({});
    expect(
      await removePod(thisMachine(), t.deps, POD, { removeVolumes: false }),
    ).toEqual([]);
    expect(t.calls.some((c) => c.op === "destroy")).toBe(false);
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
    const r = await applyPod(thisMachine(), t.deps, {
      model,
      keepVolumes: true,
      secrets: { FACTORY_BROKER_SECRET: "s" },
      traefik: "traefik",
      inputs: "abc",
    });
    expect(r.steps).toHaveLength(1);
    const open = t.calls.find((c) => c.op === "open")!;
    expect(open.stage).toBe(STAGE);
    expect(open.input).toEqual({
      host: "local",
      model,
      keepVolumes: true,
      traefik: "traefik",
      inputs: "abc",
    });
    expect(JSON.stringify(open.input)).not.toContain('"s"');
    expect(open.secrets).toEqual({ FACTORY_BROKER_SECRET: "s" });
    // A new stage has nothing to read back.
    expect(t.calls.map((c) => c.op)).toEqual([
      "open",
      "export",
      "preview",
      "up",
    ]);
    expect(t.lines.join("\n")).toMatch(/applied in \d+\.\d s/);
    expect(t.lines.join("\n")).toContain(
      `pod stage ${STAGE}: 1 change(s): create container c`,
    );
  });

  it("reads the machine back first, and applies an unchanged pod no further", async () => {
    const t = stageDeps({ [STAGE]: podResources });
    await applyPod(thisMachine(), t.deps, {
      model,
      keepVolumes: true,
      secrets: {},
    });
    // A container removed by hand would be in the preview after the refresh, and made again.
    expect(t.calls.map((c) => c.op)).toEqual([
      "open",
      "export",
      "refresh",
      "preview",
    ]);
    expect(t.lines.join("\n")).toMatch(/unchanged, checked in/);
  });
});

describe("host down on a machine whose runtime is declared as stage resources", () => {
  const imagesStage = "local-images";
  const images = [
    res(imagesStage, "docker:index/image:Image", "localhost/hq/factory-base:1"),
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
    await expect(
      hostDown(thisMachine(), deps, { dryRun: true }),
    ).rejects.toThrow(
      new RegExp(`run container teardown for each first: ${POD}-app-1`),
    );
    expect(calls).toEqual([]);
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
    const steps = await hostDown(thisMachine(), deps, { dryRun: true });
    expect(steps.map(describeStep)).toEqual([
      "keep image localhost/hq/factory-base:1",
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
    await hostConverge(thisMachine(), {
      ...deps,
      root: REPO_ROOT,
      probeTcp: async () => false,
    });
    const host = calls.filter((c) => c.stage === hostStage).map((c) => c.op);
    expect(host).toEqual(["open", "export", "refresh", "preview", "up"]);
    // The stack is applied before the machine is converged.
    const upAt = calls.findIndex((c) => c.stage === hostStage && c.op === "up");
    const convergeAt = calls.findIndex((c) => c.stage === "machine");
    expect(upAt).toBeGreaterThanOrEqual(0);
    expect(convergeAt).toBeGreaterThan(upAt);
    expect(scripts.length).toBeGreaterThan(0);
  });

  it("removes the images' stage and leaves the images on the machine", async () => {
    const t = stageDeps({ [imagesStage]: images });
    const steps = await removeImages(thisMachine(), t.deps);
    expect(steps.map(describeStep)).toEqual([
      "keep image localhost/hq/factory-base:1",
    ]);
    expect(t.calls.map((c) => c.op)).toEqual(["open", "export", "destroy"]);
  });
});
