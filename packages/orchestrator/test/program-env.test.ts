import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { programEnv, splitProgramEnv } from "../src/providers/program-env.ts";
import {
  resourceSecretRefs,
  resourcesProgramEnv,
} from "../src/providers/resources/index.ts";
import {
  accessProvider,
  usesPrivateNetwork,
} from "../src/providers/access/index.ts";
import { ignoredInputs } from "../src/providers/ignored-inputs.ts";
import { freshSpec, TEST_SECRETS } from "./helpers/specs.ts";

describe("the program's environment is what each seam declares", () => {
  it("collects machine, ingress, dns and resources; an unresolved value is left out rather than set empty", () => {
    const spec = freshSpec();
    const env = programEnv(spec, TEST_SECRETS);
    assert.equal(env.HCLOUD_TOKEN, TEST_SECRETS.hetznerToken);
    assert.equal(env.CLOUDFLARE_API_TOKEN, TEST_SECRETS.cloudflareApiKey);
    assert.equal(
      Object.values(env).every((v) => typeof v === "string" && v),
      true,
    );
    assert.deepEqual(programEnv(spec, {}), {});
  });

  it("two seams naming one variable must agree: different values are refused naming both, the same value passes", () => {
    const spec = freshSpec({
      dns: { zones: ["acme.example"], tokenFrom: "secret:dnsToken" },
      resources: { r2: [{ name: "b" }], upstash: [] },
    } as never);
    assert.throws(
      () => programEnv(spec, { ...TEST_SECRETS, dnsToken: "another" }),
      {
        message:
          /ingress and dns resolve CLOUDFLARE_API_TOKEN to different values, but the program holds one credential per provider/,
      },
    );
    assert.equal(
      programEnv(spec, {
        ...TEST_SECRETS,
        dnsToken: TEST_SECRETS.cloudflareApiKey!,
      }).CLOUDFLARE_API_TOKEN,
      TEST_SECRETS.cloudflareApiKey,
    );
  });

  it("the database management credential is read and set only when the program CREATES a database", () => {
    const none = freshSpec();
    assert.deepEqual(resourceSecretRefs(none), []);
    assert.deepEqual(
      resourcesProgramEnv(none, () => "x"),
      {},
    );
    const existing = freshSpec({
      resources: {
        r2: [],
        upstash: [
          {
            name: "cache",
            existing: {
              restUrlFrom: "secret:REDIS_URL",
              restTokenFrom: "secret:REDIS_TOKEN",
            },
          },
        ],
      },
    } as never);
    assert.deepEqual(resourceSecretRefs(existing), []);
    assert.deepEqual(
      resourcesProgramEnv(existing, () => "x"),
      {},
    );
    const create = freshSpec({
      resources: { r2: [], upstash: [{ name: "cache" }] },
    } as never);
    assert.equal(resourceSecretRefs(create).length, 2);
    const got = resourcesProgramEnv(create, (ref) => `v(${ref})`);
    assert.deepEqual(got, {
      UPSTASH_EMAIL: got.UPSTASH_EMAIL,
      UPSTASH_API_KEY: got.UPSTASH_API_KEY,
    });
    assert.match(got.UPSTASH_EMAIL!, /^v\(secret:/);
    assert.match(got.UPSTASH_API_KEY!, /^v\(secret:/);
  });
});

describe("the state's home and the resources share one environment", () => {
  it("a variable only the resources need, or both need with one value, is set", () => {
    assert.deepEqual(
      splitProgramEnv(
        "h",
        { HCLOUD_TOKEN: "a", AWS_REGION: "eu-west-1" },
        {
          AWS_REGION: "eu-west-1",
        },
      ),
      {
        envVars: { HCLOUD_TOKEN: "a", AWS_REGION: "eu-west-1" },
        secrets: {},
      },
    );
  });

  it("a token the home also needs with ANOTHER value stays the home's; the resource one travels in the program's secrets", () => {
    const r = splitProgramEnv(
      "h",
      { CLOUDFLARE_API_TOKEN: "resources" },
      { CLOUDFLARE_API_TOKEN: "state", CLOUDFLARE_DEFAULT_ACCOUNT_ID: "acct" },
    );
    assert.deepEqual(r.envVars, {
      CLOUDFLARE_API_TOKEN: "state",
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: "acct",
    });
    assert.deepEqual(Object.values(r.secrets), ["resources"]);
  });

  it("a variable with no route of its own is refused rather than the home's value silently winning (a state bucket in one region, a host in another)", () => {
    assert.throws(
      () =>
        splitProgramEnv(
          "h",
          { AWS_REGION: "eu-west-1" },
          {
            AWS_REGION: "us-east-1",
          },
        ),
      {
        message:
          /host h: the state's home and the host's resources need different values for AWS_REGION/,
      },
    );
  });
});

describe("the access seam", () => {
  it("answers whether machines join a private network, for both providers", () => {
    const tailnet = freshSpec();
    assert.equal(accessProvider(tailnet).id, "tailscale");
    assert.equal(usesPrivateNetwork(tailnet), true);
    assert.equal(usesPrivateNetwork({ access: { provider: "none" } }), false);
  });
});

describe("ignored inputs are declared by the provider that owns the type", () => {
  it("a server's first-boot inputs and a tunnel's write-only secret, and nothing for a type nobody declared", () => {
    assert.ok(ignoredInputs("hcloud:index/server:Server").includes("userData"));
    assert.deepEqual(ignoredInputs("aws:ec2/instance:Instance"), [
      "userData",
      "ami",
    ]);
    assert.deepEqual(
      ignoredInputs(
        "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared",
      ),
      ["tunnelSecret"],
    );
    assert.deepEqual(ignoredInputs("cloudflare:index/dnsRecord:DnsRecord"), []);
  });
});
