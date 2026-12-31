import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir } from "@clankerlabs/common/testing";
import { brokenInfra } from "./helpers/fake-infra.ts";
import { assertStateOutlivesRun, stateFor } from "../src/infra/state.ts";
import { hostDown } from "../src/host/down.ts";
import { hostUp } from "../src/host/up.ts";
import { openState } from "../src/host/state.ts";
import {
  assumeRoleWithWebIdentity,
  clearOidcSessions,
  oidcSession,
  runnerIdentityToken,
  stsEndpoint,
} from "../src/providers/state/aws-oidc.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import { run } from "../src/cli.ts";
import { fakeFetch, type Route } from "./helpers/fake-fetch.ts";
import { freshSpec, REPO_ROOT } from "./helpers/specs.ts";

/**
 * `state.oidc` — the AWS state home opened with a role the runner
 * assumes through its identity token, so no key is held anywhere. The token
 * service and the runner's token endpoint are faked; whether a real role's
 * trust policy accepts the token is what only a real account can say.
 */
const ROLE = "arn:aws:iam::123456789012:role/orchestrator-state";
const base = JSON.parse(JSON.stringify(freshSpec())) as HostSpecInput;
const awsInput = (
  oidc: unknown = { roleArn: ROLE },
  over: Record<string, unknown> = {},
): HostSpecInput =>
  ({
    ...base,
    state: {
      backend: "s3",
      bucket: "acme-state",
      region: "eu-west-1",
      app: "acme-hosts",
      ...(oidc === null ? {} : { oidc }),
    },
    ...over,
  }) as HostSpecInput;

const GITHUB_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/id?api=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-bearer",
};

const idToken: Route = (c) =>
  c.url.startsWith("https://token.actions.test/")
    ? { body: { value: "jwt.header.payload.signature" } }
    : undefined;

const sts = (
  creds = {
    AccessKeyId: "ASIAEXAMPLEKEY12345",
    SecretAccessKey: "secret-access-key-VALUE",
    SessionToken: "session-token-VALUE",
    Expiration: 4102444800,
  },
): Route => {
  return (c) =>
    c.url.startsWith("https://sts.")
      ? {
          body: {
            AssumeRoleWithWebIdentityResponse: {
              AssumeRoleWithWebIdentityResult: { Credentials: creds },
            },
          },
        }
      : undefined;
};

beforeEach(() => clearOidcSessions());

describe("state.oidc: the schema", () => {
  const messages = (input: HostSpecInput) => {
    const r = HostSpecSchema.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };

  it("accepts a role on the aws home, defaults the audience, and keeps every other spec as it was", () => {
    const spec = HostSpecSchema.parse(awsInput());
    assert.deepEqual(spec.state.oidc, {
      roleArn: ROLE,
      audience: "sts.amazonaws.com",
    });
    // No `oidc` key appears on a spec that did not write one.
    assert.ok(!("oidc" in freshSpec().state));
    assert.ok(!("oidc" in HostSpecSchema.parse(awsInput(null)).state));
  });

  it("refuses it on any home but aws", () => {
    const cloudflare = awsInput();
    cloudflare.state = {
      backend: "r2",
      accountId: "1234567890abcdef1234567890abcdef",
      oidc: { roleArn: ROLE },
    } as never;
    assert.ok(
      messages(cloudflare)
        .join("\n")
        .includes(
          "`state.oidc` assumes an AWS role: it belongs to `state.backend: s3`",
        ),
    );
    const local = awsInput();
    local.state = {
      backend: "file",
      oidc: { roleArn: ROLE },
    } as never;
    assert.ok(messages(local).join("\n").includes("belongs to"));
  });

  it("refuses something that is not a role ARN, an unknown key, and a stored key beside the role", () => {
    for (const roleArn of [
      "arn:aws:iam::123:role/x",
      "arn:aws:iam::123456789012:user/x",
      "orchestrator-state",
    ])
      assert.ok(
        messages(awsInput({ roleArn })).join("\n").includes("an IAM role ARN"),
      );
    assert.equal(messages(awsInput({ roleArn: ROLE, secret: "x" })).length, 1);

    const keyed = awsInput(
      { roleArn: ROLE },
      {
        machine: {
          provider: "aws",
          aws: {
            region: "eu-west-1",
            credentialsFrom: {
              accessKeyId: "secret:awsAccessKeyId",
              secretAccessKey: "secret:awsSecretAccessKey",
            },
          },
          firewall: { web: true },
        },
        runtime: "compose",
        transport: { provider: "ssh" },
        ingress: { provider: "direct", tls: { email: "ops@acme.example" } },
        dns: {
          provider: "route53",
          zones: ["acme.example"],
          route53: { hostedZoneId: "Z0123456789ABCDEFGHIJ" },
        },
      },
    );
    assert.ok(
      messages(keyed).join("\n").includes("drop `machine.aws.credentialsFrom`"),
    );
  });
});

describe("the runner's identity token", () => {
  it("GitHub Actions: asks the job's endpoint for the audience with the job's bearer", async () => {
    const f = fakeFetch([idToken]);
    const token = await runnerIdentityToken(
      GITHUB_ENV,
      f.fetch,
      "sts.amazonaws.com",
    );
    assert.equal(token, "jwt.header.payload.signature");
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.calls[0]!.url,
      "https://token.actions.test/id?api=1&audience=sts.amazonaws.com",
    );
    assert.equal(f.calls[0]!.headers.authorization, "Bearer runner-bearer");
  });

  it("any other runner: the token file the AWS tooling names", async () => {
    const dir = tempDir("oidc-");
    const file = path.join(dir, "token");
    fs.writeFileSync(file, "projected.jwt\n");
    const f = fakeFetch([]);
    assert.equal(
      await runnerIdentityToken(
        { AWS_WEB_IDENTITY_TOKEN_FILE: file },
        f.fetch,
        "x",
      ),
      "projected.jwt",
    );
    assert.deepEqual(f.calls, []);
    fs.writeFileSync(file, "\n");
    await assert.rejects(
      runnerIdentityToken({ AWS_WEB_IDENTITY_TOKEN_FILE: file }, f.fetch, "x"),
      { message: /is empty/ },
    );
    await assert.rejects(
      runnerIdentityToken(
        { AWS_WEB_IDENTITY_TOKEN_FILE: path.join(dir, "missing") },
        f.fetch,
        "x",
      ),
      { message: /cannot be read/ },
    );
  });

  it("no token source names the permission that gives one; a refusal or a bad answer is an error", async () => {
    await assert.rejects(runnerIdentityToken({}, fakeFetch([]).fetch, "x"), {
      message: /id-token: write/,
    });
    await assert.rejects(
      runnerIdentityToken(
        GITHUB_ENV,
        fakeFetch([() => ({ status: 403, body: {} })]).fetch,
        "x",
      ),
      { message: /HTTP 403/ },
    );
    await assert.rejects(
      runnerIdentityToken(
        GITHUB_ENV,
        fakeFetch([() => ({ body: "<html>" })]).fetch,
        "x",
      ),
      { message: /not JSON/ },
    );
    await assert.rejects(
      runnerIdentityToken(
        GITHUB_ENV,
        fakeFetch([() => ({ body: {} })]).fetch,
        "x",
      ),
      { message: /no token/ },
    );
  });
});

describe("the token service", () => {
  const settings = {
    roleArn: ROLE,
    audience: "sts.amazonaws.com",
    sessionName: "orchestrator-acme",
  };

  it("is called unsigned with the token as the proof, and answers the credential triple", async () => {
    const f = fakeFetch([sts()]);
    const got = await assumeRoleWithWebIdentity({
      settings,
      region: "eu-west-1",
      token: "the-jwt",
      fetch: f.fetch,
      env: {},
    });
    assert.equal(f.calls.length, 1);
    const call = f.calls[0]!;
    assert.equal(call.url, "https://sts.eu-west-1.amazonaws.com/");
    assert.equal(call.method, "POST");
    assert.equal(call.headers.authorization, undefined);
    const form = new URLSearchParams(call.body);
    assert.deepEqual(Object.fromEntries(form), {
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: ROLE,
      RoleSessionName: "orchestrator-acme",
      WebIdentityToken: "the-jwt",
    });
    assert.deepEqual(got.credentials, {
      AWS_ACCESS_KEY_ID: "ASIAEXAMPLEKEY12345",
      AWS_SECRET_ACCESS_KEY: "secret-access-key-VALUE",
      AWS_SESSION_TOKEN: "session-token-VALUE",
    });
    assert.equal(got.expiresAt, 4102444800 * 1000);
  });

  it("goes to the role's partition, or to a stated endpoint (a mock, a private endpoint)", () => {
    assert.equal(
      stsEndpoint(ROLE, "cn-north-1", {}),
      "https://sts.cn-north-1.amazonaws.com/",
    );
    assert.equal(
      stsEndpoint("arn:aws-cn:iam::123456789012:role/r", "cn-north-1", {}),
      "https://sts.cn-north-1.amazonaws.com.cn/",
    );
    assert.equal(
      stsEndpoint(ROLE, "eu-west-1", {
        AWS_ENDPOINT_URL: "https://mock.test",
        AWS_ENDPOINT_URL_STS: "https://sts.mock.test",
      }),
      "https://sts.mock.test",
    );
    assert.equal(
      stsEndpoint(ROLE, "eu-west-1", { AWS_ENDPOINT_URL: "https://mock.test" }),
      "https://mock.test",
    );
  });

  it("a refusal names the role, the audience and the trust policy, and never the token", async () => {
    const f = fakeFetch([
      () => ({
        status: 403,
        body: {
          Error: {
            Code: "AccessDenied",
            Message: "Not authorized to perform sts:AssumeRoleWithWebIdentity",
          },
        },
      }),
    ]);
    const err = await assumeRoleWithWebIdentity({
      settings,
      region: "eu-west-1",
      token: "SECRET-JWT",
      fetch: f.fetch,
      env: {},
    }).catch((e: Error) => e);
    assert.ok(String(err).includes("HTTP 403, AccessDenied"));
    assert.ok(String(err).includes(ROLE));
    assert.ok(String(err).includes("trust policy"));
    assert.ok(!String(err).includes("SECRET-JWT"));
    await assert.rejects(
      assumeRoleWithWebIdentity({
        settings,
        region: "eu-west-1",
        token: "t",
        fetch: fakeFetch([() => ({ body: {} })]).fetch,
        env: {},
      }),
      { message: /held no credentials/ },
    );
  });

  it("a session is kept for the process and renewed before it ends", async () => {
    const f = fakeFetch([
      idToken,
      sts({
        AccessKeyId: "ASIAEXAMPLEKEY12345",
        SecretAccessKey: "secret-access-key-VALUE",
        SessionToken: "session-token-VALUE",
        Expiration: 2_000_000, // epoch seconds
      }),
    ]);
    const o = {
      settings,
      region: "eu-west-1",
      fetch: f.fetch,
      env: GITHUB_ENV,
    };
    await oidcSession({ ...o, now: () => 1_000_000_000 });
    await oidcSession({ ...o, now: () => 1_500_000_000 });
    assert.equal(
      f.calls.filter((c) => c.url.startsWith("https://sts.")).length,
      1,
    );
    // Four minutes before the end is inside the renewal margin.
    await oidcSession({ ...o, now: () => 2_000_000_000 - 4 * 60 * 1000 });
    assert.equal(
      f.calls.filter((c) => c.url.startsWith("https://sts.")).length,
      2,
    );
  });
});

describe("the aws state home with a role", () => {
  const spec = HostSpecSchema.parse(awsInput({ roleArn: ROLE }));

  it("hands the binary the session triple and the region, only once the role has been assumed", async () => {
    const state = stateFor(spec, GITHUB_ENV);
    assert.equal(state.backendUrl, "s3://acme-state?region=eu-west-1");
    assert.throws(() => state.env(), { message: /has not been assumed yet/ });

    const f = fakeFetch([idToken, sts()]);
    await state.prepare!({ fetch: f.fetch });
    assert.deepEqual(state.env(), {
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "ASIAEXAMPLEKEY12345",
      AWS_SECRET_ACCESS_KEY: "secret-access-key-VALUE",
      AWS_SESSION_TOKEN: "session-token-VALUE",
    });
    // The role's session is named for the host unless the spec says otherwise.
    assert.equal(
      new URLSearchParams(f.calls.at(-1)!.body).get("RoleSessionName"),
      `orchestrator-${spec.id}`,
    );
    assert.ok(state.describe().includes(ROLE));
  });

  it("openState is the one door: it awaits the setup, then the same backend answers", async () => {
    const f = fakeFetch([idToken, sts()]);
    const state = await openState(spec, { env: GITHUB_ENV, fetch: f.fetch });
    assert.equal(state.env().AWS_SESSION_TOKEN, "session-token-VALUE");
    // A second open in the same process reuses the session: no second swap.
    await openState(spec, { env: GITHUB_ENV, fetch: f.fetch });
    assert.equal(
      f.calls.filter((c) => c.url.startsWith("https://sts.")).length,
      1,
    );
  });

  it("host up refuses a local state on a GitHub-hosted runner, where it would be created empty and thrown away", async () => {
    const local = freshSpec({
      state: { backend: "file", app: "acme-hosts" },
    } as never);
    const deps = (env: NodeJS.ProcessEnv) =>
      ({ env, fetch: fakeFetch([]).fetch }) as never;
    await assert.rejects(hostUp(local, deps({ GITHUB_ACTIONS: "true" })), {
      message: /keeps its state on one machine.*GitHub-hosted runner/,
    });
    // Reading and planning in one job is not refused, nor is a self-hosted runner.
    assert.notEqual(
      await openState(local, {
        env: { GITHUB_ACTIONS: "true" },
        fetch: fakeFetch([]).fetch,
      }),
      undefined,
    );
    // Past the refusal the run opens its stack; a seam that stops there keeps the test off the network.
    const selfHosted = {
      env: {
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "self-hosted",
        // The folder home is made on the way in: one of the test's own, not the user's.
        XDG_DATA_HOME: tempDir("state-oidc-"),
      },
      fetch: fakeFetch([]).fetch,
      automation: {
        open: async () => {
          throw new Error("stack opened");
        },
      },
    } as never;
    await assert.rejects(
      hostUp(local, selfHosted),
      (e: Error) => !/GitHub-hosted runner/.test(e.message),
    );
  });

  describe("a host that is the runner itself keeps an ephemeral state", () => {
    // The example a person writes with `init host --profile docker` (no gateway): the host
    // the CI job stands up on a hosted runner.
    const machine = (() => {
      const raw = yaml.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "examples/.hq/hosts/docker.yml"),
          "utf8",
        ),
      ) as Record<string, unknown>;
      return HostSpecSchema.parse(raw);
    })();
    const withBackend = (backend: "file" | "ephemeral") =>
      ({
        ...machine,
        state: { ...machine.state, backend },
      }) as never;
    const hostedEnv = (dir: string) => ({
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "github-hosted",
      XDG_DATA_HOME: dir,
      XDG_RUNTIME_DIR: dir,
      XDG_CONFIG_HOME: path.join(dir, "config"),
    });
    // Past the refusal the run reads its store and opens its stack; seams that stop at the first of
    // them keep the test off the network.
    const scripts: string[] = [];
    const stopAtStack = (env: NodeJS.ProcessEnv) =>
      ({
        env,
        // The machine's own transport: what the run asks the machine to do, recorded and answered.
        ssh: {
          run: async (_target: unknown, script: string) => {
            scripts.push(script);
            return "armed 2026-12-18T14:03:00Z\n";
          },
          waitReady: async () => {},
        },
        fetch: fakeFetch([]).fetch,
        log: () => {},
        infra: brokenInfra("stack opened"),
        automation: {
          open: async () => {
            throw new Error("stack opened");
          },
        },
      }) as never;
    let tmp: string;
    beforeEach(() => {
      tmp = tempDir("ephemeral-");
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it("a file state on a hosted runner is refused, and the refusal names the ephemeral state", async () => {
      await assert.rejects(
        hostUp(withBackend("file"), stopAtStack(hostedEnv(tmp))),
        { message: /GitHub-hosted runner.*backend: ephemeral/ },
      );
    });

    it("an ephemeral state is armed first, for the default life, and the run goes on to its stack", async () => {
      scripts.length = 0;
      await assert.rejects(
        hostUp(withBackend("ephemeral"), stopAtStack(hostedEnv(tmp))),
        { message: /stack opened/ },
      );
      assert.equal(scripts.length, 1);
      assert.ok(scripts[0]?.includes("+ 14400 ))"));
      assert.ok(scripts[0]?.includes("setsid sh -c"));
    });

    it("--ttl is the life it is armed for", async () => {
      scripts.length = 0;
      await assert.rejects(
        hostUp(withBackend("ephemeral"), stopAtStack(hostedEnv(tmp)), {
          ttlSeconds: 7200,
        }),
        { message: /stack opened/ },
      );
      assert.ok(scripts[0]?.includes("+ 7200 ))"));
    });

    it("a host not asked to be ephemeral is armed with nothing", async () => {
      scripts.length = 0;
      const env = {
        ...hostedEnv(tmp),
        GITHUB_ACTIONS: "",
        RUNNER_ENVIRONMENT: "",
      };
      await assert.rejects(hostUp(machine, stopAtStack(env)), {
        message: /stack opened/,
      });
      assert.deepEqual(scripts, []);
    });

    it("a host refused for its state is armed with nothing: the refusal comes first", async () => {
      scripts.length = 0;
      await assert.rejects(hostUp(machine, stopAtStack(hostedEnv(tmp))), {
        message: /GitHub-hosted runner/,
      });
      assert.deepEqual(scripts, []);
    });

    it("an ephemeral state is never asked about by the check itself", () => {
      assert.doesNotThrow(() =>
        assertStateOutlivesRun(withBackend("ephemeral"), {
          GITHUB_ACTIONS: "true",
        }),
      );
    });

    it("the command line has no flag that throws a state away", async () => {
      const err: string[] = [];
      const io = {
        out: () => {},
        err: (s: string) => err.push(s),
        env: hostedEnv(tmp),
      };
      const code = await run(
        ["host", "up", "--host", "local", "--ephemeral"],
        io as never,
      );
      assert.equal(code, 2);
      assert.match(err.join("\n"), /--ephemeral/);
    });
  });

  describe("--ttl and host down of an ephemeral host", () => {
    let tmp: string;
    let specFile: string;
    let ephemeralFile: string;
    beforeEach(() => {
      tmp = tempDir("ttl-");
      specFile = path.join(tmp, "docker.yml");
      fs.copyFileSync(
        path.join(REPO_ROOT, "examples/.hq/hosts/docker.yml"),
        specFile,
      );
      const raw = yaml.parse(fs.readFileSync(specFile, "utf8")) as {
        state: { backend: string };
      };
      raw.state.backend = "ephemeral";
      ephemeralFile = path.join(tmp, "ephemeral.yml");
      fs.writeFileSync(ephemeralFile, yaml.stringify(raw));
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cli = async (args: string[]) => {
      const err: string[] = [];
      const code = await run(args, {
        out: () => {},
        err: (s: string) => err.push(s),
        env: { XDG_CONFIG_HOME: tmp },
      } as never);
      return { code, err: err.join("\n") };
    };

    it("--ttl on a host whose state is not ephemeral is refused: a host with no end of its own has no life to set", async () => {
      const r = await cli(["host", "up", "--host", specFile, "--ttl", "2h"]);
      assert.equal(r.code, 2);
      assert.match(r.err, /--ttl.*backend: ephemeral/);
    });

    it("a --ttl that is not a duration, or is over seven days, is refused before anything is read", async () => {
      for (const ttl of ["soon", "30d"]) {
        const r = await cli([
          "host",
          "up",
          "--host",
          ephemeralFile,
          "--ttl",
          ttl,
        ]);
        assert.notEqual(r.code, 0);
        assert.match(r.err, /--ttl/);
      }
    });

    it("host converge takes no --ttl", async () => {
      const r = await cli([
        "host",
        "converge",
        "--host",
        specFile,
        "--ttl",
        "1h",
      ]);
      assert.equal(r.code, 2);
    });

    it("host down on a hosted runner is refused for a file state, and for an ephemeral one it goes on", async () => {
      const spec = HostSpecSchema.parse(
        yaml.parse(fs.readFileSync(specFile, "utf8")),
      );
      const ephemeral = HostSpecSchema.parse(
        yaml.parse(fs.readFileSync(ephemeralFile, "utf8")),
      );
      const env = {
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "github-hosted",
        XDG_CONFIG_HOME: tmp,
      };
      const deps = {
        env,
        fetch: fakeFetch([]).fetch,
        log: () => {},
        ssh: { run: async () => "", waitReady: async () => {} },
        infra: brokenInfra("stack opened"),
        automation: {
          open: async () => {
            throw new Error("stack opened");
          },
        },
      } as never;
      await assert.rejects(hostDown(spec, deps), {
        message: /GitHub-hosted runner.*backend: ephemeral/,
      });
      await assert.rejects(hostDown(ephemeral, deps), {
        message: /stack opened/,
      });
    });
  });

  it("host down refuses the same state: a removal from an empty state reports success and removes nothing", async () => {
    const local = freshSpec({
      state: { backend: "file", app: "acme-hosts" },
    } as never);
    const hosted = {
      env: { GITHUB_ACTIONS: "true" },
      fetch: fakeFetch([]).fetch,
    } as never;
    const reason = /keeps its state on one machine.*GitHub-hosted runner/;
    await assert.rejects(hostDown(local, hosted), { message: reason });
  });

  it("a spec without a role is exactly what it was: the region alone, no setup, nothing fetched", async () => {
    const plain = HostSpecSchema.parse(awsInput(null));
    const f = fakeFetch([]);
    const state = await openState(plain, { env: {}, fetch: f.fetch });
    assert.deepEqual(state.env(), {
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    assert.deepEqual(f.calls, []);
  });

  it("its credentials reach the program's one child environment and agree with the host's own AWS calls", async () => {
    const aws = HostSpecSchema.parse(
      awsInput(
        { roleArn: ROLE },
        {
          machine: {
            provider: "aws",
            aws: { region: "eu-west-1" },
            firewall: { web: true },
          },
          runtime: "compose",
          transport: { provider: "ssh" },
          ingress: { provider: "direct", tls: { email: "ops@acme.example" } },
          dns: {
            provider: "route53",
            zones: ["acme.example"],
            route53: { hostedZoneId: "Z0123456789ABCDEFGHIJ" },
          },
        },
      ),
    );
    const { programEnv, splitProgramEnv } = await import(
      "../src/providers/program-env.ts"
    );
    const state = await openState(aws, {
      env: GITHUB_ENV,
      fetch: fakeFetch([idToken, sts()]).fetch,
    });
    const split = splitProgramEnv(aws.id, programEnv(aws, {}), state.env());
    assert.equal(split.envVars.AWS_SESSION_TOKEN, "session-token-VALUE");
    assert.equal(split.envVars.AWS_REGION, "eu-west-1");
    assert.deepEqual(split.secrets, {});
  });
});

describe("`orchestrator validate` accepts an OIDC host", () => {
  it("examples/.hq/hosts/aws-oidc.yml validates with the example fleet", async () => {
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
