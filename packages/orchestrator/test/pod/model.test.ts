import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { planContainer, planPod } from "../../src/plan/plan.ts";
import { podPaths } from "../../src/container/layout.ts";
import {
  envFileNames,
  renderManagementEnvFile,
  renderNetEnvFile,
  renderRedisEnvFile,
  renderS3EnvFile,
} from "../../src/container/env.ts";
import { podEgress } from "../../src/container/egress.ts";
import {
  buildContainerModel,
  buildPodModel,
  type PodModelInput,
} from "../../src/pod/build.ts";
import type { PodContainer } from "../../src/pod/model.ts";
import { byteSize, composeDocument } from "../../src/runtime/compose/render.ts";
import {
  acmeHost,
  memberFile,
  podRead,
  type PodEntry,
  type PodReadOptions,
} from "../helpers/pod-read.ts";
import { loadInput } from "../container/helpers.ts";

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
    assert.equal(model.kind, "pod");
    assert.equal(model.name, input.pod.project);
    assert.deepEqual(
      model.containers.map((c) => [c.name, c.role]),
      [
        ["net", "net"],
        [input.pod.members[0]!.service, "member"],
      ],
    );
    const net = byName(model.containers, "net");
    assert.deepEqual(net.network, {
      mode: "own",
      attach: [{ network: "front" }],
    });
    assert.ok(
      net.health?.command?.includes("front-door.applied"),
      net.health?.command,
    );
    const member = byName(model.containers, input.pod.members[0]!.service);
    assert.deepEqual(member.network, { mode: "join", owner: "net" });
    assert.deepEqual(member.dependsOn, [{ name: "net", until: "healthy" }]);
    // What a dev container is, beyond how it runs.
    assertParts(member.dev, {
      slug: "acme/hello",
      ports: [3000],
      sshPort: input.pod.members[0]!.sshPort,
      postgres: false,
    });
    assert.equal(member.dev!.ports.length, 1);
    assert.deepEqual(member.dev!.hooks, input.members[0]!.manifest.hooks);
    // The front network is the one the host's front door joins.
    assert.deepEqual(model.networks, [
      { key: "front", ingress: true, internal: false },
    ]);
    assert.deepEqual(model.volumes, input.pod.volumes);
  });

  it("routes are hostname, port and who may reach it, per dev container", () => {
    const input = onePod();
    const model = buildPodModel(input);
    const svc = input.pod.members[0]!.service;
    assert.deepEqual(model.routes, [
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
    assert.deepEqual(app.env.FACTORY_BROKER_SECRET, {
      secret: "FACTORY_BROKER_SECRET",
    });
    // The compose renderer says a reference its own way.
    const doc = composeDocument(model) as {
      services: Record<string, { environment: Record<string, string> }>;
    };
    assert.equal(
      doc.services.app!.environment.FACTORY_BROKER_SECRET,
      "${FACTORY_BROKER_SECRET:-}",
    );
    // A pod member's secrets are its env files.
    const pod = buildPodModel(onePod());
    const member = pod.containers.find((c) => c.role === "member")!;
    assert.deepEqual(member.envFiles, [
      {
        path: onePod().members[0]!.paths.composeEnv,
        names: ["FACTORY_USER"],
      },
    ]);
    assert.equal(
      Object.values(member.env).every((v) => typeof v === "string"),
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
    assert.equal(doc.services.net!.environment.PRICE, "$$5");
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
    assert.throws(() => composeDocument(odd), {
      message: /compose: the cache container `odd` carries/,
    });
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
    assert.notEqual(egress, undefined);
    const netEnvNames = envFileNames(renderNetEnvFile("alice", egress));
    assert.deepEqual(
      ["FACTORY_USER", "FACTORY_EGRESS_PROXY_IP"].filter(
        (x) => !netEnvNames.includes(x),
      ),
      [],
    );
    const model = buildPodModel({ ...input, egress, netEnvNames });
    const svc = input.pod.members[0]!.service;
    const mp = input.members[0]!.paths;
    const files = Object.fromEntries(
      model.containers.map((c) => [c.name, c.envFiles]),
    );
    const s3Names = envFileNames(renderS3EnvFile("secret"));
    assert.deepEqual(files, {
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
    for (const f of Object.values(files).flat()) assert.ok(f.names.length > 0);
    // The reader sees every name of a file the engine renders, and nothing of its comments.
    assert.deepEqual(envFileNames("# FACTORY_X=1\nA='1'\nB_2=\"x=y\"\n"), [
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
    assert.equal(app.dev!.innerDocker, true);
    assert.equal(app.innerDocker, undefined);
    const doc = composeDocument(without) as {
      services: Record<string, Record<string, unknown>>;
    };
    assert.equal(doc.services.app!.runtime, undefined);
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
    assert.equal(answered.dev!.innerDocker, true);
    assert.deepEqual(answered.innerDocker, { runtime: "sysbox-runc" });
    // Not wanted; and `net` is no dev container at all.
    assert.equal(
      byName(buildPodModel(onePod()).containers, "net").dev,
      undefined,
    );
    const plain = buildPodModel(onePod()).containers.find(
      (c) => c.role === "member",
    )!;
    assert.equal(plain.dev!.innerDocker, false);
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
    assert.equal(member.dev!.innerDocker, true);
    assert.equal(member.innerDocker, undefined);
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
      assert.equal(member.limits.memoryMib, mib);
      const doc = composeDocument(model) as {
        services: Record<string, Record<string, unknown>>;
      };
      assert.equal(doc.services[member.name]!.mem_limit, compose);
      assert.equal(doc.services[member.name]!.memswap_limit, compose);
    }
    const net = byName(limited("3g").containers, "net");
    assert.equal(net.limits.memoryMib, 256);
    assert.equal(byteSize(256), "256m");
    assert.equal(byteSize(1024), "1g");
    assert.throws(() => byteSize(0), { message: /not a memory size/ });
    assert.throws(() => byteSize(1.5), { message: /not a memory size/ });
  });
});
