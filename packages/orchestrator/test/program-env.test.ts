import { describe, it, expect } from "@jest/globals";
import { programEnv, splitProgramEnv } from "../src/providers/program-env.js";
import {
  resourceSecretRefs,
  resourcesProgramEnv,
} from "../src/providers/resources/index.js";
import {
  accessProvider,
  usesPrivateNetwork,
} from "../src/providers/access/index.js";
import { ignoredInputs } from "../src/providers/ignored-inputs.js";
import { freshSpec, TEST_SECRETS } from "./helpers/specs.js";

describe("the program's environment is what each seam declares", () => {
  it("collects compute, ingress, dns and resources; an unresolved value is left out rather than set empty", () => {
    const spec = freshSpec();
    const env = programEnv(spec, TEST_SECRETS);
    expect(env.HCLOUD_TOKEN).toBe(TEST_SECRETS.hetznerToken);
    expect(env.CLOUDFLARE_API_TOKEN).toBe(TEST_SECRETS.cloudflareApiKey);
    expect(Object.values(env).every((v) => typeof v === "string" && v)).toBe(
      true,
    );
    expect(programEnv(spec, {})).toEqual({});
  });

  it("two seams naming one variable must agree: different values are refused naming both, the same value passes", () => {
    const spec = freshSpec({
      dns: { zones: ["acme.example"], tokenFrom: "secret:dnsToken" },
      resources: { r2: [{ name: "b" }], upstash: [] },
    } as never);
    expect(() =>
      programEnv(spec, { ...TEST_SECRETS, dnsToken: "another" }),
    ).toThrow(
      "ingress and dns resolve CLOUDFLARE_API_TOKEN to different values, but the program holds one credential per provider",
    );
    expect(
      programEnv(spec, {
        ...TEST_SECRETS,
        dnsToken: TEST_SECRETS.cloudflareApiKey!,
      }).CLOUDFLARE_API_TOKEN,
    ).toBe(TEST_SECRETS.cloudflareApiKey);
  });

  it("the database management credential is read and set only when the program CREATES a database", () => {
    const none = freshSpec();
    expect(resourceSecretRefs(none)).toEqual([]);
    expect(resourcesProgramEnv(none, () => "x")).toEqual({});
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
    expect(resourceSecretRefs(existing)).toEqual([]);
    expect(resourcesProgramEnv(existing, () => "x")).toEqual({});
    const create = freshSpec({
      resources: { r2: [], upstash: [{ name: "cache" }] },
    } as never);
    expect(resourceSecretRefs(create)).toHaveLength(2);
    expect(resourcesProgramEnv(create, (ref) => `v(${ref})`)).toEqual({
      UPSTASH_EMAIL: expect.stringMatching(/^v\(secret:/),
      UPSTASH_API_KEY: expect.stringMatching(/^v\(secret:/),
    });
  });
});

describe("the state's home and the resources share one environment", () => {
  it("a variable only the resources need, or both need with one value, is set", () => {
    expect(
      splitProgramEnv(
        "h",
        { HCLOUD_TOKEN: "a", AWS_REGION: "eu-west-1" },
        {
          AWS_REGION: "eu-west-1",
        },
      ),
    ).toEqual({
      envVars: { HCLOUD_TOKEN: "a", AWS_REGION: "eu-west-1" },
      secrets: {},
    });
  });

  it("a token the home also needs with ANOTHER value stays the home's; the resource one travels in the program's secrets", () => {
    const r = splitProgramEnv(
      "h",
      { CLOUDFLARE_API_TOKEN: "resources" },
      { CLOUDFLARE_API_TOKEN: "state", CLOUDFLARE_DEFAULT_ACCOUNT_ID: "acct" },
    );
    expect(r.envVars).toEqual({
      CLOUDFLARE_API_TOKEN: "state",
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: "acct",
    });
    expect(Object.values(r.secrets)).toEqual(["resources"]);
  });

  it("a variable with no route of its own is refused rather than the home's value silently winning (a state bucket in one region, a host in another)", () => {
    expect(() =>
      splitProgramEnv(
        "h",
        { AWS_REGION: "eu-west-1" },
        {
          AWS_REGION: "us-east-1",
        },
      ),
    ).toThrow(
      "host h: the state's home and the host's resources need different values for AWS_REGION",
    );
  });
});

describe("the access seam", () => {
  it("answers whether machines join a private network, for both providers", () => {
    const tailnet = freshSpec();
    expect(accessProvider(tailnet).id).toBe("tailscale");
    expect(usesPrivateNetwork(tailnet)).toBe(true);
    expect(usesPrivateNetwork({ access: { provider: "ssh-direct" } })).toBe(
      false,
    );
  });
});

describe("ignored inputs are declared by the provider that owns the type", () => {
  it("a server's first-boot inputs and a tunnel's write-only secret, and nothing for a type nobody declared", () => {
    expect(ignoredInputs("hcloud:index/server:Server")).toContain("userData");
    expect(ignoredInputs("aws:ec2/instance:Instance")).toEqual([
      "userData",
      "ami",
    ]);
    expect(
      ignoredInputs(
        "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared",
      ),
    ).toEqual(["tunnelSecret"]);
    expect(ignoredInputs("cloudflare:index/dnsRecord:DnsRecord")).toEqual([]);
  });
});
