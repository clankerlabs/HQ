import { planContainer, planPod } from "../../src/plan.js";
import { podPaths } from "../../src/container/layout.js";
import {
  envFileNames,
  renderManagementEnvFile,
  renderNetEnvFile,
  renderRedisEnvFile,
  renderS3EnvFile,
} from "../../src/container/env.js";
import { podEgress } from "../../src/container/egress.js";
import {
  buildContainerModel,
  buildPodModel,
  type PodModelInput,
} from "../../src/pod/build.js";
import type { PodContainer } from "../../src/pod/model.js";
import { byteSize, composeDocument } from "../../src/runtime/compose/render.js";
import {
  acmeHost,
  memberFile,
  podRead,
  type PodEntry,
  type PodReadOptions,
} from "../helpers/pod-read.js";
import { loadInput } from "../container/helpers.js";

/**
 * The portable pod model, read as a runtime would read it: who owns the network namespace,
 * what joins it, which secrets are references, what is routed, and what a dev container is.
 * The compose goldens (`test/fixtures/golden/*.compose.yml`) prove the compose renderer says
 * all of it; this suite proves the model holds it without saying it in Compose's terms.
 */
function onePod(): PodModelInput {
  return podInput([{ slug: "acme/hello", text: memberFile(3000, "web") }], {
    pod: { default: "acme/hello" },
  });
}

/** A pod of `entries`, every member's reserved names `FACTORY_USER` (what its `compose.env` holds). */
function podInput(
  entries: PodEntry[],
  opts: PodReadOptions = {},
): PodModelInput {
  const read = podRead(entries, opts);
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

const byName = (cs: PodContainer[], name: string) => {
  const c = cs.find((x) => x.name === name);
  if (!c) throw new Error(`no container ${name}`);
  return c;
};

describe("the pod model", () => {
  it("a pod: net owns the namespace, the member joins it and waits for net to be healthy", () => {
    const input = onePod();
    const model = buildPodModel(input);
    expect(model.kind).toBe("pod");
    expect(model.name).toBe(input.pod.project);
    expect(model.containers.map((c) => [c.name, c.role])).toEqual([
      ["net", "net"],
      [input.pod.members[0]!.service, "member"],
    ]);
    const net = byName(model.containers, "net");
    expect(net.network).toEqual({
      mode: "own",
      attach: [{ network: "front" }],
    });
    expect(net.health?.command).toContain("front-door.applied");
    const member = byName(model.containers, input.pod.members[0]!.service);
    expect(member.network).toEqual({ mode: "join", owner: "net" });
    expect(member.dependsOn).toEqual([{ name: "net", until: "healthy" }]);
    // What a dev container is, beyond how it runs.
    expect(member.dev).toMatchObject({
      slug: "acme/hello",
      ports: [3000],
      sshPort: input.pod.members[0]!.sshPort,
      postgres: false,
    });
    expect(member.dev!.hooks).toEqual(input.members[0]!.manifest.hooks);
    // The front network is the one the host's front door joins.
    expect(model.networks).toEqual([
      { key: "front", ingress: true, internal: false },
    ]);
    expect(model.volumes).toEqual(input.pod.volumes);
  });

  it("routes are hostname, port and who may reach it, per dev container", () => {
    const input = onePod();
    const model = buildPodModel(input);
    const svc = input.pod.members[0]!.service;
    expect(model.routes).toEqual([
      {
        container: svc,
        name: "web",
        port: 3000,
        hostname: input.pod.members[0]!.plan.hostname,
        match: { kind: "apex" },
        // The fixture's port opts out of the sign-in (`auth: none`).
        auth: "none",
      },
    ]);
  });

  it("a secret is a reference or a file, never a value; a single container's reserved set is references", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const model = buildContainerModel({
      plan,
      manifest: input.manifest,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_USER", "FACTORY_BROKER_SECRET"],
    });
    const app = byName(model.containers, "app");
    expect(app.env.FACTORY_BROKER_SECRET).toEqual({
      secret: "FACTORY_BROKER_SECRET",
    });
    // The compose renderer says a reference its own way.
    const doc = composeDocument(model) as {
      services: Record<string, { environment: Record<string, string> }>;
    };
    expect(doc.services.app!.environment.FACTORY_BROKER_SECRET).toBe(
      "${FACTORY_BROKER_SECRET:-}",
    );
    // A pod member's secrets are its env files.
    const pod = buildPodModel(onePod());
    const member = pod.containers.find((c) => c.role === "member")!;
    expect(member.envFiles).toEqual([
      {
        path: onePod().members[0]!.paths.composeEnv,
        names: ["FACTORY_USER"],
      },
    ]);
    expect(Object.values(member.env).every((v) => typeof v === "string")).toBe(
      true,
    );
  });

  it("a literal `$` stays literal in compose; a sidecar the renderer cannot say is refused", () => {
    const model = buildPodModel(onePod());
    const net = byName(model.containers, "net");
    const withDollar = {
      ...model,
      containers: [
        { ...net, env: { ...net.env, PRICE: "$5" } },
        ...model.containers.slice(1),
      ],
    };
    const doc = composeDocument(withDollar) as {
      services: Record<string, { environment: Record<string, string> }>;
    };
    expect(doc.services.net!.environment.PRICE).toBe("$$5");
    const odd = {
      ...model,
      containers: [
        ...model.containers,
        {
          ...net,
          name: "odd",
          role: "cache" as const,
          health: undefined,
          devices: ["/dev/net/tun"],
        },
      ],
    };
    expect(() => composeDocument(odd)).toThrow(
      "compose: the cache container `odd` carries",
    );
  });

  it("every env file names what it holds, the same names the engine writes into it", () => {
    const withServices = memberFile(
      3000,
      "web",
      {},
      {
        egress: { proxy: { enabled: true } },
        services: {
          redis: {
            exports: { url: "REDIS_URL", restToken: "REDIS_REST_TOKEN" },
          },
          s3: {
            buckets: ["uploads"],
            exports: { endpoint: "S3_ENDPOINT", secretAccessKey: "S3_SECRET" },
          },
        },
      },
    );
    const input = podInput([{ slug: "acme/hello", text: withServices }]);
    const egress = podEgress(
      input.pod.project,
      input.members.map((m) => m.manifest),
    );
    expect(egress).toBeDefined();
    const netEnvNames = envFileNames(renderNetEnvFile("alice", egress));
    expect(netEnvNames).toEqual(
      expect.arrayContaining(["FACTORY_USER", "FACTORY_EGRESS_PROXY_IP"]),
    );
    const model = buildPodModel({ ...input, egress, netEnvNames });
    const svc = input.pod.members[0]!.service;
    const mp = input.members[0]!.paths;
    const files = Object.fromEntries(
      model.containers.map((c) => [c.name, c.envFiles]),
    );
    const s3Names = envFileNames(renderS3EnvFile("secret"));
    expect(files).toEqual({
      net: [{ path: input.paths.netEnv, names: netEnvNames }],
      [svc]: [{ path: mp.composeEnv, names: ["FACTORY_USER"] }],
      [`${svc}-redis`]: [],
      [`${svc}-redis-rest`]: [
        { path: mp.redisEnv, names: envFileNames(renderRedisEnvFile("t")) },
      ],
      [`${svc}-s3`]: [{ path: mp.s3Env, names: s3Names }],
      [`${svc}-s3-init`]: [{ path: mp.s3Env, names: s3Names }],
      egress: [
        {
          path: input.paths.egress.managementEnv,
          names: envFileNames(renderManagementEnvFile("k".repeat(16))),
        },
      ],
    });
    // Not one file is a bare path: a runtime that cannot mount it knows what to make a secret of.
    for (const f of Object.values(files).flat())
      expect(f.names.length).toBeGreaterThan(0);
    // The reader sees every name of a file the engine renders, and nothing of its comments.
    expect(envFileNames("# FACTORY_X=1\nA='1'\nB_2=\"x=y\"\n")).toEqual([
      "A",
      "B_2",
    ]);
  });

  it("the inner-Docker need is in the model whether or not the host can answer it", async () => {
    const input = await loadInput("engineer", "alice");
    const manifest = {
      ...input.manifest,
      features: { ...input.manifest.features, innerDocker: true },
    };
    const plan = planContainer(manifest, input.spec, "alice", input.zone);
    const reservedNames = ["FACTORY_USER"];
    const containerDir = "/opt/factory/containers/dev-alice";
    // Wanted, and the host has no sandboxing runtime: the need stays, nothing answers it.
    const without = buildContainerModel({
      plan,
      manifest,
      containerDir,
      reservedNames,
    });
    const app = byName(without.containers, "app");
    expect(app.dev!.innerDocker).toBe(true);
    expect(app.innerDocker).toBeUndefined();
    const doc = composeDocument(without) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(doc.services.app!.runtime).toBeUndefined();
    // Wanted, and the host was probed to have one.
    const answered = byName(
      buildContainerModel({
        plan,
        manifest,
        containerDir,
        reservedNames,
        runtime: "sysbox-runc",
      }).containers,
      "app",
    );
    expect(answered.dev!.innerDocker).toBe(true);
    expect(answered.innerDocker).toEqual({ runtime: "sysbox-runc" });
    // Not wanted; and `net` is no dev container at all.
    expect(
      byName(buildPodModel(onePod()).containers, "net").dev,
    ).toBeUndefined();
    const plain = buildPodModel(onePod()).containers.find(
      (c) => c.role === "member",
    )!;
    expect(plain.dev!.innerDocker).toBe(false);
    // A member of the shared namespace that asks for it: the need is kept, no runtime answers it.
    const dind = podInput([
      {
        slug: "acme/lab",
        text: memberFile(3000, "web", {
          features: {
            "ghcr.io/devcontainers/features/docker-in-docker:2": {},
          },
        }),
      },
    ]);
    const member = buildPodModel(dind).containers.find(
      (c) => c.role === "member",
    )!;
    expect(member.dev!.innerDocker).toBe(true);
    expect(member.innerDocker).toBeUndefined();
  });

  it("memory is a number of MiB in the model; compose writes it in the largest exact unit", () => {
    const limited = (memory: string) =>
      buildPodModel(
        podInput([{ slug: "acme/hello", text: memberFile(3000, "web") }], {
          pod: { limits: { memory } },
        }),
      );
    for (const [memory, mib, compose] of [
      ["3g", 3072, "3g"],
      ["1536m", 1536, "1536m"],
      ["2048m", 2048, "2g"],
    ] as const) {
      const model = limited(memory);
      const member = model.containers.find((c) => c.role === "member")!;
      expect(member.limits.memoryMib).toBe(mib);
      const doc = composeDocument(model) as {
        services: Record<string, Record<string, unknown>>;
      };
      expect(doc.services[member.name]!.mem_limit).toBe(compose);
      expect(doc.services[member.name]!.memswap_limit).toBe(compose);
    }
    const net = byName(limited("3g").containers, "net");
    expect(net.limits.memoryMib).toBe(256);
    expect(byteSize(256)).toBe("256m");
    expect(byteSize(1024)).toBe("1g");
    expect(() => byteSize(0)).toThrow("not a memory size");
    expect(() => byteSize(1.5)).toThrow("not a memory size");
  });
});
