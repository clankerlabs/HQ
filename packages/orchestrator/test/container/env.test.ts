import { planContainer } from "../../src/plan.js";
import { RESERVED_ENV } from "../../src/schema/container-config.js";
import {
  parseComputedOutput,
  quoteComposeEnvValue,
  quoteEnvValue,
  renderComposeEnvFile,
  renderEnvFile,
  renderNetEnvFile,
  renderRedisEnvFile,
  reservedEnv,
  resolveEnv,
  runComputed,
} from "../../src/container/env.js";
import { actorIdentity } from "../../src/container/identity.js";
import { resolveResourceExports } from "../../src/container/resources.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import { CONTAINER_SECRETS, loadInput } from "./helpers.js";

/** Reserved names the engine sets ONLY on a pod member. */
const POD_ONLY = ["FACTORY_POD_ROLE", "FACTORY_POD_FILE", "FACTORY_SSH_PORT"];
/** Reserved, but set by the entrypoint under `coordination:`, never by the engine. */
const ENTRYPOINT_SET = [
  "GATEWAY_WORKSPACE",
  "GATEWAY_ROOT",
  "FACTORY_GATEWAY_LABEL",
];

/**
 * `static ∪ templated ∪ secrets ∪ computed ∪ resources ∪ reserved`, each
 * from its own producer, rendered ONCE. The legacy provisioning assembled
 * this from a printf, a base64 blob, an appended pair and a last-wins
 * override, and compose dropped anything its `environment:` did not list.
 */
describe("env resolution", () => {
  it("orders the five sets, reads secrets by their env name, and refuses an unresolved secret", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const entries = resolveEnv({
      manifest: input.manifest,
      plan,
      secrets: CONTAINER_SECRETS,
      minted: {},
      computed: [{ name: "SANDBOX_TEMPLATE", value: "t", source: "computed" }],
      resources: [{ name: "R2_BUCKET_NAME", value: "b", source: "resources" }],
    });
    expect(entries.map((e) => `${e.source}:${e.name}`)).toEqual([
      "static:NODE_ENV",
      "static:PORT",
      "templated:PUBLIC_DOMAIN",
      "templated:MARKETPLACE_WORKER_URL",
      "templated:CLOUDFLARE_ACCOUNT_ID",
      "secrets:APP_SECRET",
      "secrets:STRIPE_KEY",
      "computed:SANDBOX_TEMPLATE",
      "resources:R2_BUCKET_NAME",
    ]);
    expect(entries.find((e) => e.name === "STRIPE_KEY")!.value).toBe(
      "sk_test_LEAK-CANARY",
    );
    expect(() =>
      resolveEnv({
        manifest: input.manifest,
        plan,
        secrets: {},
        minted: {},
        computed: [],
        resources: [],
      }),
    ).toThrow(
      "env.secrets names APP_SECRET but the host's secrets provider did not resolve it",
    );
  });

  it("refuses a reserved name or a duplicate from any producer (defence in depth behind the schema)", async () => {
    const input = await loadInput("minimal", "bob");
    const plan = planContainer(input.manifest, input.spec, "bob", input.zone);
    const base = {
      manifest: input.manifest,
      plan,
      secrets: {},
      minted: {},
      resources: [],
    };
    expect(() =>
      resolveEnv({
        ...base,
        computed: [
          { name: "FACTORY_BROKER_SECRET", value: "x", source: "computed" },
        ],
      }),
    ).toThrow("reserved name FACTORY_BROKER_SECRET (from computed)");
    expect(() =>
      resolveEnv({
        ...base,
        computed: [{ name: "NODE_ENV", value: "x", source: "computed" }],
      }),
    ).toThrow("NODE_ENV twice (static and computed)");
  });

  it("the reserved set is RESERVED_ENV minus the entrypoint's coordination names, with optional credentials omitted when absent", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const identity = actorIdentity(input.manifest, "alice", {});
    const full = reservedEnv({
      identity,
      plan,
      tailscaleAuthKey: "k",
      broker: {
        url: "https://gw.example/broker/git-credential",
        secret: "b",
        subject: "github:42",
        repos: "o/a",
        expiry: `1900000000.${"a".repeat(64)}`,
        accessId: "id.access",
        accessSecret: "as",
      },
      redisRestToken: "r",
      s3SecretAccessKey: "s",
    });
    // The three FACTORY_POD_*/FACTORY_SSH_PORT names are reserved (a manifest
    // may not take them) but set only on a pod member (below).
    expect(full.map((e) => e.name)).toEqual(
      RESERVED_ENV.filter(
        (n) => !ENTRYPOINT_SET.includes(n) && !POD_ONLY.includes(n),
      ),
    );
    expect(full.every((e) => e.source === "reserved")).toBe(true);
    const bare = reservedEnv({ identity, plan });
    expect(bare.map((e) => e.name)).not.toContain("TAILSCALE_AUTH_KEY");
    expect(bare.map((e) => e.name)).not.toContain("FACTORY_BROKER_SECRET");
    // A broker from an engine that mints no expiry proof sets no such name.
    const noProof = reservedEnv({
      identity,
      plan,
      broker: {
        url: "https://gw.example/broker/git-credential",
        secret: "b",
        subject: "github:42",
        repos: "o/a",
      },
    });
    expect(noProof.map((e) => e.name)).toContain("FACTORY_BROKER_SECRET");
    expect(noProof.map((e) => e.name)).not.toContain("FACTORY_BROKER_EXPIRY");
    expect(bare.map((e) => e.name)).not.toContain("FACTORY_REDIS_REST_TOKEN");
    expect(
      Object.fromEntries(bare.map((e) => [e.name, e.value])),
    ).toMatchObject({
      FACTORY_USER: "alice",
      GITHUB_USERNAME: "alice",
      FACTORY_REPO: "acme-app",
      FACTORY_HOSTNAME: "dev-alice.acme.example",
      FACTORY_ZONE: "acme.example",
      SSHID_USERNAME: "alice-passkeys",
      GIT_USER_NAME: "alice",
      GIT_USER_EMAIL: "alice@users.noreply.github.com",
      REPO_URL: "https://github.com/acme/acme-app",
    });
  });

  it("a POD member's reserved set: FACTORY_POD_ROLE=repo, the record path and FACTORY_SSH_PORT, and NO auth key or REST token even when minted", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(
      input.manifest,
      input.spec,
      "alice",
      input.zone,
      {
        hostnames: {
          default: "dev-{user}.{zone}",
          port: "{port}-dev-{user}.{zone}",
        },
        project: "dev-alice",
        tailscaleHostname: "dev-alice",
        target: "dev-alice-net-1",
      },
    );
    const identity = actorIdentity(input.manifest, "alice", {});
    const member = reservedEnv({
      identity,
      plan,
      tailscaleAuthKey: "tskey-LEAK",
      broker: {
        url: "https://gw.example/broker/git-credential",
        secret: "b",
        subject: "github:42",
        repos: "o/a",
        expiry: `1900000000.${"a".repeat(64)}`,
        accessId: "id.access",
        accessSecret: "as",
      },
      redisRestToken: "redis-LEAK",
      s3SecretAccessKey: "s3-LEAK",
      pod: { sshPort: 2201 },
    });
    const names = member.map((e) => e.name);
    expect(names).toEqual(
      RESERVED_ENV.filter(
        (n) =>
          !ENTRYPOINT_SET.includes(n) &&
          n !== "TAILSCALE_AUTH_KEY" &&
          n !== "FACTORY_REDIS_REST_TOKEN" &&
          n !== "FACTORY_S3_SECRET_ACCESS_KEY",
      ),
    );
    expect(names).toContain("FACTORY_SSH_PORT");
    expect(names).not.toContain("TAILSCALE_AUTH_KEY");
    expect(names).not.toContain("FACTORY_REDIS_REST_TOKEN");
    expect(names).not.toContain("FACTORY_S3_SECRET_ACCESS_KEY");
    expect(
      Object.fromEntries(member.map((e) => [e.name, e.value])),
    ).toMatchObject({
      FACTORY_USER: "alice",
      FACTORY_HOSTNAME: "dev-alice.acme.example",
      FACTORY_BROKER_SECRET: "b",
      FACTORY_POD_ROLE: "repo",
      FACTORY_POD_FILE: "/opt/factory/pod.json",
      FACTORY_SSH_PORT: "2201",
    });
    const text = renderComposeEnvFile(member);
    expect(text).not.toContain("LEAK");
    expect(text).toContain("FACTORY_SSH_PORT='2201'\n");
    // The reserved order is RESERVED_ENV's: the pod names come last.
    expect(names.slice(-3)).toEqual(POD_ONLY);
  });
});

describe("env.computed", () => {
  it("parses NAME=value lines, skips comments/blanks, and refuses extra, missing or malformed names", () => {
    expect(
      parseComputedOutput(
        "# from the runner\n\nA=1\nB=x=y\r\n",
        ["A", "B"],
        "s.sh",
      ),
    ).toEqual({
      A: "1",
      B: "x=y",
    });
    expect(() => parseComputedOutput("A=1\nC=2\n", ["A"], "s.sh")).toThrow(
      "printed `C`, which is not in its exports [A]",
    );
    expect(() => parseComputedOutput("A=1\n", ["A", "B"], "s.sh")).toThrow(
      "did not print B",
    );
    expect(() => parseComputedOutput("garbage\n", ["A"], "s.sh")).toThrow(
      "is not NAME=value",
    );
    expect(() => parseComputedOutput("lower=1\n", ["A"], "s.sh")).toThrow(
      "`lower` is not an env name",
    );
  });

  it("runs each script ON THE RUNNER in the manifest's directory with the runner's env", async () => {
    const input = await loadInput("engineer", "alice");
    const runs: unknown[] = [];
    const out = await runComputed(input.manifest, {
      runLocal: async (script, o) => {
        runs.push([script, o.cwd, o.env.REPLICATOR_STATE_TOKEN]);
        return "SANDBOX_TEMPLATE=tpl\n";
      },
      cwd: "/repo",
      env: { REPLICATOR_STATE_TOKEN: "pul" },
    });
    expect(runs).toEqual([["scripts/resolve-template.sh", "/repo", "pul"]]);
    expect(out).toEqual([
      { name: "SANDBOX_TEMPLATE", value: "tpl", source: "computed" },
    ]);
  });
});

describe("resources.*.exports", () => {
  it("R2: endpoint from the host account, credentials from the host secrets, bucket = name; Upstash: by database name from the management API", async () => {
    const input = await loadInput("engineer", "alice");
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.url === "https://api.upstash.com/v2/redis/databases"
          ? {
              body: [
                {
                  database_id: "x",
                  database_name: "other",
                  endpoint: "o.upstash.io",
                  rest_token: "no",
                },
                {
                  database_id: "y",
                  database_name: "acme-dev-acme-redis",
                  endpoint: "r.upstash.io",
                  rest_token: "yes",
                },
              ],
            }
          : undefined,
    ]);
    const out = await resolveResourceExports({
      manifest: input.manifest,
      host: input.spec,
      secrets: CONTAINER_SECRETS,
      fetch,
    });
    expect(Object.fromEntries(out.map((e) => [e.name, e.value]))).toEqual({
      R2_ENDPOINT: "https://acmeacct.r2.cloudflarestorage.com",
      R2_ACCESS_KEY_ID: "r2-access-LEAK-CANARY",
      R2_SECRET_ACCESS_KEY: "r2-secret-LEAK-CANARY",
      R2_BUCKET_NAME: "acme-storage",
      UPSTASH_REDIS_REST_URL: "https://r.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "yes",
    });
    expect(out.every((e) => e.source === "resources")).toBe(true);
    // Basic auth with the host's management credential, once.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.Authorization).toBe(
      `Basic ${Buffer.from("ops@example.test:upstash-KEY-LEAK-CANARY").toString("base64")}`,
    );
  });

  it("Upstash `existing`: the REST pair comes straight from the two references through the secrets provider — no management-API call, no management credential", async () => {
    const input = await loadInput("engineer", "alice");
    const host = structuredClone(input.spec);
    host.resources.upstash = [
      {
        name: "acme-redis",
        existing: {
          restUrlFrom: "secret:REDIS_URL",
          restTokenFrom: "secret:REDIS_TOKEN",
        },
      },
    ];
    const { fetch, calls } = fakeFetch([]);
    const secrets: Record<string, string> = {
      ...CONTAINER_SECRETS,
      REDIS_URL: "https://glad-boxer-31187.upstash.io/",
    };
    delete secrets.upstashEmail;
    delete secrets.upstashApiKey;
    const out = await resolveResourceExports({
      manifest: input.manifest,
      host,
      secrets,
      fetch,
    });
    expect(Object.fromEntries(out.map((e) => [e.name, e.value]))).toMatchObject(
      {
        UPSTASH_REDIS_REST_URL: "https://glad-boxer-31187.upstash.io/",
        UPSTASH_REDIS_REST_TOKEN: "upstash-rest-EXISTING-LEAK-CANARY",
      },
    );
    expect(calls).toHaveLength(0);
  });

  it("Upstash `existing` with a plain url: the url is used as spelled, the token still resolves by name; an unresolved reference is refused by name", async () => {
    const input = await loadInput("engineer", "alice");
    const host = structuredClone(input.spec);
    host.resources.upstash = [
      {
        name: "acme-redis",
        existing: {
          restUrlFrom: "https://plain.upstash.io",
          restTokenFrom: "secret:REDIS_TOKEN",
        },
      },
    ];
    const { fetch, calls } = fakeFetch([]);
    const out = await resolveResourceExports({
      manifest: input.manifest,
      host,
      secrets: { ...CONTAINER_SECRETS, REDIS_TOKEN: "tok" },
      fetch,
    });
    expect(Object.fromEntries(out.map((e) => [e.name, e.value]))).toMatchObject(
      {
        UPSTASH_REDIS_REST_URL: "https://plain.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "tok",
      },
    );
    expect(calls).toHaveLength(0);
    const without = { ...CONTAINER_SECRETS };
    delete without.REDIS_TOKEN;
    await expect(
      resolveResourceExports({
        manifest: input.manifest,
        host,
        secrets: without,
        fetch,
      }),
    ).rejects.toThrow(
      "resources.upstash[acme-redis]: the existing database's references https://plain.upstash.io / secret:REDIS_TOKEN are not resolved in host acme-hel1's secrets provider",
    );
  });

  it("refuses a resource the host does not provide, and a database the host program has not created", async () => {
    const input = await loadInput("engineer", "alice");
    const m = structuredClone(input.manifest);
    m.resources.r2[0]!.name = "nope";
    await expect(
      resolveResourceExports({
        manifest: m,
        host: input.spec,
        secrets: CONTAINER_SECRETS,
        fetch: fakeFetch([]).fetch,
      }),
    ).rejects.toThrow("provides no r2 bucket named `nope`");
    const empty = fakeFetch([
      (c) => (c.url.includes("upstash.com") ? { body: [] } : undefined),
    ]);
    await expect(
      resolveResourceExports({
        manifest: input.manifest,
        host: input.spec,
        secrets: CONTAINER_SECRETS,
        fetch: empty.fetch,
      }),
    ).rejects.toThrow("no Upstash database named `acme-dev-acme-redis` exists");
  });
});

describe("file rendering", () => {
  it("the env file is single-quoted NAME='value' lines grouped by source, sourceable by bash", () => {
    const text = renderEnvFile([
      { name: "A", value: "plain", source: "static" },
      { name: "B", value: 'it\'s $HOME `x` "q"', source: "secrets" },
    ]);
    expect(text).toBe(
      "# Written by the orchestrator container engine (packages/orchestrator/src/container/env.ts).\n" +
        "# env.static ∪ env.templated ∪ env.secrets ∪ env.computed ∪ resources.*.exports — never hand-edit.\n" +
        "# --- static ---\n" +
        "A='plain'\n" +
        "# --- secrets ---\n" +
        "B='it'\\''s $HOME `x` \"q\"'\n",
    );
    expect(() => quoteEnvValue("a\nb")).toThrow("cannot contain a newline");
  });

  it("the compose env file quotes for compose's dotenv: single quotes (literal, no interpolation), double with $$ when a quote is inside", () => {
    expect(quoteComposeEnvValue("tskey-$abc")).toBe("'tskey-$abc'");
    expect(quoteComposeEnvValue(`o'neil $x "q" \\`)).toBe(
      `"o'neil $$x \\"q\\" \\\\"`,
    );
    expect(
      renderComposeEnvFile([
        { name: "FACTORY_BROKER_SECRET", value: "ghp_1", source: "reserved" },
      ]),
    ).toBe(
      "# Reserved env for compose interpolation — written by the orchestrator container engine; 0600.\nFACTORY_BROKER_SECRET='ghp_1'\n",
    );
  });

  it("the pod's net.env is FACTORY_USER and nothing else; redis.env is SRH_TOKEN and nothing else (no auth key in any pod file)", () => {
    const net = renderNetEnvFile("alice");
    expect(net).toBe(
      "# The pod's net container — written by the orchestrator container engine; 0600.\n" +
        "# The tailnet auth key is never written to a pod file.\n" +
        "FACTORY_USER='alice'\n",
    );
    expect(
      net
        .split("\n")
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => l.split("=")[0]),
    ).toEqual(["FACTORY_USER"]);
    expect(net).not.toMatch(/TAILSCALE|tskey/);

    const redis = renderRedisEnvFile("tok-$x'y");
    expect(redis).toBe(
      "# The REST proxy sidecar's token — written by the orchestrator container engine; 0600.\n" +
        `SRH_TOKEN="tok-$$x'y"\n`,
    );
    expect(
      redis
        .split("\n")
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => l.split("=")[0]),
    ).toEqual(["SRH_TOKEN"]);
    expect(() => renderRedisEnvFile("")).toThrow("cannot be empty");
  });
});
