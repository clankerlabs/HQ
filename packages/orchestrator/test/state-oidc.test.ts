import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { assertStateOutlivesRun, stateFor } from "../src/infra/state.js";
import { hostDown, hostUp, openState } from "../src/host/engine.js";
import {
  assumeRoleWithWebIdentity,
  clearOidcSessions,
  oidcSession,
  runnerIdentityToken,
  stsEndpoint,
} from "../src/providers/state/aws-oidc.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { run } from "../src/cli.js";
import { fakeFetch, type Route } from "./helpers/fake-fetch.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";

/**
 * `state.orchestrator.oidc` — the AWS state home opened with a role the runner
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
      provider: "orchestrator",
      orchestrator: {
        backend: "s3",
        region: "eu-west-1",
        app: "acme-hosts",
        ...(oidc === null ? {} : { oidc }),
      },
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

describe("state.orchestrator.oidc: the schema", () => {
  const messages = (input: HostSpecInput) => {
    const r = HostSpecSchema.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };

  it("accepts a role on the aws home, defaults the audience, and keeps every other spec as it was", () => {
    const spec = HostSpecSchema.parse(awsInput());
    expect(spec.state.orchestrator?.oidc).toEqual({
      roleArn: ROLE,
      audience: "sts.amazonaws.com",
    });
    // No `oidc` key appears on a spec that did not write one.
    expect(freshSpec().state.orchestrator).not.toHaveProperty("oidc");
    expect(
      HostSpecSchema.parse(awsInput(null)).state.orchestrator,
    ).not.toHaveProperty("oidc");
  });

  it("refuses it on any home but aws", () => {
    const cloudflare = awsInput();
    cloudflare.state = {
      provider: "orchestrator",
      orchestrator: {
        backend: "r2",
        accountId: "1234567890abcdef1234567890abcdef",
        oidc: { roleArn: ROLE },
      },
    } as never;
    expect(messages(cloudflare).join("\n")).toContain(
      "`state.orchestrator.oidc` assumes an AWS role: it belongs to `state.orchestrator.backend: s3`",
    );
    const local = awsInput();
    local.state = {
      provider: "orchestrator",
      orchestrator: { backend: "file", oidc: { roleArn: ROLE } },
    } as never;
    expect(messages(local).join("\n")).toContain("belongs to");
  });

  it("refuses something that is not a role ARN, an unknown key, and a stored key beside the role", () => {
    for (const roleArn of [
      "arn:aws:iam::123:role/x",
      "arn:aws:iam::123456789012:user/x",
      "orchestrator-state",
    ])
      expect(messages(awsInput({ roleArn })).join("\n")).toContain(
        "an IAM role ARN",
      );
    expect(messages(awsInput({ roleArn: ROLE, secret: "x" })).length).toBe(1);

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
    expect(messages(keyed).join("\n")).toContain(
      "drop `machine.aws.credentialsFrom`",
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
    expect(token).toBe("jwt.header.payload.signature");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(
      "https://token.actions.test/id?api=1&audience=sts.amazonaws.com",
    );
    expect(f.calls[0]!.headers.authorization).toBe("Bearer runner-bearer");
  });

  it("any other runner: the token file the AWS tooling names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oidc-"));
    const file = path.join(dir, "token");
    fs.writeFileSync(file, "projected.jwt\n");
    const f = fakeFetch([]);
    await expect(
      runnerIdentityToken({ AWS_WEB_IDENTITY_TOKEN_FILE: file }, f.fetch, "x"),
    ).resolves.toBe("projected.jwt");
    expect(f.calls).toEqual([]);
    fs.writeFileSync(file, "\n");
    await expect(
      runnerIdentityToken({ AWS_WEB_IDENTITY_TOKEN_FILE: file }, f.fetch, "x"),
    ).rejects.toThrow(/is empty/);
    await expect(
      runnerIdentityToken(
        { AWS_WEB_IDENTITY_TOKEN_FILE: path.join(dir, "missing") },
        f.fetch,
        "x",
      ),
    ).rejects.toThrow(/cannot be read/);
  });

  it("no token source names the permission that gives one; a refusal or a bad answer is an error", async () => {
    await expect(
      runnerIdentityToken({}, fakeFetch([]).fetch, "x"),
    ).rejects.toThrow(/id-token: write/);
    await expect(
      runnerIdentityToken(
        GITHUB_ENV,
        fakeFetch([() => ({ status: 403, body: {} })]).fetch,
        "x",
      ),
    ).rejects.toThrow(/HTTP 403/);
    await expect(
      runnerIdentityToken(
        GITHUB_ENV,
        fakeFetch([() => ({ body: "<html>" })]).fetch,
        "x",
      ),
    ).rejects.toThrow(/not JSON/);
    await expect(
      runnerIdentityToken(
        GITHUB_ENV,
        fakeFetch([() => ({ body: {} })]).fetch,
        "x",
      ),
    ).rejects.toThrow(/no token/);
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
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0]!;
    expect(call.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBeUndefined();
    const form = new URLSearchParams(call.body);
    expect(Object.fromEntries(form)).toEqual({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: ROLE,
      RoleSessionName: "orchestrator-acme",
      WebIdentityToken: "the-jwt",
    });
    expect(got.credentials).toEqual({
      AWS_ACCESS_KEY_ID: "ASIAEXAMPLEKEY12345",
      AWS_SECRET_ACCESS_KEY: "secret-access-key-VALUE",
      AWS_SESSION_TOKEN: "session-token-VALUE",
    });
    expect(got.expiresAt).toBe(4102444800 * 1000);
  });

  it("goes to the role's partition, or to a stated endpoint (a mock, a private endpoint)", () => {
    expect(stsEndpoint(ROLE, "cn-north-1", {})).toBe(
      "https://sts.cn-north-1.amazonaws.com/",
    );
    expect(
      stsEndpoint("arn:aws-cn:iam::123456789012:role/r", "cn-north-1", {}),
    ).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
    expect(
      stsEndpoint(ROLE, "eu-west-1", {
        AWS_ENDPOINT_URL: "https://mock.test",
        AWS_ENDPOINT_URL_STS: "https://sts.mock.test",
      }),
    ).toBe("https://sts.mock.test");
    expect(
      stsEndpoint(ROLE, "eu-west-1", { AWS_ENDPOINT_URL: "https://mock.test" }),
    ).toBe("https://mock.test");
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
    expect(String(err)).toContain("HTTP 403, AccessDenied");
    expect(String(err)).toContain(ROLE);
    expect(String(err)).toContain("trust policy");
    expect(String(err)).not.toContain("SECRET-JWT");
    await expect(
      assumeRoleWithWebIdentity({
        settings,
        region: "eu-west-1",
        token: "t",
        fetch: fakeFetch([() => ({ body: {} })]).fetch,
        env: {},
      }),
    ).rejects.toThrow(/held no credentials/);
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
    expect(
      f.calls.filter((c) => c.url.startsWith("https://sts.")),
    ).toHaveLength(1);
    // Four minutes before the end is inside the renewal margin.
    await oidcSession({ ...o, now: () => 2_000_000_000 - 4 * 60 * 1000 });
    expect(
      f.calls.filter((c) => c.url.startsWith("https://sts.")),
    ).toHaveLength(2);
  });
});

describe("the aws state home with a role", () => {
  const spec = HostSpecSchema.parse(awsInput({ roleArn: ROLE }));

  it("hands the binary the session triple and the region, only once the role has been assumed", async () => {
    const state = stateFor(spec, GITHUB_ENV);
    expect(state.home).toBe("aws");
    expect(state.backendUrl).toBe("aws://eu-west-1");
    expect(() => state.env()).toThrow(/has not been assumed yet/);

    const f = fakeFetch([idToken, sts()]);
    await state.prepare!({ fetch: f.fetch });
    expect(state.env()).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "ASIAEXAMPLEKEY12345",
      AWS_SECRET_ACCESS_KEY: "secret-access-key-VALUE",
      AWS_SESSION_TOKEN: "session-token-VALUE",
    });
    // The role's session is named for the host unless the spec says otherwise.
    expect(
      new URLSearchParams(f.calls.at(-1)!.body).get("RoleSessionName"),
    ).toBe(`orchestrator-${spec.id}`);
    expect(state.describe()).toContain(ROLE);
  });

  it("openState is the one door: it awaits the setup, then the same backend answers", async () => {
    const f = fakeFetch([idToken, sts()]);
    const state = await openState(spec, { env: GITHUB_ENV, fetch: f.fetch });
    expect(state.env().AWS_SESSION_TOKEN).toBe("session-token-VALUE");
    // A second open in the same process reuses the session: no second swap.
    await openState(spec, { env: GITHUB_ENV, fetch: f.fetch });
    expect(
      f.calls.filter((c) => c.url.startsWith("https://sts.")),
    ).toHaveLength(1);
  });

  it("host up refuses a local state on a GitHub-hosted runner, where it would be created empty and thrown away", async () => {
    const local = freshSpec({
      state: {
        provider: "orchestrator",
        orchestrator: { backend: "file", app: "acme-hosts" },
      },
    } as never);
    const deps = (env: NodeJS.ProcessEnv) =>
      ({ env, fetch: fakeFetch([]).fetch }) as never;
    await expect(
      hostUp(local, deps({ GITHUB_ACTIONS: "true" })),
    ).rejects.toThrow(/keeps its state on one machine.*GitHub-hosted runner/);
    // Reading and planning in one job is not refused, nor is a self-hosted runner.
    await expect(
      openState(local, {
        env: { GITHUB_ACTIONS: "true" },
        fetch: fakeFetch([]).fetch,
      }),
    ).resolves.toBeDefined();
    // Past the refusal the run opens its stack; a seam that stops there keeps the test off the network.
    const selfHosted = {
      env: {
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "self-hosted",
        // The folder home is made on the way in: one of the test's own, not the user's.
        XDG_DATA_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "state-oidc-")),
      },
      fetch: fakeFetch([]).fetch,
      automation: {
        open: async () => {
          throw new Error("stack opened");
        },
      },
    } as never;
    await expect(hostUp(local, selfHosted)).rejects.not.toThrow(
      /GitHub-hosted runner/,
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
        state: {
          ...machine.state,
          orchestrator: { ...machine.state.orchestrator, backend },
        },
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
        infraRun: async () => {
          throw new Error("stack opened");
        },
        automation: {
          open: async () => {
            throw new Error("stack opened");
          },
        },
      }) as never;
    let tmp: string;
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ephemeral-"));
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it("a file state on a hosted runner is refused, and the refusal names the ephemeral state", async () => {
      await expect(
        hostUp(withBackend("file"), stopAtStack(hostedEnv(tmp))),
      ).rejects.toThrow(/GitHub-hosted runner.*backend: ephemeral/);
    });

    it("an ephemeral state is armed first, for the default life, and the run goes on to its stack", async () => {
      scripts.length = 0;
      await expect(
        hostUp(withBackend("ephemeral"), stopAtStack(hostedEnv(tmp))),
      ).rejects.toThrow("stack opened");
      expect(scripts).toHaveLength(1);
      expect(scripts[0]).toContain("+ 14400 ))");
      expect(scripts[0]).toContain("setsid sh -c");
    });

    it("--ttl is the life it is armed for", async () => {
      scripts.length = 0;
      await expect(
        hostUp(withBackend("ephemeral"), stopAtStack(hostedEnv(tmp)), {
          ttlSeconds: 7200,
        }),
      ).rejects.toThrow("stack opened");
      expect(scripts[0]).toContain("+ 7200 ))");
    });

    it("a host not asked to be ephemeral is armed with nothing", async () => {
      scripts.length = 0;
      const env = {
        ...hostedEnv(tmp),
        GITHUB_ACTIONS: "",
        RUNNER_ENVIRONMENT: "",
      };
      await expect(hostUp(machine, stopAtStack(env))).rejects.toThrow(
        "stack opened",
      );
      expect(scripts).toEqual([]);
    });

    it("a host refused for its state is armed with nothing: the refusal comes first", async () => {
      scripts.length = 0;
      await expect(
        hostUp(machine, stopAtStack(hostedEnv(tmp))),
      ).rejects.toThrow(/GitHub-hosted runner/);
      expect(scripts).toEqual([]);
    });

    it("an ephemeral state is never asked about by the check itself", () => {
      expect(() =>
        assertStateOutlivesRun(withBackend("ephemeral"), {
          GITHUB_ACTIONS: "true",
        }),
      ).not.toThrow();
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
      expect(code).toBe(2);
      expect(err.join("\n")).toMatch(/--ephemeral/);
    });
  });

  describe("--ttl and host down of an ephemeral host", () => {
    let tmp: string;
    let specFile: string;
    let ephemeralFile: string;
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ttl-"));
      specFile = path.join(tmp, "docker.yml");
      fs.copyFileSync(
        path.join(REPO_ROOT, "examples/.hq/hosts/docker.yml"),
        specFile,
      );
      const raw = yaml.parse(fs.readFileSync(specFile, "utf8")) as {
        state: { orchestrator: { backend: string } };
      };
      raw.state.orchestrator.backend = "ephemeral";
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
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/--ttl.*backend: ephemeral/);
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
        expect(r.code).not.toBe(0);
        expect(r.err).toMatch(/--ttl/);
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
      expect(r.code).toBe(2);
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
        infraRun: async () => {
          throw new Error("stack opened");
        },
        automation: {
          open: async () => {
            throw new Error("stack opened");
          },
        },
      } as never;
      await expect(hostDown(spec, deps)).rejects.toThrow(
        /GitHub-hosted runner.*backend: ephemeral/,
      );
      await expect(hostDown(ephemeral, deps)).rejects.toThrow("stack opened");
    });
  });

  it("host down refuses the same state: a removal from an empty state reports success and removes nothing", async () => {
    const local = freshSpec({
      state: {
        provider: "orchestrator",
        orchestrator: { backend: "file", app: "acme-hosts" },
      },
    } as never);
    const hosted = {
      env: { GITHUB_ACTIONS: "true" },
      fetch: fakeFetch([]).fetch,
    } as never;
    const reason = /keeps its state on one machine.*GitHub-hosted runner/;
    await expect(hostDown(local, hosted)).rejects.toThrow(reason);
  });

  it("a spec without a role is exactly what it was: the region alone, no setup, nothing fetched", async () => {
    const plain = HostSpecSchema.parse(awsInput(null));
    const f = fakeFetch([]);
    const state = await openState(plain, { env: {}, fetch: f.fetch });
    expect(state.env()).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(f.calls).toEqual([]);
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
      "../src/providers/program-env.js"
    );
    const state = await openState(aws, {
      env: GITHUB_ENV,
      fetch: fakeFetch([idToken, sts()]).fetch,
    });
    const split = splitProgramEnv(aws.id, programEnv(aws, {}), state.env());
    expect(split.envVars.AWS_SESSION_TOKEN).toBe("session-token-VALUE");
    expect(split.envVars.AWS_REGION).toBe("eu-west-1");
    expect(split.secrets).toEqual({});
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
    expect({ code, out: out.join("\n") }).toEqual({
      code: 0,
      out: expect.stringContaining("OK"),
    });
  });
});
