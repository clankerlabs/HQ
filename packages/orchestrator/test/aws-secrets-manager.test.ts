import * as path from "node:path";
import {
  AwsSecretsManager,
  defaultSecretsPrefix,
} from "../src/providers/secrets/aws-secrets-manager.js";
import { MissingSecretsError } from "../src/providers/secrets/types.js";
import {
  openState,
  secretsProvider,
  secretsList,
  secretsRemove,
  secretsSet,
  type HostEngineDeps,
} from "../src/host/engine.js";
import { clearOidcSessions } from "../src/providers/state/aws-oidc.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { run } from "../src/cli.js";
import type { FetchLike } from "../src/providers/ingress/cloudflare-tunnel.js";
import { fakeFetch, type Call, type Route } from "./helpers/fake-fetch.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";

/**
 * `secrets.provider: aws-secrets-manager` against an in-memory Secrets Manager
 * (the JSON protocol: `X-Amz-Target`, signed requests, error codes in
 * `__type`). What a real account says about the IAM policy, the key policy and
 * the quotas is not here: only a real account can say.
 */
const CREDS = {
  AWS_ACCESS_KEY_ID: "AKIAEXAMPLE0000000",
  AWS_SECRET_ACCESS_KEY: "example-secret-access-key",
  AWS_SESSION_TOKEN: "example-session-token",
};

/** The service: a map of ids to values, answering the four calls the provider makes. */
function secretsManager(
  store: Map<string, string>,
  opts: { pageSize?: number; deleted?: string[] } = {},
): Route {
  return (c: Call) => {
    if (!c.url.includes("secretsmanager.")) return undefined;
    const target = c.headers["x-amz-target"];
    const body = JSON.parse(c.body ?? "{}") as Record<string, unknown>;
    const fail = (type: string, message: string, status = 400) => ({
      status,
      body: { __type: type, message },
    });
    switch (target) {
      case "secretsmanager.GetSecretValue": {
        const v = store.get(body.SecretId as string);
        return v === undefined
          ? fail("ResourceNotFoundException", "Secrets Manager can't find it")
          : { body: { Name: body.SecretId, SecretString: v } };
      }
      case "secretsmanager.CreateSecret": {
        const id = body.Name as string;
        if (store.has(id))
          return fail("ResourceExistsException", "already exists");
        store.set(id, body.SecretString as string);
        return { body: { Name: id } };
      }
      case "secretsmanager.DeleteSecret": {
        // Without this the name stays taken until AWS's recovery window ends.
        if (body.ForceDeleteWithoutRecovery !== true)
          throw new Error("the secret would only be scheduled for deletion");
        store.delete(body.SecretId as string);
        return { body: {} };
      }
      case "secretsmanager.PutSecretValue": {
        const id = body.SecretId as string;
        if (!store.has(id)) return fail("ResourceNotFoundException", "no");
        store.set(id, body.SecretString as string);
        return { body: { Name: id } };
      }
      case "secretsmanager.ListSecrets": {
        const filter = (body.Filters as { Values: string[] }[])[0]!.Values[0]!;
        const all = [...store.keys(), ...(opts.deleted ?? [])]
          .filter((n) => n.startsWith(filter))
          .sort();
        const size = opts.pageSize ?? 100;
        const from = Number(body.NextToken ?? 0);
        const page = all.slice(from, from + size);
        return {
          body: {
            SecretList: page.map((Name) => ({
              Name,
              ...(opts.deleted?.includes(Name) ? { DeletedDate: 1 } : {}),
            })),
            ...(from + size < all.length
              ? { NextToken: String(from + size) }
              : {}),
          },
        };
      }
    }
    return fail("UnknownOperationException", String(target));
  };
}

const make = (
  store: Map<string, string>,
  fetch: FetchLike,
  extra: Partial<ConstructorParameters<typeof AwsSecretsManager>[0]> = {},
) =>
  new AwsSecretsManager({
    region: "eu-west-1",
    prefix: "orchestrator/acme",
    env: () => CREDS,
    fetch,
    now: () => new Date("2026-12-03T10:00:00Z"),
    ...extra,
  });

describe("the aws-secrets-manager provider", () => {
  it("reads each name as the secret `<prefix>/<NAME>`, with a signed, role-session request", async () => {
    const store = new Map([
      ["orchestrator/acme/hetznerToken", "tok-VALUE"],
      ["orchestrator/acme/hostSshPrivateKey", "-----BEGIN\nline2\n-----END\n"],
    ]);
    const f = fakeFetch([secretsManager(store)]);
    const got = await make(store, f.fetch).resolve([
      "hetznerToken",
      "hostSshPrivateKey",
      "hetznerToken",
    ]);
    expect(got).toEqual({
      hetznerToken: "tok-VALUE",
      // A multi-line value is stored as it is: no `b64:` wrapping.
      hostSshPrivateKey: "-----BEGIN\nline2\n-----END\n",
    });
    expect(f.calls).toHaveLength(2);
    const c = f.calls[0]!;
    expect(c.url).toBe("https://secretsmanager.eu-west-1.amazonaws.com/");
    expect(c.method).toBe("POST");
    expect(c.headers["content-type"]).toBe("application/x-amz-json-1.1");
    expect(c.headers["x-amz-security-token"]).toBe(CREDS.AWS_SESSION_TOKEN);
    expect(c.headers["x-amz-date"]).toBe("20261203T100000Z");
    expect(c.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE0000000\/20261203\/eu-west-1\/secretsmanager\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/,
    );
    // The key itself is never sent.
    expect(JSON.stringify(c)).not.toContain(CREDS.AWS_SECRET_ACCESS_KEY);
  });

  it("every missing name is ONE error naming all of them; any other refusal is the service's own", async () => {
    const store = new Map([["orchestrator/acme/a", "1"]]);
    const p = make(store, fakeFetch([secretsManager(store)]).fetch);
    await expect(p.resolve(["a", "b", "c"])).rejects.toMatchObject({
      name: "MissingSecretsError",
      missing: ["b", "c"],
    });
    await expect(p.resolve(["b"])).rejects.toBeInstanceOf(MissingSecretsError);
    const denied = make(
      store,
      fakeFetch([
        () => ({
          status: 400,
          body: {
            __type: "AccessDeniedException",
            message: "not authorized to perform secretsmanager:GetSecretValue",
          },
        }),
      ]).fetch,
    );
    await expect(denied.resolve(["a"])).rejects.toThrow(
      "aws-secrets-manager GetSecretValue failed (AccessDeniedException: not authorized",
    );
  });

  it("an empty value is a missing one, as in every other store", async () => {
    const store = new Map([["orchestrator/acme/a", ""]]);
    await expect(
      make(store, fakeFetch([secretsManager(store)]).fetch).resolve(["a"]),
    ).rejects.toBeInstanceOf(MissingSecretsError);
  });

  it("set creates the secret and puts a new version on an existing one; the value is only in the request body", async () => {
    const store = new Map<string, string>();
    const f = fakeFetch([secretsManager(store)]);
    const p = make(store, f.fetch, { kmsKeyId: "alias/orchestrator" });
    await p.set("NAME__alice", "first");
    expect(store.get("orchestrator/acme/NAME__alice")).toBe("first");
    await p.set("NAME__alice", "second");
    expect(store.get("orchestrator/acme/NAME__alice")).toBe("second");
    expect(f.calls.map((c) => c.headers["x-amz-target"])).toEqual([
      "secretsmanager.CreateSecret",
      "secretsmanager.CreateSecret",
      "secretsmanager.PutSecretValue",
    ]);
    expect(JSON.parse(f.calls[0]!.body!).KmsKeyId).toBe("alias/orchestrator");
    expect(JSON.parse(f.calls[2]!.body!).KmsKeyId).toBeUndefined();
    for (const c of f.calls)
      expect(JSON.stringify({ ...c, body: undefined })).not.toContain("first");
    await expect(p.set("has space", "x")).rejects.toThrow(
      "cannot be stored in Secrets Manager",
    );
  });

  it("list pages to its end, shows names after the prefix only, and leaves out a deleted secret", async () => {
    const store = new Map(
      ["b", "a", "NAME__alice", "c", "d"].map(
        (n) => [`orchestrator/acme/${n}`, "v"] as [string, string],
      ),
    );
    store.set("orchestrator/acme-other/x", "v");
    store.set("orchestrator/acme/deep/er", "v");
    const f = fakeFetch([
      secretsManager(store, {
        pageSize: 2,
        deleted: ["orchestrator/acme/gone"],
      }),
    ]);
    const names = await make(store, f.fetch).list();
    expect(names).toEqual(["NAME__alice", "a", "b", "c", "d"]);
    expect(f.calls.length).toBeGreaterThan(2);
    // No value is ever asked for.
    expect(
      f.calls.every((c) => c.headers["x-amz-target"]?.endsWith("ListSecrets")),
    ).toBe(true);
  });

  it("holds no credentials until a request needs them, and names what is missing", async () => {
    const p = make(new Map(), fakeFetch([]).fetch, { env: () => ({}) });
    expect(p.describe()).toContain("orchestrator/acme/<NAME>");
    await expect(p.list()).rejects.toThrow(/holds no AWS credentials/);
  });

  it("goes to a stated endpoint (a mock, a private endpoint) and, without a session token, signs without one", async () => {
    const store = new Map([["orchestrator/acme/a", "1"]]);
    const f = fakeFetch([
      (c) =>
        c.url === "https://mock.test/"
          ? secretsManager(store)({ ...c, url: "secretsmanager." })
          : undefined,
    ]);
    const p = make(store, f.fetch, {
      env: () => ({
        AWS_ACCESS_KEY_ID: CREDS.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: CREDS.AWS_SECRET_ACCESS_KEY,
        AWS_ENDPOINT_URL: "https://mock.test/",
      }),
    });
    await expect(p.resolve(["a"])).resolves.toEqual({ a: "1" });
    expect(f.calls[0]!.url).toBe("https://mock.test/");
    expect(f.calls[0]!.headers["x-amz-security-token"]).toBeUndefined();
  });
});

describe("the host spec", () => {
  const base = JSON.parse(JSON.stringify(freshSpec())) as HostSpecInput;
  const withSecrets = (secrets: unknown) =>
    HostSpecSchema.safeParse({ ...base, secrets });
  const messages = (r: ReturnType<typeof withSecrets>) =>
    r.success ? "" : r.error.issues.map((i) => i.message).join("\n");

  it("takes the provider with its block, and the prefix defaults to the host's", () => {
    const r = withSecrets({
      provider: "aws-secrets-manager",
      awsSecretsManager: { region: "eu-west-1" },
    });
    expect(r.success).toBe(true);
    expect(defaultSecretsPrefix({ id: "acme-dev" })).toBe(
      "orchestrator/acme-dev",
    );
  });

  it("refuses the provider without its block, the block on another provider, a bad region or prefix", () => {
    expect(
      messages(withSecrets({ provider: "aws-secrets-manager" })),
    ).toContain("needs an `awsSecretsManager` block");
    expect(
      messages(
        withSecrets({
          provider: "orchestrator",
          awsSecretsManager: { region: "eu-west-1" },
        }),
      ),
    ).toContain("belongs to `secrets.provider: aws-secrets-manager`");
    expect(
      messages(
        withSecrets({
          provider: "aws-secrets-manager",
          awsSecretsManager: { region: "nowhere" },
        }),
      ),
    ).toContain("an AWS region");
    for (const prefix of ["/lead", "trail/", "has space", ""])
      expect(
        withSecrets({
          provider: "aws-secrets-manager",
          awsSecretsManager: { region: "eu-west-1", prefix },
        }).success,
      ).toBe(false);
  });

  it("`orchestrator validate` accepts the example host that holds no key", async () => {
    const out: string[] = [];
    const code = await run(
      [
        "validate",
        path.join(REPO_ROOT, "examples", ".hq", "factory.yml"),
        "--host",
        path.join(REPO_ROOT, "examples", ".hq", "hosts", "aws-oidc.yml"),
        "--offline",
      ],
      { out: (s) => out.push(s), err: (s) => out.push(s), env: {} },
    );
    expect({ code, out: out.join("\n") }).toEqual({
      code: 0,
      out: expect.stringContaining("OK"),
    });
  });
});

describe("through the engine", () => {
  beforeEach(() => clearOidcSessions());
  const spec = HostSpecSchema.parse({
    ...JSON.parse(JSON.stringify(freshSpec())),
    secrets: {
      provider: "aws-secrets-manager",
      awsSecretsManager: { region: "eu-west-1", prefix: "acme/hosts" },
    },
    state: {
      provider: "orchestrator",
      orchestrator: {
        backend: "s3",
        region: "eu-west-1",
        app: "acme-hosts",
        oidc: { roleArn: "arn:aws:iam::123456789012:role/orchestrator-state" },
      },
    },
    machine: { provider: "existing" },
    runtime: "compose",
    transport: {
      provider: "ssh",
      ssh: { address: "198.51.100.7", user: "ubuntu" },
    },
  });

  const deps = (store: Map<string, string>) => {
    const f = fakeFetch([
      (c) =>
        c.url.startsWith("https://token.actions.test/")
          ? { body: { value: "jwt" } }
          : undefined,
      (c) =>
        c.url.startsWith("https://sts.")
          ? {
              body: {
                AssumeRoleWithWebIdentityResponse: {
                  AssumeRoleWithWebIdentityResult: {
                    Credentials: {
                      AccessKeyId: "ASIAROLESESSION000",
                      SecretAccessKey: "role-secret-key-VALUE",
                      SessionToken: "role-session-token",
                      Expiration: 4102444800,
                    },
                  },
                },
              },
            }
          : undefined,
      secretsManager(store),
    ]);
    const d = {
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer",
      },
      fetch: f.fetch,
      log: () => undefined,
    } as unknown as HostEngineDeps;
    return { d, calls: f.calls };
  };

  it("`secrets set` and `secrets list` use the role the state opened with: no key anywhere", async () => {
    const store = new Map<string, string>();
    const { d, calls } = deps(store);
    await secretsSet(spec, "hetznerToken", "tok", d);
    expect(store.get("acme/hosts/hetznerToken")).toBe("tok");
    expect(await secretsList(spec, d)).toEqual(["hetznerToken"]);
    const smCall = calls.find((c) => c.url.includes("secretsmanager."))!;
    expect(smCall.headers.authorization).toContain(
      "Credential=ASIAROLESESSION000/",
    );
    expect(smCall.headers["x-amz-security-token"]).toBe("role-session-token");
  });

  it("`secrets remove` deletes the secret at once", async () => {
    const store = new Map([
      ["acme/hosts/OLD_KEY", "1"],
      ["acme/hosts/x", "2"],
    ]);
    const { d } = deps(store);
    await secretsRemove(spec, "OLD_KEY", "remove OLD_KEY", d);
    expect([...store.keys()]).toEqual(["acme/hosts/x"]);
  });

  it("secretsProvider builds the provider the spec names", async () => {
    const store = new Map([["acme/hosts/x", "1"]]);
    const { d } = deps(store);
    const state = await openState(spec, d);
    const p = secretsProvider(spec, d, state);
    expect(p.kind).toBe("aws-secrets-manager");
    await expect(p.resolve(["x"])).resolves.toEqual({ x: "1" });
  });
});
