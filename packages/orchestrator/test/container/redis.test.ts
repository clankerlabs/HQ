import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import * as yaml from "yaml";
import { provision } from "../../src/container/single-container.ts";
import { composeDocument, podComposeDocument } from "../helpers/compose.ts";
import { REDIS_IMAGE, REDIS_REST_IMAGE } from "../../src/pod/build.ts";
import { redisExports, renderRedisEnvFile } from "../../src/container/env.ts";
import { podPaths } from "../../src/container/layout.ts";
import { planContainer, planPod } from "../../src/plan/plan.ts";
import { ContainerConfigSchema } from "../../src/schema/container-config.ts";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.ts";
import { containerConfigInput } from "../helpers/container-config.ts";
import {
  containerFake,
  findScript,
  heredocFile,
  loadInput,
} from "./helpers.ts";

/**
 * `services.redis`: a Redis per container, like the local
 * Postgres. Two compose sidecars share the app container's network
 * namespace so the app sees them on loopback — the shape a repository's
 * CI runs and the only `http://` its Upstash client accepts — and the REST
 * proxy's token is minted per provision and lands in exactly two 0600
 * files: the env file (under the manifest's export name) and the compose
 * env file (for the sidecar). Never in the compose YAML, never in a log.
 */
const TOKEN = "redis-rest-LEAK-CANARY-token";

function withRedis(
  input: Awaited<ReturnType<typeof loadInput>>,
  exports: { url?: string; restUrl?: string; restToken?: string },
) {
  const manifest = structuredClone(input.manifest);
  manifest.services.redis = { exports };
  return { ...input, manifest };
}

describe("services.redis", () => {
  it("renders the redis sidecar on the app's network namespace with a persisted volume; the REST proxy only when a REST export is named", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const base = {
      plan,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_USER"],
    };
    const none = composeDocument({ ...base, manifest: input.manifest });
    assert.deepEqual(Object.keys(none.services as object), ["app"]);
    assert.ok(!Object.keys(none.volumes as object).includes("redis-data"));

    const tcp = composeDocument({
      ...base,
      manifest: withRedis(input, { url: "REDIS_URL" }).manifest,
    });
    assert.deepEqual(Object.keys(tcp.services as object), ["app", "redis"]);
    const redis = (tcp.services as Record<string, Record<string, unknown>>)
      .redis!;
    assertParts(redis, {
      image: REDIS_IMAGE,
      network_mode: "service:app",
      volumes: ["redis-data:/data"],
    });
    assert.equal((redis.volumes as unknown[]).length, 1);
    assert.ok(
      (redis.command as string[]).join(" ").includes("--appendonly yes"),
    );
    // The Redis port is the app's own, on loopback; nothing else on the
    // bridge network can reach it.
    assert.ok(
      (redis.command as string[]).join(" ").includes("--bind 127.0.0.1 -::1"),
    );
    assert.ok(Object.keys(tcp.volumes as object).includes("redis-data"));
    assert.match(REDIS_IMAGE, /@sha256:[0-9a-f]{64}$/);
    assert.match(REDIS_REST_IMAGE, /@sha256:[0-9a-f]{64}$/);

    const rest = composeDocument({
      ...base,
      reservedNames: ["FACTORY_REDIS_REST_TOKEN"],
      manifest: withRedis(input, { restUrl: "UPSTASH_REDIS_REST_URL" })
        .manifest,
    });
    assert.deepEqual(Object.keys(rest.services as object), [
      "app",
      "redis",
      "redis-rest",
    ]);
    const proxy = (rest.services as Record<string, Record<string, unknown>>)[
      "redis-rest"
    ]!;
    assertParts(proxy, {
      image: REDIS_REST_IMAGE,
      network_mode: "service:app",
      depends_on: ["redis"],
      environment: {
        SRH_MODE: "env",
        SRH_TOKEN: "${FACTORY_REDIS_REST_TOKEN:-}",
        SRH_CONNECTION_STRING: "redis://localhost:6379",
        SRH_PORT: "8079",
      },
    });
    assert.equal((proxy.depends_on as unknown[]).length, 1);
    // A REST export without a minted token is a bug, not a silent empty token.
    assert.throws(
      () =>
        composeDocument({
          ...base,
          manifest: withRedis(input, { restToken: "T" }).manifest,
        }),
      { message: /no FACTORY_REDIS_REST_TOKEN was minted/ },
    );
  });

  it("exports loopback endpoints under the manifest's names; restToken needs the minted token", async () => {
    const input = await loadInput("engineer", "alice");
    const m = withRedis(input, {
      url: "REDIS_URL",
      restUrl: "UPSTASH_REDIS_REST_URL",
      restToken: "UPSTASH_REDIS_REST_TOKEN",
    }).manifest;
    assert.deepEqual(redisExports(m, "tok"), [
      {
        name: "REDIS_URL",
        value: "redis://localhost:6379",
        source: "services",
      },
      {
        name: "UPSTASH_REDIS_REST_URL",
        value: "http://localhost:8079",
        source: "services",
      },
      { name: "UPSTASH_REDIS_REST_TOKEN", value: "tok", source: "services" },
    ]);
    assert.throws(() => redisExports(m, undefined), {
      message: /no token was minted/,
    });
    assert.deepEqual(redisExports(input.manifest, undefined), []);
  });

  it("a full provision: the token is in the env file and the compose env file, in the compose YAML only as ${…}, and in no log line", async () => {
    const f = await containerFake();
    // The fixture's resources.upstash already exports UPSTASH_REDIS_REST_*
    // (the shared cloud database); the local one takes its own names — the
    // keyset rule refuses a name in two sets.
    f.input = withRedis(f.input, {
      url: "REDIS_URL",
      restUrl: "LOCAL_REDIS_REST_URL",
      restToken: "LOCAL_REDIS_REST_TOKEN",
    });
    const r = await provision(f.input, f.deps);
    assert.deepEqual(
      ["REDIS_URL", "LOCAL_REDIS_REST_URL", "LOCAL_REDIS_REST_TOKEN"].filter(
        (x) => !r.env.file.map((e) => e.name).includes(x),
      ),
      [],
    );
    const script = findScript(f, "docker-compose.dev-alice.yml");
    const dir = "/opt/factory/containers/dev-alice";
    const compose = heredocFile(script, `${dir}/docker-compose.dev-alice.yml`);
    assert.ok(!compose.includes(TOKEN), compose);
    assert.ok(
      compose.includes("SRH_TOKEN: ${FACTORY_REDIS_REST_TOKEN:-}"),
      compose,
    );
    const doc = yaml.parse(compose.replace(/^#.*\n/gm, "")) as {
      services: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(doc.services), ["app", "redis", "redis-rest"]);
    const envFile = heredocFile(script, `${dir}/env`);
    assert.ok(envFile.includes(`LOCAL_REDIS_REST_TOKEN='${TOKEN}'`), envFile);
    assert.ok(
      envFile.includes("LOCAL_REDIS_REST_URL='http://localhost:8079'"),
      envFile,
    );
    assert.ok(envFile.includes("REDIS_URL='redis://localhost:6379'"), envFile);
    const composeEnv = heredocFile(script, `${dir}/compose.env`);
    assert.ok(
      composeEnv.includes(`FACTORY_REDIS_REST_TOKEN='${TOKEN}'`),
      composeEnv,
    );
    for (const line of f.logs) assert.ok(!line.includes(TOKEN), line);
    // The base fixture (no services.redis) mints nothing.
    const plain = await containerFake();
    const p = await provision(plain.input, plain.deps);
    assert.ok(
      !p.env.reserved.map((e) => e.name).includes("FACTORY_REDIS_REST_TOKEN"),
    );
  });

  it("in a POD: <svc>-redis / <svc>-redis-rest on net's namespace with <svc>-redis-data; the token reaches ONLY the REST sidecar through redis.env — no sidecar mounts compose.env, no member's environment carries it", () => {
    const withRest = memberFile(
      3000,
      "web",
      {},
      {
        services: {
          redis: {
            exports: { url: "REDIS_URL", restToken: "REDIS_REST_TOKEN" },
          },
        },
      },
    );
    const tcpOnly = memberFile(
      4321,
      "site",
      {},
      {
        services: { redis: { exports: { url: "REDIS_URL" } } },
      },
    );
    const read = podRead([
      { slug: "acme/hello", text: withRest },
      { slug: "acme/other", text: tcpOnly },
    ]);
    const spec = acmeHost();
    const pod = planPod(read, "alice", spec);
    const paths = podPaths(spec, pod.project);
    const doc = podComposeDocument({
      pod,
      paths,
      netEnvNames: ["FACTORY_USER"],
      members: pod.members.map((m) => {
        const r = read.repos.find((x) => x.slug === m.slug)!;
        if (r.kind !== "container" || r.devcontainer.status !== "resolved")
          throw new Error("fixture did not resolve");
        return {
          member: m,
          manifest: r.devcontainer.manifest,
          paths: paths.member(m.service),
          reservedNames: ["FACTORY_USER", "FACTORY_SSH_PORT"],
        };
      }),
    }) as {
      services: Record<
        string,
        {
          network_mode?: string;
          env_file?: string[];
          volumes?: string[];
          environment?: Record<string, string>;
        }
      >;
      volumes: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(doc.services), [
      "net",
      "hello",
      "hello-redis",
      "hello-redis-rest",
      "other",
      "other-redis",
    ]);
    for (const n of ["hello-redis", "hello-redis-rest", "other-redis"])
      assert.equal(doc.services[n]!.network_mode, "service:net");
    // Net's namespace is on the bridge network other pods share, so the
    // Redis port itself is bound to loopback (the REST proxy has its token).
    for (const n of ["hello-redis", "other-redis"])
      assert.ok(
        (doc.services[n] as unknown as { command: string[] }).command
          .join(" ")
          .includes("--bind 127.0.0.1 -::1"),
      );
    assert.deepEqual(doc.services["hello-redis"]!.volumes, [
      "hello-redis-data:/data",
    ]);
    assert.deepEqual(doc.services["other-redis"]!.volumes, [
      "other-redis-data:/data",
    ]);
    assert.deepEqual(
      ["hello-redis-data", "other-redis-data"].filter(
        (x) => !Object.keys(doc.volumes).includes(x),
      ),
      [],
    );
    assert.deepEqual(
      pod.members.map((m) => m.volumes),
      [
        [
          "hello-repo-data",
          "hello-postgres-data",
          "hello-ssh-keys",
          "hello-docker-data",
          "hello-redis-data",
        ],
        [
          "other-repo-data",
          "other-postgres-data",
          "other-ssh-keys",
          "other-docker-data",
          "other-redis-data",
        ],
      ],
    );
    // The REST sidecar's env_file is redis.env; no sidecar sees compose.env.
    assert.deepEqual(doc.services["hello-redis-rest"]!.env_file, [
      "/opt/factory/containers/dev-alice/hello/redis.env",
    ]);
    assert.equal(doc.services["hello-redis"]!.env_file, undefined);
    assert.equal(doc.services["other-redis"]!.env_file, undefined);
    for (const [n, s] of Object.entries(doc.services))
      if (n.endsWith("-redis") || n.endsWith("-redis-rest"))
        assert.ok(!(s.env_file ?? []).some((x) => x.includes("compose.env")));
    assert.ok(!JSON.stringify(doc).includes("SRH_TOKEN"));
    assert.ok(!JSON.stringify(doc).includes("FACTORY_REDIS_REST_TOKEN"));
    // What the writer puts in redis.env: SRH_TOKEN only.
    assert.equal(
      renderRedisEnvFile(TOKEN),
      `# The REST proxy sidecar's token — written by the orchestrator container engine; 0600.\nSRH_TOKEN='${TOKEN}'\n`,
    );
  });

  it("a REST export name that collides with another env set is refused by the schema", async () => {
    const doc = structuredClone(containerConfigInput());
    doc.services = {
      ...doc.services,
      redis: {
        exports: { restToken: "NODE_ENV" },
      },
    };
    const r = ContainerConfigSchema.safeParse(doc);
    assert.equal(r.success, false);
    const collision = r.success
      ? undefined
      : r.error.issues.find(
          (issue) =>
            issue.path.join(".") === "services.redis.exports.restToken",
        );
    assert.ok(
      collision?.message?.includes("`NODE_ENV` is already declared"),
      collision?.message,
    );
    assert.ok(collision?.message?.includes("env.static"), collision?.message);
  });
});
