import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import * as path from "node:path";
import {
  AwsSecretsManager,
  defaultSecretsPrefix,
} from "../src/providers/secrets/aws-secrets-manager.ts";
import { MissingSecretsError } from "../src/providers/secrets/types.ts";
import { openState } from "../src/host/state.ts";
import { secretsProvider } from "../src/host/secrets.ts";
import {
  secretsList,
  secretsRemove,
  secretsSet,
} from "../src/host/stored-secrets.ts";
import type { HostEngineDeps } from "../src/host/deps.ts";
import { clearOidcSessions } from "../src/providers/state/aws-oidc.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import { run } from "../src/cli.ts";
import type { FetchLike } from "../src/providers/ingress/cloudflare-tunnel.ts";
import { fakeFetch, type Call, type Route } from "./helpers/fake-fetch.ts";
import { freshSpec, REPO_ROOT } from "./helpers/specs.ts";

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
    assert.deepEqual(got, {
      hetznerToken: "tok-VALUE",
      // A multi-line value is stored as it is: no `b64:` wrapping.
      hostSshPrivateKey: "-----BEGIN\nline2\n-----END\n",
    });
    assert.equal(f.calls.length, 2);
    const c = f.calls[0]!;
    assert.equal(c.url, "https://secretsmanager.eu-west-1.amazonaws.com/");
    assert.equal(c.method, "POST");
    assert.equal(c.headers["content-type"], "application/x-amz-json-1.1");
    assert.equal(c.headers["x-amz-security-token"], CREDS.AWS_SESSION_TOKEN);
    assert.equal(c.headers["x-amz-date"], "20261203T100000Z");
    assert.match(
      c.headers.authorization!,
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE0000000\/20261203\/eu-west-1\/secretsmanager\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/,
    );
    // The key itself is never sent.
    assert.ok(!JSON.stringify(c).includes(CREDS.AWS_SECRET_ACCESS_KEY));
  });

  it("every missing name is ONE error naming all of them; any other refusal is the service's own", async () => {
    const store = new Map([["orchestrator/acme/a", "1"]]);
    const p = make(store, fakeFetch([secretsManager(store)]).fetch);
    await assert.rejects(p.resolve(["a", "b", "c"]), {
      name: "MissingSecretsError",
      missing: ["b", "c"],
    });
    await assert.rejects(p.resolve(["b"]), MissingSecretsError);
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
    await assert.rejects(denied.resolve(["a"]), {
      message:
        /aws-secrets-manager GetSecretValue failed \(AccessDeniedException: not authorized/,
    });
  });

  it("an empty value is a missing one, as in every other store", async () => {
    const store = new Map([["orchestrator/acme/a", ""]]);
    await assert.rejects(
      make(store, fakeFetch([secretsManager(store)]).fetch).resolve(["a"]),
      MissingSecretsError,
    );
  });

  it("set creates the secret and puts a new version on an existing one; the value is only in the request body", async () => {
    const store = new Map<string, string>();
    const f = fakeFetch([secretsManager(store)]);
    const p = make(store, f.fetch, { kmsKeyId: "alias/orchestrator" });
    await p.set("NAME__alice", "first");
    assert.equal(store.get("orchestrator/acme/NAME__alice"), "first");
    await p.set("NAME__alice", "second");
    assert.equal(store.get("orchestrator/acme/NAME__alice"), "second");
    assert.deepEqual(
      f.calls.map((c) => c.headers["x-amz-target"]),
      [
        "secretsmanager.CreateSecret",
        "secretsmanager.CreateSecret",
        "secretsmanager.PutSecretValue",
      ],
    );
    assert.equal(JSON.parse(f.calls[0]!.body!).KmsKeyId, "alias/orchestrator");
    assert.equal(JSON.parse(f.calls[2]!.body!).KmsKeyId, undefined);
    for (const c of f.calls)
      assert.ok(!JSON.stringify({ ...c, body: undefined }).includes("first"));
    await assert.rejects(p.set("has space", "x"), {
      message: /cannot be stored in Secrets Manager/,
    });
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
    assert.deepEqual(names, ["NAME__alice", "a", "b", "c", "d"]);
    assert.ok(f.calls.length > 2);
    // No value is ever asked for.
    assert.equal(
      f.calls.every((c) => c.headers["x-amz-target"]?.endsWith("ListSecrets")),
      true,
    );
  });

  it("holds no credentials until a request needs them, and names what is missing", async () => {
    const p = make(new Map(), fakeFetch([]).fetch, { env: () => ({}) });
    assert.ok(p.describe().includes("orchestrator/acme/<NAME>"));
    await assert.rejects(p.list(), { message: /holds no AWS credentials/ });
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
    assert.deepEqual(await p.resolve(["a"]), { a: "1" });
    assert.equal(f.calls[0]!.url, "https://mock.test/");
    assert.equal(f.calls[0]!.headers["x-amz-security-token"], undefined);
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
    assert.equal(r.success, true);
    assert.equal(
      defaultSecretsPrefix({ id: "acme-dev" }),
      "orchestrator/acme-dev",
    );
  });

  it("refuses the provider without its block, the block on another provider, a bad region or prefix", () => {
    assert.ok(
      messages(withSecrets({ provider: "aws-secrets-manager" })).includes(
        "needs an `awsSecretsManager` block",
      ),
    );
    assert.ok(
      messages(
        withSecrets({
          provider: "orchestrator",
          awsSecretsManager: { region: "eu-west-1" },
        }),
      ).includes("belongs to `secrets.provider: aws-secrets-manager`"),
    );
    assert.ok(
      messages(
        withSecrets({
          provider: "aws-secrets-manager",
          awsSecretsManager: { region: "nowhere" },
        }),
      ).includes("an AWS region"),
    );
    for (const prefix of ["/lead", "trail/", "has space", ""])
      assert.equal(
        withSecrets({
          provider: "aws-secrets-manager",
          awsSecretsManager: { region: "eu-west-1", prefix },
        }).success,
        false,
      );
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
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes("OK"), out.join("\n"));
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
      backend: "s3",
      bucket: "acme-state",
      region: "eu-west-1",
      app: "acme-hosts",
      oidc: { roleArn: "arn:aws:iam::123456789012:role/orchestrator-state" },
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
    assert.equal(store.get("acme/hosts/hetznerToken"), "tok");
    assert.deepEqual(await secretsList(spec, d), ["hetznerToken"]);
    const smCall = calls.find((c) => c.url.includes("secretsmanager."))!;
    assert.ok(
      smCall.headers.authorization?.includes("Credential=ASIAROLESESSION000/"),
      smCall.headers.authorization,
    );
    assert.equal(smCall.headers["x-amz-security-token"], "role-session-token");
  });

  it("`secrets remove` deletes the secret at once", async () => {
    const store = new Map([
      ["acme/hosts/OLD_KEY", "1"],
      ["acme/hosts/x", "2"],
    ]);
    const { d } = deps(store);
    await secretsRemove(spec, "OLD_KEY", "remove OLD_KEY", d);
    assert.deepEqual([...store.keys()], ["acme/hosts/x"]);
  });

  it("secretsProvider builds the provider the spec names", async () => {
    const store = new Map([["acme/hosts/x", "1"]]);
    const { d } = deps(store);
    const state = await openState(spec, d);
    const p = secretsProvider(spec, d, state);
    assert.equal(p.kind, "aws-secrets-manager");
    assert.deepEqual(await p.resolve(["x"]), { x: "1" });
  });
});
