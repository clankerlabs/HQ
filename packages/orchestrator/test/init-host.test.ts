import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run, type Io } from "../src/cli.js";
import { HOST_PROFILES, initHost, manualDnsRecords } from "../src/init-host.js";
import { edgeAccountFromEnv } from "../src/providers/edge-account.js";
import { ENGINE_VERSION } from "../src/engine-range.js";
import { hostProviderKeys } from "../src/providers/packages.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { stateFor } from "../src/infra/state.js";
import { loadHostSpec } from "../src/host/engine.js";
import { fakeDeps } from "./helpers/fake-engine.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * `orchestrator init host` writes one host spec per profile. The acceptance is
 * that what it writes is a spec the engine accepts, of the shape the profile
 * names, and that the steps it prints are the spec's own needs.
 */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "init-host-"));
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const read = (dir: string, id: string) =>
  HostSpecSchema.parse(
    yaml.parse(fs.readFileSync(path.join(dir, "hosts", `${id}.yml`), "utf8")),
  );

describe("orchestrator init host", () => {
  it("own-server: any server, no vendor, nothing to install a provider for", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "own-server",
      id: "box",
      zone: "dev.acme.example",
      address: "203.0.113.9",
      sshUser: "ubuntu",
      email: "ops@acme.example",
    });
    expect(r.errors).toEqual([]);
    expect(r.written).toEqual([path.join("hosts", "box.yml")]);
    const spec = read(dir, "box");
    expect(spec.compute.provider).toBe("existing-host");
    expect(spec.ingress.provider).toBe("direct");
    expect(spec.dns.provider).toBe("manual");
    expect(stateFor(spec, {}).home).toBe("local");
    expect(hostProviderKeys(spec)).toEqual([]);
    const next = r.next.join("\n");
    // The credentials are the plan's (`setup plan`): the file names no secret itself.
    expect(next).toContain("orchestrator setup plan --host box");
    expect(next).not.toContain("secrets set");
    expect(next).toContain("`*.dev.acme.example`");
    expect(next).not.toMatch(/REPLICATOR_STATE_TOKEN|AWS/);
  });

  it("own-server keeps its state where it is told: a folder, or a bucket in either account", () => {
    const base = {
      profile: "own-server",
      zone: "dev.acme.example",
      address: "203.0.113.9",
      email: "ops@acme.example",
    };
    const a = tmp();
    expect(
      initHost({ ...base, dir: a, id: "a", state: "aws", region: "eu-west-1" })
        .errors,
    ).toEqual([]);
    expect(read(a, "a").state.orchestrator).toMatchObject({
      backend: "aws",
      region: "eu-west-1",
    });
    const c = tmp();
    const viaBucket = initHost({
      ...base,
      dir: c,
      id: "c",
      state: "cloudflare",
      account: ACCOUNT,
    });
    expect(viaBucket.errors).toEqual([]);
    expect(read(c, "c").state.orchestrator?.accountId).toBe(ACCOUNT);
    expect(viaBucket.next.join("\n")).toContain("REPLICATOR_STATE_TOKEN");
    expect(
      initHost({ ...base, dir: tmp(), id: "x", state: "aws" }).errors,
    ).toEqual(["--region is required for --state aws"]);
  });

  it("aws: one account, no stored credential, nothing of another vendor", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "aws",
      id: "cloud",
      zone: "dev.acme.example",
      region: "eu-west-1",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@acme.example",
    });
    expect(r.errors).toEqual([]);
    const spec = read(dir, "cloud");
    expect(spec.compute.aws).toMatchObject({
      region: "eu-west-1",
      instanceType: "t3.large",
    });
    expect(spec.dns.route53?.hostedZoneId).toBe("Z0123456789ABCDEFGHIJ");
    expect(hostProviderKeys(spec)).toEqual(["aws"]);
    expect(stateFor(spec, {}).home).toBe("aws");
    expect(r.next.join("\n")).not.toContain("secrets set");
    expect(r.next[0]).toContain("AWS credentials in the environment");
  });

  it("hetzner: the reference host; the credentials it needs are the plan's to list", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "hetzner",
      id: "ref",
      zone: "dev.acme.example",
      account: ACCOUNT,
    });
    expect(r.errors).toEqual([]);
    const spec = read(dir, "ref");
    expect(spec.compute.provider).toBe("hetzner");
    expect(spec.ingress.provider).toBe("cloudflare-tunnel");
    expect(spec.access.provider).toBe("tailscale");
    const next = r.next.join("\n");
    expect(next).toContain("REPLICATOR_STATE_TOKEN");
    expect(next).toContain("orchestrator setup plan --host ref");
    expect(next).not.toContain("secrets set");
    expect(next).not.toContain("secrets import");
  });

  it("refuses what it cannot write well, names every missing flag at once, and never overwrites", () => {
    expect(
      initHost({ dir: tmp(), id: "a", zone: "a.example" }).errors[0],
    ).toContain(HOST_PROFILES.join(", "));
    expect(
      initHost({ dir: tmp(), profile: "aws", id: "A b", zone: "nope" }).errors,
    ).toEqual([
      expect.stringContaining("--id is required"),
      expect.stringContaining("--zone is required"),
      "--region is required for --profile aws",
      "--hosted-zone is required for --profile aws",
      "--email is required for --profile aws",
    ]);
    expect(
      initHost({
        dir: tmp(),
        profile: "hetzner",
        id: "h",
        zone: "a.example",
        account: ACCOUNT,
        state: "local",
      }).errors,
    ).toEqual([
      expect.stringContaining("--state belongs to --profile own-server"),
    ]);

    const dir = tmp();
    const args = {
      dir,
      profile: "hetzner",
      id: "ref",
      zone: "dev.acme.example",
      account: ACCOUNT,
    };
    expect(initHost(args).ok).toBe(true);
    const before = fs.readFileSync(path.join(dir, "hosts", "ref.yml"), "utf8");
    const again = initHost({ ...args, zone: "other.example" });
    expect(again.ok).toBe(false);
    expect(again.errors[0]).toContain("refusing to overwrite");
    expect(fs.readFileSync(path.join(dir, "hosts", "ref.yml"), "utf8")).toBe(
      before,
    );
  });

  it("a value the schema refuses is reported and nothing is written", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "aws",
      id: "cloud",
      zone: "dev.acme.example",
      region: "not a region",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@acme.example",
    });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("an AWS region");
    expect(fs.existsSync(path.join(dir, "hosts"))).toBe(false);
  });

  it("the shipped examples ARE its output (examples/.hq/hosts/aws.yml, own-server.yml)", () => {
    const dir = tmp();
    initHost({
      dir,
      profile: "aws",
      id: "acme-aws",
      zone: "dev.example.com",
      region: "eu-west-1",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@example.com",
      imageNamespace: "ghcr.io/acme",
    });
    initHost({
      dir,
      profile: "own-server",
      id: "acme-own",
      imageNamespace: "ghcr.io/acme",
      zone: "dev.example.com",
      address: "203.0.113.10",
      sshUser: "ubuntu",
      email: "ops@example.com",
    });
    const example = (name: string) =>
      fs.readFileSync(
        path.join(REPO_ROOT, "examples", ".hq", "hosts", name),
        "utf8",
      );
    const written = (id: string) =>
      fs.readFileSync(path.join(dir, "hosts", `${id}.yml`), "utf8");
    expect(example("aws.yml")).toBe(written("acme-aws"));
    expect(example("own-server.yml")).toBe(written("acme-own"));
    initHost({
      dir,
      profile: "this-machine",
      id: "here",
      gatewayTag: "v2.0.0",
    });
    expect(example("this-machine.yml")).toBe(written("here"));
  });

  it("this-machine: no zone, no server, no key, no registry; names under localhost and the next steps on this machine", () => {
    const dir = tmp();
    const r = initHost({ dir, profile: "this-machine", id: "here" });
    expect(r.ok).toBe(true);
    const spec = r.spec!;
    expect(spec.compute.provider).toBe("local");
    expect(spec.ingress.provider).toBe("none");
    expect(spec.access.provider).toBe("local");
    expect(spec.dns.zones).toEqual(["localhost"]);
    expect(spec.gateway?.host).toBe("gateway.localhost");
    expect(spec.image?.namespace).toBe("localhost/hq");
    expect(spec.state.orchestrator?.backend).toBe("local");
    expect(manualDnsRecords(spec, "127.0.0.1")).toEqual([]);
    const steps = r.next.join("\n");
    expect(steps).toContain("orchestrator host images --host here");
    expect(steps).toContain("open http://app.localhost");
    expect(steps).not.toMatch(/record|REPLICATOR_STATE_TOKEN|ssh-keygen/);

    const ported = initHost({
      dir: tmp(),
      profile: "this-machine",
      id: "here",
      port: "8080",
    });
    expect(ported.spec!.compute.local?.port).toBe(8080);
    expect(ported.next.join("\n")).toContain("open http://app.localhost:8080");

    const refused = initHost({
      dir: tmp(),
      profile: "this-machine",
      id: "here",
      zone: "dev.example.com",
      address: "203.0.113.10",
      port: "http",
    });
    expect(refused.ok).toBe(false);
    expect(refused.errors.join("\n")).toMatch(
      /--zone belongs to the profiles with a server/,
    );
    expect(refused.errors.join("\n")).toMatch(/--address belongs/);
    expect(refused.errors.join("\n")).toMatch(/--port `http` is not a port/);
    expect(
      initHost({
        dir: tmp(),
        profile: "own-server",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.10",
        email: "a@b.example",
        port: "8080",
      }).errors,
    ).toContain("--port belongs to --profile this-machine");
  });

  it("manualDnsRecords: the record `host up` prints, per zone, for a host whose names you write", () => {
    const own = initHost({
      dir: tmp(),
      profile: "own-server",
      id: "own",
      zone: "dev.example.com",
      address: "203.0.113.10",
      email: "ops@example.com",
    }).spec!;
    expect(manualDnsRecords(own, "203.0.113.10")).toEqual([
      "*.dev.example.com  A  203.0.113.10",
    ]);
    expect(manualDnsRecords(own, "2001:db8::1")[0]).toContain("  AAAA  ");
    const ref = initHost({
      dir: tmp(),
      profile: "hetzner",
      id: "ref",
      zone: "dev.example.com",
      account: "0123456789abcdef0123456789abcdef",
    }).spec!;
    expect(manualDnsRecords(ref, "203.0.113.10")).toEqual([]);
  });

  it("the verb: `orchestrator init host …` prints the file and the steps; a refusal exits 1", async () => {
    const dir = tmp();
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {} as NodeJS.ProcessEnv,
    };
    expect(
      await run(
        [
          "init",
          "host",
          "--profile",
          "own-server",
          "--id",
          "box",
          "--zone",
          "dev.acme.example",
          "--address",
          "203.0.113.9",
          "--email",
          "ops@acme.example",
          "--dir",
          dir,
        ],
        io,
      ),
    ).toBe(0);
    expect(out.join("\n")).toContain("wrote hosts/box.yml");
    expect(out.join("\n")).toContain("orchestrator plan host box");
    expect(
      await run(["init", "host", "--profile", "aws", "--dir", dir], io),
    ).toBe(1);
    expect(err.join("\n")).toContain("--region is required");
  });
});

describe("init host writes where the host verbs read", () => {
  it("without --dir, the host file goes to the HQ folder (`.hq/hosts`), not the repository's root", async () => {
    const repo = tmp();
    const out: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env: { FACTORY_ROOT: repo } as NodeJS.ProcessEnv,
    };
    expect(
      await run(
        ["init", "host", "--profile", "this-machine", "--id", "here"],
        io,
      ),
    ).toBe(0);
    expect(fs.existsSync(path.join(repo, ".hq", "hosts", "here.yml"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(repo, "hosts"))).toBe(false);
    expect(loadHostSpec("here", path.join(repo, ".hq")).id).toBe("here");
  });
});

describe("init host reads the Cloudflare account from the token", () => {
  const accounts = (rows: unknown[], ok = true) =>
    (async (url: string, init?: { headers?: Record<string, string> }) => {
      expect(url).toBe("https://api.cloudflare.com/client/v4/accounts");
      expect(init?.headers?.Authorization).toBe("Bearer TOKEN-CANARY");
      return {
        ok,
        status: ok ? 200 : 403,
        text: async () => JSON.stringify({ result: rows }),
      };
    }) as never;

  it("answers the account when the token sees exactly one, and nothing otherwise", async () => {
    expect(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([{ id: ACCOUNT, name: "Acme" }]),
      ),
    ).toEqual({ id: ACCOUNT, name: "Acme" });
    expect(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([
          { id: ACCOUNT, name: "a" },
          { id: ACCOUNT.replace(/0/g, "1"), name: "b" },
        ]),
      ),
    ).toBeUndefined();
    expect(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([], false),
      ),
    ).toBeUndefined();
    expect(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([{ id: "nope", name: "x" }]),
      ),
    ).toBeUndefined();
  });

  it("the verb takes it when --account is absent, says so, and never prints the token", async () => {
    const dir = tmp();
    const out: string[] = [];
    const err: string[] = [];
    const deps = fakeDeps();
    deps.fetch = accounts([{ id: ACCOUNT, name: "Acme" }]);
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
      engineDeps: deps,
    };
    expect(
      await run(
        [
          "init",
          "host",
          "--profile",
          "hetzner",
          "--id",
          "box",
          "--zone",
          "acme.example",
          "--dir",
          dir,
        ],
        io,
      ),
    ).toBe(0);
    expect(err.join("\n")).toContain(
      "using the one Cloudflare account this token sees: Acme",
    );
    expect(read(dir, "box").state.orchestrator?.accountId).toBe(ACCOUNT);
    expect([...out, ...err].join("\n")).not.toContain("TOKEN-CANARY");
  });
});

describe("init host --gateway", () => {
  const make = (extra: Record<string, unknown>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-gw-"));
    const r = initHost({
      dir,
      id: "h1",
      zone: "example.com",
      ...extra,
    } as never);
    return { r, dir };
  };

  it("adds the sign-in service's block, at this engine's release unless told otherwise, and the file still parses", () => {
    for (const extra of [
      { profile: "own-server", address: "203.0.113.10", email: "a@b.co" },
      {
        profile: "aws",
        region: "eu-west-1",
        hostedZone: "Z0123456789ABCDEFGHIJ",
        email: "a@b.co",
      },
    ]) {
      const { r } = make({ ...extra, gateway: true });
      expect(r.ok).toBe(true);
      expect(r.spec!.gateway).toMatchObject({
        host: "api.example.com",
        imageTag: `v${ENGINE_VERSION}`,
        app: { serve: "host" },
      });
    }
    const tagged = make({
      profile: "hetzner",
      account: "1234567890abcdef1234567890abcdef",
      gateway: true,
      gatewayTag: "v9.9.9",
    });
    // The reference host publishes the app elsewhere: no `serve: host` unasked.
    expect(tagged.r.spec!.gateway).toMatchObject({ imageTag: "v9.9.9" });
    expect(tagged.r.spec!.gateway!.app?.serve).not.toBe("host");
  });

  it("leaves the file as it was without the flag, and refuses a tag without it or a bad one", () => {
    const { r } = make({
      profile: "own-server",
      address: "203.0.113.10",
      email: "a@b.co",
    });
    expect(r.spec!.gateway).toBeUndefined();
    expect(r.next.join("\n")).toContain("re-run with `--gateway`");
    for (const bad of [
      { gatewayTag: "v1.0.0" },
      { gateway: true, gatewayTag: "not a tag" },
    ])
      expect(
        make({
          profile: "own-server",
          address: "203.0.113.10",
          email: "a@b.co",
          ...bad,
        }).r.ok,
      ).toBe(false);
  });

  it("leaves the sign-in secrets to the plan, which names the two commands that make them", () => {
    const { r } = make({
      profile: "own-server",
      address: "203.0.113.10",
      email: "a@b.co",
      gateway: true,
    });
    const next = r.next.join("\n");
    expect(next).toContain("orchestrator setup plan --host h1");
    for (const name of [
      "gatewayAppId",
      "gatewayAppPrivateKey",
      "gatewayGithubClientId",
      "gatewayGithubClientSecret",
    ])
      expect(next).not.toContain(`store \`${name}\``);
  });
});

describe("init host --private-images", () => {
  const make = (extra: Record<string, unknown>) =>
    initHost({
      dir: fs.mkdtempSync(path.join(os.tmpdir(), "init-priv-")),
      id: "h1",
      zone: "example.com",
      profile: "own-server",
      address: "203.0.113.10",
      email: "a@b.co",
      ...extra,
    } as never);

  it("adds the registry read token the host's pulls need (the plan lists it)", () => {
    const r = make({ privateImages: true, gateway: true });
    expect(r.ok).toBe(true);
    expect(r.spec!.image?.pull?.tokenFrom).toBe("secret:ghcrPullToken");
    expect(r.next.join("\n")).not.toContain("ghcrPullToken");
  });

  it("is absent without the flag", () => {
    const r = make({});
    expect(r.spec!.image?.pull).toBeUndefined();
    expect(r.next.join("\n")).not.toContain("ghcrPullToken");
  });
});
