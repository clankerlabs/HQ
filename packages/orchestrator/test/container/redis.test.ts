import * as yaml from "yaml";
import { provision } from "../../src/container/lifecycle.js";
import { composeDocument, podComposeDocument } from "../helpers/compose.js";
import { REDIS_IMAGE, REDIS_REST_IMAGE } from "../../src/pod/build.js";
import { redisExports, renderRedisEnvFile } from "../../src/container/env.js";
import { podPaths } from "../../src/container/layout.js";
import { planContainer, planPod } from "../../src/plan.js";
import { ContainerConfigSchema } from "../../src/schema/container-config.js";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.js";
import { containerConfigInput } from "../helpers/container-config.js";
import {
  containerFake,
  findScript,
  heredocFile,
  loadInput,
} from "./helpers.js";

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
    expect(Object.keys(none.services as object)).toEqual(["app"]);
    expect(Object.keys(none.volumes as object)).not.toContain("redis-data");

    const tcp = composeDocument({
      ...base,
      manifest: withRedis(input, { url: "REDIS_URL" }).manifest,
    });
    expect(Object.keys(tcp.services as object)).toEqual(["app", "redis"]);
    const redis = (tcp.services as Record<string, Record<string, unknown>>)
      .redis!;
    expect(redis).toMatchObject({
      image: REDIS_IMAGE,
      network_mode: "service:app",
      volumes: ["redis-data:/data"],
    });
    expect((redis.command as string[]).join(" ")).toContain("--appendonly yes");
    // The Redis port is the app's own, on loopback; nothing else on the
    // bridge network can reach it.
    expect((redis.command as string[]).join(" ")).toContain(
      "--bind 127.0.0.1 -::1",
    );
    expect(Object.keys(tcp.volumes as object)).toContain("redis-data");
    expect(REDIS_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(REDIS_REST_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);

    const rest = composeDocument({
      ...base,
      reservedNames: ["FACTORY_REDIS_REST_TOKEN"],
      manifest: withRedis(input, { restUrl: "UPSTASH_REDIS_REST_URL" })
        .manifest,
    });
    expect(Object.keys(rest.services as object)).toEqual([
      "app",
      "redis",
      "redis-rest",
    ]);
    const proxy = (rest.services as Record<string, Record<string, unknown>>)[
      "redis-rest"
    ]!;
    expect(proxy).toMatchObject({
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
    // A REST export without a minted token is a bug, not a silent empty token.
    expect(() =>
      composeDocument({
        ...base,
        manifest: withRedis(input, { restToken: "T" }).manifest,
      }),
    ).toThrow("no FACTORY_REDIS_REST_TOKEN was minted");
  });

  it("exports loopback endpoints under the manifest's names; restToken needs the minted token", async () => {
    const input = await loadInput("engineer", "alice");
    const m = withRedis(input, {
      url: "REDIS_URL",
      restUrl: "UPSTASH_REDIS_REST_URL",
      restToken: "UPSTASH_REDIS_REST_TOKEN",
    }).manifest;
    expect(redisExports(m, "tok")).toEqual([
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
    expect(() => redisExports(m, undefined)).toThrow("no token was minted");
    expect(redisExports(input.manifest, undefined)).toEqual([]);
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
    expect(r.env.file.map((e) => e.name)).toEqual(
      expect.arrayContaining([
        "REDIS_URL",
        "LOCAL_REDIS_REST_URL",
        "LOCAL_REDIS_REST_TOKEN",
      ]),
    );
    const script = findScript(f, "docker-compose.dev-alice.yml");
    const dir = "/opt/factory/containers/dev-alice";
    const compose = heredocFile(script, `${dir}/docker-compose.dev-alice.yml`);
    expect(compose).not.toContain(TOKEN);
    expect(compose).toContain("SRH_TOKEN: ${FACTORY_REDIS_REST_TOKEN:-}");
    const doc = yaml.parse(compose.replace(/^#.*\n/gm, "")) as {
      services: Record<string, unknown>;
    };
    expect(Object.keys(doc.services)).toEqual(["app", "redis", "redis-rest"]);
    const envFile = heredocFile(script, `${dir}/env`);
    expect(envFile).toContain(`LOCAL_REDIS_REST_TOKEN='${TOKEN}'`);
    expect(envFile).toContain("LOCAL_REDIS_REST_URL='http://localhost:8079'");
    expect(envFile).toContain("REDIS_URL='redis://localhost:6379'");
    const composeEnv = heredocFile(script, `${dir}/compose.env`);
    expect(composeEnv).toContain(`FACTORY_REDIS_REST_TOKEN='${TOKEN}'`);
    for (const line of f.logs) expect(line).not.toContain(TOKEN);
    // The base fixture (no services.redis) mints nothing.
    const plain = await containerFake();
    const p = await provision(plain.input, plain.deps);
    expect(p.env.reserved.map((e) => e.name)).not.toContain(
      "FACTORY_REDIS_REST_TOKEN",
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
    expect(Object.keys(doc.services)).toEqual([
      "net",
      "hello",
      "hello-redis",
      "hello-redis-rest",
      "other",
      "other-redis",
    ]);
    for (const n of ["hello-redis", "hello-redis-rest", "other-redis"])
      expect(doc.services[n]!.network_mode).toBe("service:net");
    // Net's namespace is on the bridge network other pods share, so the
    // Redis port itself is bound to loopback (the REST proxy has its token).
    for (const n of ["hello-redis", "other-redis"])
      expect(
        (doc.services[n] as unknown as { command: string[] }).command.join(" "),
      ).toContain("--bind 127.0.0.1 -::1");
    expect(doc.services["hello-redis"]!.volumes).toEqual([
      "hello-redis-data:/data",
    ]);
    expect(doc.services["other-redis"]!.volumes).toEqual([
      "other-redis-data:/data",
    ]);
    expect(Object.keys(doc.volumes)).toEqual(
      expect.arrayContaining(["hello-redis-data", "other-redis-data"]),
    );
    expect(pod.members.map((m) => m.volumes)).toEqual([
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
    ]);
    // The REST sidecar's env_file is redis.env; no sidecar sees compose.env.
    expect(doc.services["hello-redis-rest"]!.env_file).toEqual([
      "/opt/factory/containers/dev-alice/hello/redis.env",
    ]);
    expect(doc.services["hello-redis"]!.env_file).toBeUndefined();
    expect(doc.services["other-redis"]!.env_file).toBeUndefined();
    for (const [n, s] of Object.entries(doc.services))
      if (n.endsWith("-redis") || n.endsWith("-redis-rest"))
        expect(s.env_file ?? []).not.toContainEqual(
          expect.stringContaining("compose.env"),
        );
    expect(JSON.stringify(doc)).not.toContain("SRH_TOKEN");
    expect(JSON.stringify(doc)).not.toContain("FACTORY_REDIS_REST_TOKEN");
    // What the writer puts in redis.env: SRH_TOKEN only.
    expect(renderRedisEnvFile(TOKEN)).toBe(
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
    expect(r.success).toBe(false);
    const collision = r.success
      ? undefined
      : r.error.issues.find(
          (issue) =>
            issue.path.join(".") === "services.redis.exports.restToken",
        );
    expect(collision?.message).toContain("`NODE_ENV` is already declared");
    expect(collision?.message).toContain("env.static");
  });
});
