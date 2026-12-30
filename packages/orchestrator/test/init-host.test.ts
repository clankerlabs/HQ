import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run, type Io } from "../src/cli.js";
import { HOST_PROFILES, initHost, manualDnsRecords } from "../src/init-host.js";
import { hostInitOptions } from "../src/init-verbs.js";
import { edgeAccountFromEnv } from "../src/providers/edge-account.js";
import { ENGINE_VERSION } from "../src/engine-range.js";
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
  it("ssh: any server, no vendor, nothing to install a provider for", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "ssh",
      id: "box",
      zone: "dev.acme.example",
      address: "203.0.113.9",
      sshUser: "ubuntu",
      email: "ops@acme.example",
    });
    expect(r.errors).toEqual([]);
    expect(r.written).toEqual([path.join("hosts", "box.yml")]);
    const spec = read(dir, "box");
    expect(spec.machine.provider).toBe("existing");
    expect(spec.ingress.provider).toBe("direct");
    expect(spec.dns.provider).toBe("manual");
    expect(stateFor(spec, {}).backend).toBe("file");
    const next = r.next.join("\n");
    // The credentials are the plan's (`setup plan`): the file names no secret itself.
    expect(next).toContain("hq setup plan --host box");
    expect(next).not.toContain("secrets set");
    expect(next).toContain("`*.dev.acme.example`");
    expect(next).not.toMatch(/REPLICATOR_STATE_TOKEN|AWS/);
  });

  it("ssh keeps its state where it is told: a folder, or a bucket in either account", () => {
    const base = {
      profile: "ssh",
      zone: "dev.acme.example",
      address: "203.0.113.9",
      email: "ops@acme.example",
    };
    const a = tmp();
    expect(
      initHost({
        ...base,
        dir: a,
        id: "a",
        state: "s3",
        region: "eu-west-1",
        stateBucket: "acme-state",
      }).errors,
    ).toEqual([]);
    expect(read(a, "a").state).toMatchObject({
      backend: "s3",
      region: "eu-west-1",
    });
    const c = tmp();
    const viaBucket = initHost({
      ...base,
      dir: c,
      id: "c",
      state: "r2",
      account: ACCOUNT,
    });
    expect(viaBucket.errors).toEqual([]);
    expect(read(c, "c").state.accountId).toBe(ACCOUNT);
    expect(viaBucket.next.join("\n")).toContain("REPLICATOR_STATE_TOKEN");
    expect(
      initHost({ ...base, dir: tmp(), id: "x", state: "s3" }).errors,
    ).toEqual([
      "--region is required for --state s3",
      "--state-bucket is required for --state s3",
    ]);
  });

  it("aws: one account, no stored credential, nothing of another vendor", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "aws",
      id: "cloud",
      zone: "dev.acme.example",
      region: "eu-west-1",
      stateBucket: "acme-hq-state",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@acme.example",
    });
    expect(r.errors).toEqual([]);
    const spec = read(dir, "cloud");
    expect(spec.machine.aws).toMatchObject({
      region: "eu-west-1",
      instanceType: "t3.large",
    });
    expect(spec.dns.route53?.hostedZoneId).toBe("Z0123456789ABCDEFGHIJ");
    expect(stateFor(spec, {}).backend).toBe("s3");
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
    expect(spec.machine.provider).toBe("hetzner");
    expect(spec.ingress.provider).toBe("cloudflare-tunnel");
    expect(spec.access.provider).toBe("tailscale");
    const next = r.next.join("\n");
    expect(next).toContain("REPLICATOR_STATE_TOKEN");
    expect(next).toContain("hq setup plan --host ref");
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
      "--state-bucket is required for --profile aws",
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
        state: "file",
      }).errors,
    ).toEqual([expect.stringContaining("--state belongs to --profile ssh")]);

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

  it("dryRun renders and checks the file and writes nothing, not even over a file that is there", () => {
    const dir = tmp();
    const r = initHost({ dir, profile: "docker", dryRun: true });
    expect(r.ok).toBe(true);
    expect(r.written).toEqual([]);
    expect(r.spec?.id).toBe("local");
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(initHost({ dir, profile: "docker" }).ok).toBe(true);
    expect(initHost({ dir, profile: "docker", dryRun: true }).ok).toBe(true);
    // A refusal is still a refusal.
    expect(
      initHost({ dir, profile: "docker", dryRun: true, zone: "a.example" }).ok,
    ).toBe(false);
  });

  it("a value the schema refuses is reported and nothing is written", () => {
    const dir = tmp();
    const r = initHost({
      dir,
      profile: "aws",
      id: "cloud",
      zone: "dev.acme.example",
      region: "not a region",
      stateBucket: "acme-hq-state",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@acme.example",
    });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("an AWS region");
    expect(fs.existsSync(path.join(dir, "hosts"))).toBe(false);
  });

  it("the shipped examples ARE its output (examples/.hq/hosts/aws.yml, ssh.yml, docker.yml)", () => {
    const dir = tmp();
    initHost({
      dir,
      profile: "aws",
      id: "acme-aws",
      zone: "dev.example.com",
      region: "eu-west-1",
      stateBucket: "acme-hq-state",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@example.com",
      imageNamespace: "ghcr.io/acme",
      imageSigner: "acme/hq@main",
    });
    initHost({
      dir,
      profile: "ssh",
      id: "acme-own",
      imageNamespace: "ghcr.io/acme",
      imageSigner: "acme/hq@main",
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
    expect(example("ssh.yml")).toBe(written("acme-own"));
    initHost({ dir, profile: "docker" });
    expect(example("docker.yml")).toBe(written("local"));
  });

  it("docker: no zone, no server, no key, no registry; names under localhost and the next steps on this machine", () => {
    const dir = tmp();
    const r = initHost({ dir, profile: "docker" });
    expect(r.ok).toBe(true);
    // No --id: the host is `local`, the file `hosts/local.yml`.
    expect(r.written).toEqual([path.join("hosts", "local.yml")]);
    expect(r.spec!.id).toBe("local");
    const spec = r.spec!;
    expect(spec.machine.provider).toBe("existing");
    expect(spec.runtime).toBe("compose");
    expect(spec.transport.provider).toBe("local");
    expect(spec.ingress.provider).toBe("none");
    expect(spec.access.provider).toBe("none");
    expect(spec.dns.zones).toEqual(["localhost"]);
    expect(spec.image?.namespace).toBe("localhost/hq");
    expect(spec.state.backend).toBe("file");
    expect(manualDnsRecords(spec, "127.0.0.1")).toEqual([]);
    // Without --gateway, as for every other profile: no sign-in, so nothing a person approves in a
    // browser, and the steps go straight from the images to one container of a public repository.
    expect(spec.gateway).toBeUndefined();
    expect(
      fs.readFileSync(path.join(dir, "hosts", "local.yml"), "utf8"),
    ).not.toMatch(/^gateway:/m);
    expect(r.next).toEqual([
      expect.stringContaining("`hq host images --host local`"),
      expect.stringContaining("`hq host up --host local`"),
      expect.stringMatching(
        /hq init devcontainer --dir \.\.\/<repo> --image localhost\/hq\/factory-base:4.*repo\.url.*Procfile\.dev.*HTTP 200/,
      ),
      expect.stringContaining(
        "`hq container provision --host local --user <your GitHub login> --repo ../<repo>/.devcontainer/devcontainer.json`",
      ),
      expect.stringContaining("--gateway"),
    ]);
    const steps = r.next.join("\n");
    expect(steps).not.toMatch(
      /record|REPLICATOR_STATE_TOKEN|ssh-keygen|setup github-app|setup plan|app\.localhost|--fleet/,
    );

    // With --gateway, the sign-in: the GitHub App first, then the pod from the fleet file.
    const signed = initHost({
      dir: tmp(),
      profile: "docker",
      gateway: true,
    });
    expect(signed.spec!.gateway?.host).toBe("gateway.localhost");
    const signedSteps = signed.next.join("\n");
    expect(signedSteps).toContain("hq setup github-app --host local");
    expect(signedSteps).toContain("hq host images --host local");
    expect(signedSteps).toContain("open http://app.localhost");

    const ported = initHost({
      dir: tmp(),
      profile: "docker",
      id: "laptop",
      port: "8080",
      gateway: true,
    });
    expect(ported.spec!.transport.local?.port).toBe(8080);
    expect(ported.next.join("\n")).toContain("open http://app.localhost:8080");
    expect(
      initHost({
        dir: tmp(),
        profile: "docker",
        gatewayTag: "v2.0.0",
      }).errors,
    ).toContain("--gateway-tag belongs to --gateway");

    const refused = initHost({
      dir: tmp(),
      profile: "docker",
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
        profile: "ssh",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.10",
        email: "a@b.example",
        port: "8080",
      }).errors,
    ).toContain("--port belongs to --profile docker");
  });

  it("docker: --id names the host instead (a second person's computer in the same HQ)", () => {
    const dir = tmp();
    expect(initHost({ dir, profile: "docker" }).ok).toBe(true);
    const second = initHost({ dir, profile: "docker", id: "bobs-laptop" });
    expect(second.errors).toEqual([]);
    expect(second.written).toEqual([path.join("hosts", "bobs-laptop.yml")]);
    expect(initHost({ dir, profile: "docker" }).errors[0]).toContain(
      "refusing to overwrite: hosts/local.yml",
    );
  });

  it("docker's state: file on a person's machine, ephemeral where CI is set, either by --state, nothing else", () => {
    const backend = (o: { ci?: boolean; state?: string }) => {
      const dir = tmp();
      const r = initHost({ dir, profile: "docker", id: "here", ...o });
      return r.ok
        ? {
            backend: r.spec!.state.backend,
            text: fs.readFileSync(path.join(dir, "hosts", "here.yml"), "utf8"),
          }
        : { errors: r.errors.join("\n") };
    };
    expect(backend({}).backend).toBe("file");
    const ci = backend({ ci: true });
    expect(ci.backend).toBe("ephemeral");
    expect(ci.text).toContain(
      "ends with it, unless\n  # `hq state export` takes it along",
    );
    expect(backend({ ci: true, state: "file" }).backend).toBe("file");
    expect(backend({ state: "ephemeral" }).backend).toBe("ephemeral");
    expect(backend({ state: "r2" }).errors).toContain(
      "--state `r2` is not one of file, ephemeral",
    );
    expect(
      initHost({
        dir: tmp(),
        profile: "ssh",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.10",
        email: "a@b.example",
        state: "ephemeral",
      }).errors,
    ).toContain("--state `ephemeral` is not one of file, s3, r2");
  });

  it("manualDnsRecords: the record `host up` prints, per zone, for a host whose names you write", () => {
    const own = initHost({
      dir: tmp(),
      profile: "ssh",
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
          "ssh",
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
    expect(out.join("\n")).toContain("hq plan host box");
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
    expect(await run(["init", "host", "--profile", "docker"], io)).toBe(0);
    expect(fs.existsSync(path.join(repo, ".hq", "hosts", "local.yml"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(repo, "hosts"))).toBe(false);
    expect(loadHostSpec("local", path.join(repo, ".hq")).id).toBe("local");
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
    expect(read(dir, "box").state.accountId).toBe(ACCOUNT);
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
      { profile: "ssh", address: "203.0.113.10", email: "a@b.co" },
      {
        profile: "aws",
        region: "eu-west-1",
        stateBucket: "acme-hq-state",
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

  it("names who manages it, or says that somebody has to be named", () => {
    const ssh = {
      profile: "ssh",
      address: "203.0.113.10",
      email: "a@b.co",
      gateway: true,
    };
    const named = make({ ...ssh, managers: ["alice", "bob"] }).r;
    expect(named.spec!.gateway!.defaultManagers).toEqual(["alice", "bob"]);
    expect(named.next.join("\n")).not.toContain("defaultManagers");
    expect(make(ssh).r.next.join("\n")).toContain("defaultManagers");
    const flags = (more: Record<string, unknown>) =>
      hostInitOptions({ gateway: true, ...more } as never, "/hq", {}).managers;
    expect(flags({ users: ["alice,bob"] })).toEqual(["alice"]);
    expect(flags({ users: ["alice"], managers: ["carol"] })).toEqual(["carol"]);
  });

  it("leaves the file as it was without the flag, and refuses a tag without it or a bad one", () => {
    const { r } = make({
      profile: "ssh",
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
          profile: "ssh",
          address: "203.0.113.10",
          email: "a@b.co",
          ...bad,
        }).r.ok,
      ).toBe(false);
  });

  it("leaves the sign-in secrets to the plan, which names the two commands that make them", () => {
    const { r } = make({
      profile: "ssh",
      address: "203.0.113.10",
      email: "a@b.co",
      gateway: true,
    });
    const next = r.next.join("\n");
    expect(next).toContain("hq setup plan --host h1");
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
      profile: "ssh",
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

describe("init host --profile ssh: the server is in a Terraform folder", () => {
  const FLAGS = {
    profile: "ssh",
    id: "box",
    zone: "dev.acme.example",
    email: "ops@acme.example",
  };
  /** A checkout beside the HQ, with these Terraform files. */
  const checkout = (files: Record<string, string>) => {
    const at = tmp();
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(at, rel)), { recursive: true });
      fs.writeFileSync(path.join(at, rel), text);
    }
    return at;
  };
  const ROOT = `terraform {\n  required_version = "= 1.17.3"\n  backend "s3" {}\n}\n`;
  const IP = `output "server_ip" {\n  value = "203.0.113.9"\n}\noutput "database_url" {\n  value = ""\n}\n`;

  it("finds the one folder whose output is an address, and writes it", () => {
    const dir = path.join(tmp(), ".hq");
    const at = checkout({
      "infra/main.tf": ROOT,
      "infra/outputs.tf": `# output "old_ip" {}\n${IP}`,
      // A module is not a folder anyone applies.
      "infra/modules/vm/outputs.tf": IP,
      "lib/outputs.tf": IP,
    });
    const r = initHost({ ...FLAGS, dir, checkouts: [at] });
    expect(r.errors).toEqual([]);
    const spec = read(dir, "box");
    expect(spec.machine.provider).toBe("terraform");
    expect(spec.machine.terraform).toMatchObject({
      folder: "infra",
      addressOutput: "server_ip",
      apply: false,
    });
    expect(path.resolve(dir, "hosts", spec.terraform.infra!.dir)).toBe(
      path.join(at, "infra"),
    );
    expect(spec.transport.ssh?.address).toBeUndefined();
    expect(r.next[0]).toMatch(
      /runs `terraform output` in it, reads `server_ip` and applies nothing/,
    );
  });

  it("two folders, or two addresses, are a person's choice: it lists them", () => {
    const two = checkout({ "a/main.tf": ROOT + IP, "b/main.tf": ROOT + IP });
    const many = initHost({ ...FLAGS, dir: tmp(), checkouts: [two] });
    expect(many.errors.join()).toMatch(/say where the server is.*\/a .*\/b /);
    const dir = tmp();
    const named = { ...FLAGS, dir, terraform: path.join(two, "b") };
    fs.appendFileSync(path.join(two, "b/main.tf"), 'output "app_ip" {}\n');
    expect(initHost(named).errors.join()).toMatch(
      /--terraform-output <name>.*server_ip, app_ip/,
    );
    expect(
      initHost({ ...named, terraformOutput: "nope" }).errors.join(),
    ).toMatch(/not an output/);
    expect(initHost({ ...named, terraformOutput: "app_ip" }).errors).toEqual(
      [],
    );
    expect(read(dir, "box").machine.terraform?.addressOutput).toBe("app_ip");
  });

  it("an address and a folder are two answers, and a folder belongs to ssh alone", () => {
    const at = checkout({ "main.tofu": ROOT + IP });
    expect(
      initHost({ ...FLAGS, dir: tmp(), address: "203.0.113.9", terraform: at })
        .errors,
    ).toHaveLength(1);
    expect(
      initHost({
        ...FLAGS,
        profile: "docker",
        zone: undefined,
        email: undefined,
        dir: tmp(),
        terraform: at,
      }).errors.join(),
    ).toMatch(/--terraform belongs/);
    const dir = tmp();
    expect(initHost({ ...FLAGS, dir, terraform: at }).errors).toEqual([]);
    expect(read(dir, "box").terraform.infra?.dir).toContain(path.basename(at));
  });

  it("the command looks in the HQ and in the checkouts of its fleet file", async () => {
    const home = tmp();
    const hq = path.join(home, "hq");
    fs.mkdirSync(path.join(hq, ".hq"), { recursive: true });
    fs.mkdirSync(path.join(hq, "terraform"));
    fs.writeFileSync(path.join(hq, "terraform/main.tf"), ROOT + IP);
    const said: string[] = [];
    const io: Io = {
      out: (s) => said.push(s),
      err: (s) => said.push(s),
      env: { ...process.env, FACTORY_ROOT: hq },
    };
    const code = await run(
      [
        "init",
        "host",
        ...Object.entries(FLAGS).flatMap(([k, v]) => [`--${k}`, v]),
        "--dir",
        path.join(hq, ".hq"),
      ],
      io,
    );
    expect([code, said.join("\n")]).toEqual([
      0,
      expect.stringContaining("wrote"),
    ]);
    expect(read(path.join(hq, ".hq"), "box").terraform.infra?.dir).toBe(
      "../../terraform",
    );
  });
});
