import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { assertParts } from "@clankerlabs/common/testing";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { planPod } from "../src/plan/plan.ts";
import { podPaths } from "../src/container/layout.ts";
import { podStageSecrets } from "../src/container/secrets.ts";
import { FRONT_LABEL } from "../src/container/front-network.ts";
import { readHostFiles } from "../src/host/files.ts";
import { buildPodModel, type PodModelInput } from "../src/pod/build.ts";
import type { PodModel } from "../src/pod/model.ts";
import { buildHostProgram } from "../src/host/program.ts";
import {
  assertRuntimeRunnable,
  composeHostFacts,
  podStageName,
} from "../src/runtime/compose/host-spec.ts";
import { capabilityNames } from "../src/runtime/compose/host.ts";
import { composeHostNames } from "../src/runtime/compose/names.ts";
import {
  containerEnv,
  declarePod,
  parseEnvFile,
} from "../src/runtime/compose/program.ts";
import { type HostSpec } from "../src/schema/host.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.ts";
import {
  freshSpec,
  REPO_ROOT,
  TEST_SECRETS,
  localHost,
} from "./helpers/specs.ts";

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

before(() => installMocks());

describe("the host's stack on a machine the engine does not own", () => {
  const files = readHostFiles(REPO_ROOT);
  const run = async (spec = localHost()) =>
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
    for (const name of composeHostNames(localHost()))
      assert.notEqual(r.byName(name), undefined);
    assert.equal(r.byName("traefik").type, "docker:index/container:Container");
    assert.equal(
      r.byName("traefik-public").type,
      "docker:index/network:Network",
    );
    assert.equal(r.byName("traefik.yml").type, "command:local:Command");
    assert.equal(
      r.resources.some((x) => x.name === "gateway-service"),
      false,
    );
  });

  it("publishes Traefik on the loopback alone, on the port the spec names", async () => {
    const ports = async (spec = localHost()) =>
      (await run(spec)).byName("traefik").inputs.ports;
    assert.deepEqual(await ports(), [
      { internal: 80, external: 80, ip: "127.0.0.1" },
    ]);
    assert.deepEqual(
      await ports(
        localHost({
          transport: { provider: "local", local: { port: 8080 } },
        }),
      ),
      [{ internal: 80, external: 8080, ip: "127.0.0.1" }],
    );
  });

  it("runs Traefik hardened, from the file the host's folder holds, and re-runs on a new file", async () => {
    const r = await run();
    const t = r.byName("traefik").inputs as Record<string, unknown>;
    assert.deepEqual(t.capabilities, {
      drops: ["ALL"],
      adds: ["CAP_NET_BIND_SERVICE"],
    });
    assert.deepEqual(t.securityOpts, ["no-new-privileges:true"]);
    assert.equal(t.readOnly, true);
    const facts = composeHostFacts(localHost(), files);
    assert.ok(
      (t.volumes as Record<string, unknown>[]).some((v) => {
        const wanted: Record<string, unknown> = {
          hostPath: `${facts.hostDir}/traefik.yml`,
          containerPath: "/etc/traefik/traefik.yml",
          readOnly: true,
        };
        return Object.keys(wanted).every((k) => v[k] === wanted[k]);
      }),
    );
    const yml = r.byName("traefik.yml").inputs as Record<string, unknown>;
    assert.equal(yml.stdin, facts.traefikYml);
    assert.ok(String(yml.create).includes('"$DIR/traefik.yml"'));
  });

  it("stops the gateway's service when the stage goes, where the host runs one", async () => {
    // The schema wants a zone for the gateway's name; the program reads the block alone.
    const spec = {
      ...localHost(),
      gateway: { host: "gw.local.example", imageTag: "v1" },
    } as HostSpec;
    assert.ok(composeHostNames(spec).includes("gateway-service"));
    const r = await run(spec);
    assert.ok(
      String(r.byName("gateway-service").inputs.delete).includes(
        "docker compose -p gateway down",
      ),
    );
  });

  it("reads no engine file in the stage's process: the runner passes the host's facts", async () => {
    await assert.rejects(
      runProgram(
        buildHostProgram({
          spec: localHost(),
          secrets: TEST_SECRETS,
          zoneIds: {},
        }),
      ),
      { message: /passed no host facts/ },
    );
  });

  it("publishes Traefik only where the machine says: a machine that names no address is refused", () => {
    // A server's machine names no bind (its converge publishes Traefik); the facts are never 0.0.0.0.
    assert.throws(() => composeHostFacts(freshSpec(), files), {
      message: /names no address for Traefik's port/,
    });
  });

  it("refuses `runAs: root` unless this process is root: nothing of a stage runs under sudo", () => {
    const root = localHost({
      transport: { provider: "local", local: { runAs: "root" } },
    });
    assert.throws(() => assertRuntimeRunnable(root, 1000), {
      message:
        /`transport\.local\.runAs: root` .* \(uid 1000\), which cannot use the Docker socket or write \/opt\/factory: run hq as root, or give this user Docker access/,
    });
    assert.doesNotThrow(() => assertRuntimeRunnable(root, 0));
    assert.doesNotThrow(() => assertRuntimeRunnable(localHost(), 1000));
    // A server's runtime is not declared as stage resources: its scripts keep their sudo.
    assert.doesNotThrow(() => assertRuntimeRunnable(freshSpec(), 1000));
  });

  it("declares nothing of the runtime for a server: its converge still runs Traefik", async () => {
    const r = await run(freshSpec());
    assert.equal(
      r.resources.some((x) => x.type.startsWith("docker:")),
      false,
    );
    assert.deepEqual(composeHostNames(freshSpec()), []);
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
    assert.equal(podStageName("local", model.name), `local-${model.name}`);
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
    assert.deepEqual(made.tmpfs, { "/scratch": "", "/run/lock": "size=64m" });
    assert.equal(made.shmSize, 256);
    assert.deepEqual(made.ulimits, [
      { name: "nofile", soft: 1024, hard: 4096 },
    ]);
  });

  it("names every container, network and volume the way the compose project did", async () => {
    const { declared, run } = await pod();
    assert.deepEqual(
      declared.containers,
      model.containers.map((c) => `${model.name}-${c.name}-1`),
    );
    assert.deepEqual(
      declared.volumes,
      model.volumes.map((v) => `${model.name}_${v}`),
    );
    for (const name of [
      ...declared.containers,
      ...declared.networks,
      ...declared.volumes,
    ])
      assert.equal((run.byName(name).inputs as { name: string }).name, name);
    const front = model.networks.find((n) => n.ingress)!;
    const frontName = `${model.name}-front`;
    assert.ok(declared.networks.includes(frontName));
    assert.ok(
      (run.byName(frontName).inputs.labels as unknown[]).some((x) =>
        isDeepStrictEqual(x, {
          label: FRONT_LABEL,
          value: "1",
        }),
      ),
    );
    assert.notEqual(front, undefined);
    assert.equal(
      run.byName(`${frontName}-traefik`).type,
      "command:local:Command",
    );
  });

  it("keeps the volumes when the stage goes, unless the pod says otherwise", async () => {
    const kept = (await pod()).run;
    for (const v of model.volumes)
      assert.equal(kept.byName(`${model.name}_${v}`).retainOnDelete, true);
    const dropped = (await pod({ keepVolumes: false })).run;
    for (const v of model.volumes)
      assert.equal(dropped.byName(`${model.name}_${v}`).retainOnDelete, false);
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
    assert.equal(vol.type, "docker:index/volume:Volume");
    assert.equal(vol.retainOnDelete, true);
    assert.deepEqual(vol.inputs.labels, [
      { label: "net.clanker.factory/cache", value: "1" },
    ]);
    const m = run.byName(`${model.name}-${member.name}-1`).inputs;
    assert.ok(
      (m.volumes as Record<string, unknown>[]).some((v) => {
        const wanted: Record<string, unknown> = {
          volumeName: "hq-cache-hello-pnpm-amd64-0123456789abcdef",
          containerPath: "/var/cache/hq/pnpm",
        };
        return Object.keys(wanted).every((k) => v[k] === wanted[k]);
      }),
    );
  });

  it("declares the volumes alone for a teardown's last apply", async () => {
    const { declared, run } = await pod({ only: "volumes" });
    assert.deepEqual(declared.containers, []);
    // (A Command of an earlier run in this file may still be settling: only Docker resources count.)
    assert.deepEqual(
      run.resources
        .filter((r) => r.type.startsWith("docker:"))
        .map((r) => r.type),
      model.volumes.map(() => "docker:index/volume:Volume"),
    );
  });

  it("runs a joined container in its owner's namespace, by the owner's id: a new owner makes it anew", async () => {
    const { run } = await pod();
    const joined = run.byName(`${model.name}-${member.name}-1`).inputs;
    assert.equal(joined.networkMode, `container:${model.name}-net-1-id`);
    assert.equal(joined.networksAdvanced, undefined);
  });

  it("says capabilities and devices the way Docker reads them back, so a refresh changes nothing", async () => {
    const { run } = await pod();
    const c = run.byName(`${model.name}-net-1`).inputs as {
      capabilities?: { adds: string[]; drops?: string[] };
      devices?: { permissions: string }[];
    };
    assert.deepEqual(c.capabilities!.adds, [...c.capabilities!.adds].sort());
    for (const cap of c.capabilities!.adds) assert.match(cap, /^CAP_[A-Z_]+$/);
    assert.deepEqual(c.capabilities!.drops, ["ALL"]);
    for (const d of c.devices ?? []) assert.equal(d.permissions, "rwm");
    assert.deepEqual(
      capabilityNames(["net_admin", "CAP_CHOWN", "NET_ADMIN", "ALL"]),
      ["ALL", "CAP_CHOWN", "CAP_NET_ADMIN"],
    );
  });

  it("caps processes with a command, as the provider has no field for it", async () => {
    const { run } = await pod();
    const pids = run.byName(`${model.name}-net-1-pids`).inputs as {
      create: string;
      environment: Record<string, string>;
    };
    assert.ok(pids.create.includes("docker update --pids-limit"), pids.create);
    assert.equal(pids.environment.CONTAINER, `${model.name}-net-1`);
  });

  it("pulls a registry image again when its digest moves, and never pulls one built on the machine", async () => {
    const { run } = await pod();
    const remote = run.resources.filter(
      (r) => r.type === "docker:index/remoteImage:RemoteImage",
    );
    const pulled = model.containers.filter((c) => c.pull !== "never");
    assert.ok(pulled.length > 0);
    assert.deepEqual(
      remote.map((r) => r.inputs.name).sort(),
      [...new Set(pulled.map((c) => c.image))].sort(),
    );
    for (const r of remote)
      assert.deepEqual(r.inputs.pullTriggers, [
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
    assert.equal(
      local.resources.some(
        (r) => r.type === "docker:index/remoteImage:RemoteImage",
      ),
      false,
    );
    // By its id, read at every preview: the same name built again is a new container.
    assert.equal(
      local.byName(`${model.name}-net-1`).inputs.image,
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
    assert.deepEqual(net.hosts, [
      { host: "host.docker.internal", ip: "host-gateway" },
    ]);
    assert.equal(
      run.byName(`${model.name}-${member.name}-1`).inputs.hosts,
      undefined,
    );
  });

  it("the stage is given the text of the machine's env file under the path the container reads", () => {
    assert.deepEqual(
      podStageSecrets([{ name: "FACTORY_USER", value: "me" }], {
        env: "HTTPS_PROXY='http://p:1'\n",
        paths: { env: "/opt/hq/egress/env" },
      }),
      {
        FACTORY_USER: "me",
        "file:/opt/hq/egress/env": "HTTPS_PROXY='http://p:1'\n",
      },
    );
    assert.deepEqual(podStageSecrets([], undefined), {});
  });

  it("reads an env file's contents from the stage's secrets, and makes the environment a secret", async () => {
    assert.equal(containerEnv(member, secrets).secret, true);
    assert.deepEqual(
      ["TOKEN=s3cr$t", "PLAIN=one"].filter(
        (x) => !containerEnv(member, secrets).envs.includes(x),
      ),
      [],
    );
    assert.throws(() => containerEnv(member, {}), {
      message: /given no contents/,
    });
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
    assert.ok(
      (run.byName(`${model.name}-net-1`).inputs.hosts as unknown[]).some((x) =>
        isDeepStrictEqual(x, {
          host: "db",
          ip: "127.0.0.1",
        }),
      ),
    );
    assertParts(run.byName(`${model.name}-${member.name}-1`).inputs, {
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
    assert.deepEqual(containerEnv(c, { BROKER: "x" }), {
      envs: ["A=$literal", "B=x"],
      secret: true,
    });
    assert.equal(
      containerEnv({ ...c, env: { A: "1" } } as typeof c, {}).secret,
      false,
    );
    // A reference with no value is refused, never an empty variable.
    assert.throws(() => containerEnv(c, {}), {
      message:
        /the app container's B is the secret BROKER, and the stage was given no value for it/,
    });
  });
});

describe("the env-file grammar", () => {
  it("reads what the compose env files hold", () => {
    assert.deepEqual(
      parseEnvFile('# c\nA=1\nB=\'a$b "c"\'\nC="x$$y \\"q\\" \\\\"\n\nbad\nD='),
      [
        ["A", "1"],
        ["B", 'a$b "c"'],
        ["C", 'x$y "q" \\'],
        ["D", ""],
      ],
    );
  });
});
