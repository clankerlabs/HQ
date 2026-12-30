import { planPod } from "../src/plan.js";
import { podPaths } from "../src/container/layout.js";
import { podStageSecrets } from "../src/container/lifecycle.js";
import { FRONT_LABEL } from "../src/container/front-network.js";
import { readHostFiles } from "../src/host/files.js";
import { buildPodModel, type PodModelInput } from "../src/pod/build.js";
import type { PodModel } from "../src/pod/model.js";
import { buildHostProgram } from "../src/program.js";
import {
  assertRuntimeRunnable,
  composeHostFacts,
  podStageName,
} from "../src/runtime/compose/host-spec.js";
import { capabilityNames } from "../src/runtime/compose/host.js";
import { composeHostNames } from "../src/runtime/compose/names.js";
import {
  containerEnv,
  declarePod,
  parseEnvFile,
} from "../src/runtime/compose/program.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";
import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.js";
import { freshSpec, REPO_ROOT, TEST_SECRETS } from "./helpers/specs.js";

/**
 * THE COMPOSE RUNTIME AS STAGE RESOURCES: the host's own resources (Traefik, its network and its file) in
 * the host's stack, and a pod as the resources of its own stage, both under Pulumi's mocks. What a
 * reader of a preview looks for is a NAME, so every check here is by the Docker name.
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
    state: { backend: "file" },
    ...over,
  } as HostSpecInput);

function onePod(): PodModelInput {
  const read = podRead(
    [{ slug: "acme/hello", text: memberFile(3000, "web") }],
    {
      pod: { default: "acme/hello" },
    },
  );
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  const paths = podPaths(spec, pod.project);
  return {
    pod,
    paths,
    netEnvNames: ["FACTORY_USER"],
    members: pod.members.map((m) => {
      const r = read.repos.find((x) => x.slug === m.slug)!;
      if (r.kind !== "container" || r.devcontainer.status !== "resolved")
        throw new Error(`fixture member ${m.slug} did not resolve`);
      return {
        member: m,
        manifest: r.devcontainer.manifest,
        paths: paths.member(m.service),
        reservedNames: ["FACTORY_USER"],
      };
    }),
  };
}

beforeAll(() => installMocks());

describe("the host's stack on a machine the engine does not own", () => {
  const files = readHostFiles(REPO_ROOT);
  const run = async (spec = thisMachine()) =>
    (
      await runProgram(
        buildHostProgram({
          spec,
          secrets: TEST_SECRETS,
          zoneIds: {},
          ...(composeHostNames(spec).length
            ? { composeHost: composeHostFacts(spec, files) }
            : {}),
        }),
      )
    ).run;

  it("declares Traefik, its network and its file under the names the layout owns", async () => {
    const r = await run();
    for (const name of composeHostNames(thisMachine()))
      expect(r.byName(name)).toBeDefined();
    expect(r.byName("traefik").type).toBe("docker:index/container:Container");
    expect(r.byName("traefik-public").type).toBe(
      "docker:index/network:Network",
    );
    expect(r.byName("traefik.yml").type).toBe("command:local:Command");
    expect(r.resources.some((x) => x.name === "gateway-service")).toBe(false);
  });

  it("publishes Traefik on the loopback alone, on the port the spec names", async () => {
    const ports = async (spec = thisMachine()) =>
      (await run(spec)).byName("traefik").inputs.ports;
    expect(await ports()).toEqual([
      { internal: 80, external: 80, ip: "127.0.0.1" },
    ]);
    expect(
      await ports(
        thisMachine({
          transport: { provider: "local", local: { port: 8080 } },
        }),
      ),
    ).toEqual([{ internal: 80, external: 8080, ip: "127.0.0.1" }]);
  });

  it("runs Traefik hardened, from the file the host's folder holds, and re-runs on a new file", async () => {
    const r = await run();
    const t = r.byName("traefik").inputs as Record<string, unknown>;
    expect(t.capabilities).toEqual({
      drops: ["ALL"],
      adds: ["CAP_NET_BIND_SERVICE"],
    });
    expect(t.securityOpts).toEqual(["no-new-privileges:true"]);
    expect(t.readOnly).toBe(true);
    const facts = composeHostFacts(thisMachine(), files);
    expect(t.volumes).toContainEqual(
      expect.objectContaining({
        hostPath: `${facts.hostDir}/traefik.yml`,
        containerPath: "/etc/traefik/traefik.yml",
        readOnly: true,
      }),
    );
    const yml = r.byName("traefik.yml").inputs as Record<string, unknown>;
    expect(yml.stdin).toBe(facts.traefikYml);
    expect(String(yml.create)).toContain('"$DIR/traefik.yml"');
  });

  it("stops the gateway's service when the stage goes, where the host runs one", async () => {
    // The schema wants a zone for the gateway's name; the program reads the block alone.
    const spec = {
      ...thisMachine(),
      gateway: { host: "gw.local.example", imageTag: "v1" },
    } as HostSpec;
    expect(composeHostNames(spec)).toContain("gateway-service");
    const r = await run(spec);
    expect(String(r.byName("gateway-service").inputs.delete)).toContain(
      "docker compose -p gateway down",
    );
  });

  it("reads no engine file in the stage's process: the runner passes the host's facts", async () => {
    await expect(
      runProgram(
        buildHostProgram({
          spec: thisMachine(),
          secrets: TEST_SECRETS,
          zoneIds: {},
        }),
      ),
    ).rejects.toThrow(/passed no host facts/);
  });

  it("publishes Traefik only where the machine says: a machine that names no address is refused", () => {
    // A server's machine names no bind (its converge publishes Traefik); the facts are never 0.0.0.0.
    expect(() => composeHostFacts(freshSpec(), files)).toThrow(
      /names no address for Traefik's port/,
    );
  });

  it("refuses `runAs: root` unless this process is root: nothing of a stage runs under sudo", () => {
    const root = thisMachine({
      transport: { provider: "local", local: { runAs: "root" } },
    });
    expect(() => assertRuntimeRunnable(root, 1000)).toThrow(
      /`transport\.local\.runAs: root` .* \(uid 1000\), which cannot use the Docker socket or write \/opt\/factory: run hq as root, or give this user Docker access/,
    );
    expect(() => assertRuntimeRunnable(root, 0)).not.toThrow();
    expect(() => assertRuntimeRunnable(thisMachine(), 1000)).not.toThrow();
    // A server's runtime is not declared as stage resources: its scripts keep their sudo.
    expect(() => assertRuntimeRunnable(freshSpec(), 1000)).not.toThrow();
  });

  it("declares nothing of the runtime for a server: its converge still runs Traefik", async () => {
    const r = await run(freshSpec());
    expect(r.resources.some((x) => x.type.startsWith("docker:"))).toBe(false);
    expect(composeHostNames(freshSpec())).toEqual([]);
  });
});

describe("a pod's stage", () => {
  const model = buildPodModel(onePod());
  const member = model.containers.find((c) => c.role === "member")!;
  const secrets = Object.fromEntries(
    model.containers
      .flatMap((c) => c.envFiles)
      .map((f) => [`file:${f.path}`, "TOKEN='s3cr$t'\nPLAIN=one\n"]),
  );
  const pod = async (over: Partial<Parameters<typeof declarePod>[0]> = {}) => {
    let declared!: ReturnType<typeof declarePod>;
    const { run } = await runProgram(async () => {
      declared = declarePod(
        {
          host: "local",
          model,
          keepVolumes: true,
          traefik: "traefik",
          ...over,
        },
        secrets,
      );
      return {};
    });
    return { declared, run };
  };

  it("is the stage <host>-<pod>", () => {
    expect(podStageName("local", model.name)).toBe(`local-${model.name}`);
  });

  it("gives a container the memory folders, shared memory and limits its file asks for", async () => {
    const asked: PodModel = {
      ...model,
      containers: model.containers.map((c) =>
        c.name === member.name
          ? {
              ...c,
              tmpfs: ["/scratch", "/run/lock:size=64m"],
              shmMib: 256,
              ulimits: { nofile: { soft: 1024, hard: 4096 } },
            }
          : c,
      ),
    };
    const { run } = await pod({ model: asked });
    const made = run.byName(`${model.name}-${member.name}-1`).inputs;
    expect(made.tmpfs).toEqual({ "/scratch": "", "/run/lock": "size=64m" });
    expect(made.shmSize).toBe(256);
    expect(made.ulimits).toEqual([{ name: "nofile", soft: 1024, hard: 4096 }]);
  });

  it("names every container, network and volume the way the compose project did", async () => {
    const { declared, run } = await pod();
    expect(declared.containers).toEqual(
      model.containers.map((c) => `${model.name}-${c.name}-1`),
    );
    expect(declared.volumes).toEqual(
      model.volumes.map((v) => `${model.name}_${v}`),
    );
    for (const name of [
      ...declared.containers,
      ...declared.networks,
      ...declared.volumes,
    ])
      expect((run.byName(name).inputs as { name: string }).name).toBe(name);
    const front = model.networks.find((n) => n.ingress)!;
    const frontName = `${model.name}-front`;
    expect(declared.networks).toContain(frontName);
    expect(run.byName(frontName).inputs.labels).toContainEqual({
      label: FRONT_LABEL,
      value: "1",
    });
    expect(front).toBeDefined();
    expect(run.byName(`${frontName}-traefik`).type).toBe(
      "command:local:Command",
    );
  });

  it("keeps the volumes when the stage goes, unless the pod says otherwise", async () => {
    const kept = (await pod()).run;
    for (const v of model.volumes)
      expect(kept.byName(`${model.name}_${v}`).retainOnDelete).toBe(true);
    const dropped = (await pod({ keepVolumes: false })).run;
    for (const v of model.volumes)
      expect(dropped.byName(`${model.name}_${v}`).retainOnDelete).toBe(false);
  });

  it("declares the host's cache volumes the pod shares, with their labels, and never lets the stage's removal delete one", async () => {
    const shared = {
      ...model,
      shared: [
        {
          key: "hello-cache-pnpm",
          name: "hq-cache-hello-pnpm-amd64-0123456789abcdef",
          labels: { "net.clanker.factory/cache": "1" },
        },
      ],
      containers: model.containers.map((c) =>
        c.role === "member"
          ? {
              ...c,
              mounts: [
                ...c.mounts,
                {
                  source: { volume: "hello-cache-pnpm" },
                  target: "/var/cache/hq/pnpm",
                },
              ],
            }
          : c,
      ),
    };
    // Even where the pod's own volumes go with it (a purge), the shared one stays on the machine.
    const { run } = await runProgram(async () => {
      declarePod(
        {
          host: "local",
          model: shared,
          keepVolumes: false,
          traefik: "traefik",
        },
        secrets,
      );
      return {};
    });
    const vol = run.byName("hq-cache-hello-pnpm-amd64-0123456789abcdef");
    expect(vol.type).toBe("docker:index/volume:Volume");
    expect(vol.retainOnDelete).toBe(true);
    expect(vol.inputs.labels).toEqual([
      { label: "net.clanker.factory/cache", value: "1" },
    ]);
    const m = run.byName(`${model.name}-${member.name}-1`).inputs;
    expect(m.volumes).toContainEqual(
      expect.objectContaining({
        volumeName: "hq-cache-hello-pnpm-amd64-0123456789abcdef",
        containerPath: "/var/cache/hq/pnpm",
      }),
    );
  });

  it("declares the volumes alone for a teardown's last apply", async () => {
    const { declared, run } = await pod({ only: "volumes" });
    expect(declared.containers).toEqual([]);
    // (A Command of an earlier run in this file may still be settling: only Docker resources count.)
    expect(
      run.resources
        .filter((r) => r.type.startsWith("docker:"))
        .map((r) => r.type),
    ).toEqual(model.volumes.map(() => "docker:index/volume:Volume"));
  });

  it("runs a joined container in its owner's namespace, by the owner's id: a new owner makes it anew", async () => {
    const { run } = await pod();
    const joined = run.byName(`${model.name}-${member.name}-1`).inputs;
    expect(joined.networkMode).toBe(`container:${model.name}-net-1-id`);
    expect(joined.networksAdvanced).toBeUndefined();
  });

  it("says capabilities and devices the way Docker reads them back, so a refresh changes nothing", async () => {
    const { run } = await pod();
    const c = run.byName(`${model.name}-net-1`).inputs as {
      capabilities?: { adds: string[]; drops?: string[] };
      devices?: { permissions: string }[];
    };
    expect(c.capabilities!.adds).toEqual([...c.capabilities!.adds].sort());
    for (const cap of c.capabilities!.adds)
      expect(cap).toMatch(/^CAP_[A-Z_]+$/);
    expect(c.capabilities!.drops).toEqual(["ALL"]);
    for (const d of c.devices ?? []) expect(d.permissions).toBe("rwm");
    expect(
      capabilityNames(["net_admin", "CAP_CHOWN", "NET_ADMIN", "ALL"]),
    ).toEqual(["ALL", "CAP_CHOWN", "CAP_NET_ADMIN"]);
  });

  it("caps processes with a command, as the provider has no field for it", async () => {
    const { run } = await pod();
    const pids = run.byName(`${model.name}-net-1-pids`).inputs as {
      create: string;
      environment: Record<string, string>;
    };
    expect(pids.create).toContain("docker update --pids-limit");
    expect(pids.environment.CONTAINER).toBe(`${model.name}-net-1`);
  });

  it("pulls a registry image again when its digest moves, and never pulls one built on the machine", async () => {
    const { run } = await pod();
    const remote = run.resources.filter(
      (r) => r.type === "docker:index/remoteImage:RemoteImage",
    );
    const pulled = model.containers.filter((c) => c.pull !== "never");
    expect(pulled.length).toBeGreaterThan(0);
    expect(remote.map((r) => r.inputs.name).sort()).toEqual(
      [...new Set(pulled.map((c) => c.image))].sort(),
    );
    for (const r of remote)
      expect(r.inputs.pullTriggers).toEqual([
        `sha256:digest-of(${String(r.inputs.name)})`,
      ]);
    const built: PodModel = {
      ...model,
      containers: model.containers.map((c) => ({ ...c, pull: "never" })),
    };
    const local = (
      await runProgram(async () => {
        declarePod({ host: "local", model: built, keepVolumes: true }, secrets);
        return {};
      })
    ).run;
    expect(
      local.resources.some(
        (r) => r.type === "docker:index/remoteImage:RemoteImage",
      ),
    ).toBe(false);
    // By its id, read at every preview: the same name built again is a new container.
    expect(local.byName(`${model.name}-net-1`).inputs.image).toBe(
      `sha256:id-of(${built.containers.find((c) => c.role === "net")!.image})`,
    );
  });

  it("gives the machine's name to the container that dials a proxy on the machine's loopback", async () => {
    const { run } = await pod({
      model: {
        ...model,
        containers: model.containers.map((c) =>
          c.role === "net" ? { ...c, machineName: "host.docker.internal" } : c,
        ),
      },
    });
    const net = run.byName(`${model.name}-net-1`).inputs;
    expect(net.hosts).toEqual([
      { host: "host.docker.internal", ip: "host-gateway" },
    ]);
    expect(
      run.byName(`${model.name}-${member.name}-1`).inputs.hosts,
    ).toBeUndefined();
  });

  it("the stage is given the text of the machine's env file under the path the container reads", () => {
    expect(
      podStageSecrets([{ name: "FACTORY_USER", value: "me" }], {
        env: "HTTPS_PROXY='http://p:1'\n",
        paths: { env: "/opt/hq/egress/env" },
      }),
    ).toEqual({
      FACTORY_USER: "me",
      "file:/opt/hq/egress/env": "HTTPS_PROXY='http://p:1'\n",
    });
    expect(podStageSecrets([], undefined)).toEqual({});
  });

  it("reads an env file's contents from the stage's secrets, and makes the environment a secret", async () => {
    expect(containerEnv(member, secrets).secret).toBe(true);
    expect(containerEnv(member, secrets).envs).toEqual(
      expect.arrayContaining(["TOKEN=s3cr$t", "PLAIN=one"]),
    );
    expect(() => containerEnv(member, {})).toThrow(/given no contents/);
  });

  it("what joined a namespace is found on loopback by the names its owner carries, and runs as its own user and folder", async () => {
    const { run } = await pod({
      model: {
        ...model,
        containers: model.containers.map((c) =>
          c.name === "net"
            ? { ...c, loopbackNames: ["db"] }
            : { ...c, user: "999", workdir: "/srv" },
        ),
      },
    });
    expect(run.byName(`${model.name}-net-1`).inputs.hosts).toContainEqual({
      host: "db",
      ip: "127.0.0.1",
    });
    expect(run.byName(`${model.name}-${member.name}-1`).inputs).toMatchObject({
      user: "999",
      workingDir: "/srv",
    });
  });

  it("a secret reference is resolved by name; a literal stays literal", () => {
    const c = {
      name: "app",
      envFiles: [],
      env: { A: "$literal", B: { secret: "BROKER" } },
    } as Parameters<typeof containerEnv>[0];
    expect(containerEnv(c, { BROKER: "x" })).toEqual({
      envs: ["A=$literal", "B=x"],
      secret: true,
    });
    expect(containerEnv({ ...c, env: { A: "1" } } as typeof c, {}).secret).toBe(
      false,
    );
    // A reference with no value is refused, never an empty variable.
    expect(() => containerEnv(c, {})).toThrow(
      /the app container's B is the secret BROKER, and the stage was given no value for it/,
    );
  });
});

describe("the env-file grammar", () => {
  it("reads what the compose env files hold", () => {
    expect(
      parseEnvFile('# c\nA=1\nB=\'a$b "c"\'\nC="x$$y \\"q\\" \\\\"\n\nbad\nD='),
    ).toEqual([
      ["A", "1"],
      ["B", 'a$b "c"'],
      ["C", 'x$y "q" \\'],
      ["D", ""],
    ]);
  });
});
