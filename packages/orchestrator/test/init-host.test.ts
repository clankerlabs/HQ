import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import {
  HOST_PROFILES,
  initHost,
  manualDnsRecords,
} from "../src/init/init-host.ts";
import { hostInitOptions } from "../src/commands/init.ts";
import { edgeAccountFromEnv } from "../src/providers/edge-account.ts";
import { ENGINE_VERSION } from "../src/replica/engine-range.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { stateFor } from "../src/infra/state.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import { fakeDeps } from "./helpers/fake-engine.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * `orchestrator init host` writes one host spec per profile. The acceptance is
 * that what it writes is a spec the engine accepts, of the shape the profile
 * names, and that the steps it prints are the spec's own needs.
 */
const tmp = () => tempDir("init-host-");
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
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.written, [path.join("hosts", "box.yml")]);
    const spec = read(dir, "box");
    assert.equal(spec.machine.provider, "existing");
    assert.equal(spec.ingress.provider, "direct");
    assert.equal(spec.dns.provider, "manual");
    assert.equal(stateFor(spec, {}).backend, "file");
    const next = r.next.join("\n");
    // The credentials are the plan's (`setup plan`): the file names no secret itself.
    assert.ok(next.includes("hq setup plan --host box"), next);
    assert.ok(!next.includes("secrets set"), next);
    assert.ok(next.includes("`*.dev.acme.example`"), next);
    assert.doesNotMatch(next, /REPLICATOR_STATE_TOKEN|AWS/);
  });

  it("ssh keeps its state where it is told: a folder, or a bucket in either account", () => {
    const base = {
      profile: "ssh",
      zone: "dev.acme.example",
      address: "203.0.113.9",
      email: "ops@acme.example",
    };
    const a = tmp();
    assert.deepEqual(
      initHost({
        ...base,
        dir: a,
        id: "a",
        state: "s3",
        region: "eu-west-1",
        stateBucket: "acme-state",
      }).errors,
      [],
    );
    assertParts(read(a, "a").state, {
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
    assert.deepEqual(viaBucket.errors, []);
    assert.equal(read(c, "c").state.accountId, ACCOUNT);
    assert.ok(viaBucket.next.join("\n").includes("REPLICATOR_STATE_TOKEN"));
    assert.deepEqual(
      initHost({ ...base, dir: tmp(), id: "x", state: "s3" }).errors,
      [
        "--region is required for --state s3",
        "--state-bucket is required for --state s3",
      ],
    );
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
    assert.deepEqual(r.errors, []);
    const spec = read(dir, "cloud");
    assertParts(spec.machine.aws, {
      region: "eu-west-1",
      instanceType: "t3.large",
    });
    assert.equal(spec.dns.route53?.hostedZoneId, "Z0123456789ABCDEFGHIJ");
    assert.equal(stateFor(spec, {}).backend, "s3");
    assert.ok(!r.next.join("\n").includes("secrets set"));
    assert.ok(r.next[0]?.includes("AWS credentials in the environment"));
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
    assert.deepEqual(r.errors, []);
    const spec = read(dir, "ref");
    assert.equal(spec.machine.provider, "hetzner");
    assert.equal(spec.ingress.provider, "cloudflare-tunnel");
    assert.equal(spec.access.provider, "tailscale");
    const next = r.next.join("\n");
    assert.ok(next.includes("REPLICATOR_STATE_TOKEN"), next);
    assert.ok(next.includes("hq setup plan --host ref"), next);
    assert.ok(!next.includes("secrets set"), next);
    assert.ok(!next.includes("secrets import"), next);
  });

  it("refuses what it cannot write well, names every missing flag at once, and never overwrites", () => {
    assert.ok(
      initHost({ dir: tmp(), id: "a", zone: "a.example" }).errors[0]?.includes(
        HOST_PROFILES.join(", "),
      ),
    );
    const got = initHost({
      dir: tmp(),
      profile: "aws",
      id: "A b",
      zone: "nope",
    }).errors;
    assert.equal(got.length, 6);
    assert.ok(got[0]!.includes("--id is required"), got[0]!);
    assert.ok(got[1]!.includes("--zone is required"), got[1]!);
    assert.equal(got[2]!, "--region is required for --profile aws");
    assert.equal(got[3]!, "--state-bucket is required for --profile aws");
    assert.equal(got[4]!, "--hosted-zone is required for --profile aws");
    assert.equal(got[5]!, "--email is required for --profile aws");
    const got2 = initHost({
      dir: tmp(),
      profile: "hetzner",
      id: "h",
      zone: "a.example",
      account: ACCOUNT,
      state: "file",
    }).errors;
    assert.equal(got2.length, 1);
    assert.ok(got2[0]!.includes("--state belongs to --profile ssh"), got2[0]!);

    const dir = tmp();
    const args = {
      dir,
      profile: "hetzner",
      id: "ref",
      zone: "dev.acme.example",
      account: ACCOUNT,
    };
    assert.equal(initHost(args).ok, true);
    const before = fs.readFileSync(path.join(dir, "hosts", "ref.yml"), "utf8");
    const again = initHost({ ...args, zone: "other.example" });
    assert.equal(again.ok, false);
    assert.ok(again.errors[0]?.includes("refusing to overwrite"));
    assert.equal(
      fs.readFileSync(path.join(dir, "hosts", "ref.yml"), "utf8"),
      before,
    );
  });

  it("dryRun renders and checks the file and writes nothing, not even over a file that is there", () => {
    const dir = tmp();
    const r = initHost({ dir, profile: "docker", dryRun: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.written, []);
    assert.equal(r.spec?.id, "local");
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(initHost({ dir, profile: "docker" }).ok, true);
    assert.equal(initHost({ dir, profile: "docker", dryRun: true }).ok, true);
    // A refusal is still a refusal.
    assert.equal(
      initHost({ dir, profile: "docker", dryRun: true, zone: "a.example" }).ok,
      false,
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
      stateBucket: "acme-hq-state",
      hostedZone: "Z0123456789ABCDEFGHIJ",
      email: "ops@acme.example",
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.join("\n").includes("an AWS region"));
    assert.equal(fs.existsSync(path.join(dir, "hosts")), false);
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
    assert.equal(example("aws.yml"), written("acme-aws"));
    assert.equal(example("ssh.yml"), written("acme-own"));
    initHost({ dir, profile: "docker" });
    assert.equal(example("docker.yml"), written("local"));
  });

  it("docker: no zone, no server, no key, no registry; names under localhost and the next steps on this machine", () => {
    const dir = tmp();
    const r = initHost({ dir, profile: "docker" });
    assert.equal(r.ok, true);
    // No --id: the host is `local`, the file `hosts/local.yml`.
    assert.deepEqual(r.written, [path.join("hosts", "local.yml")]);
    assert.equal(r.spec!.id, "local");
    const spec = r.spec!;
    assert.equal(spec.machine.provider, "existing");
    assert.equal(spec.runtime, "compose");
    assert.equal(spec.transport.provider, "local");
    assert.equal(spec.ingress.provider, "none");
    assert.equal(spec.access.provider, "none");
    assert.deepEqual(spec.dns.zones, ["localhost"]);
    assert.equal(spec.image?.namespace, "localhost/hq");
    assert.equal(spec.state.backend, "file");
    assert.deepEqual(manualDnsRecords(spec, "127.0.0.1"), []);
    // Without --gateway, as for every other profile: no sign-in, so nothing a person approves in a
    // browser, and the steps go straight from the images to one container of a public repository.
    assert.equal(spec.gateway, undefined);
    assert.doesNotMatch(
      fs.readFileSync(path.join(dir, "hosts", "local.yml"), "utf8"),
      /^gateway:/m,
    );
    assert.equal(r.next.length, 5);
    assert.ok(r.next[0]!.includes("`hq host images --host local`"), r.next[0]!);
    assert.ok(r.next[1]!.includes("`hq host up --host local`"), r.next[1]!);
    assert.match(
      r.next[2]!,
      /hq init devcontainer --dir \.\.\/<repo> --image localhost\/hq\/factory-base:5.*repo\.url.*Procfile\.dev.*HTTP 200/,
    );
    assert.ok(
      r.next[3]!.includes(
        "`hq container provision --host local --user <your GitHub login> --repo ../<repo>/.devcontainer/devcontainer.json`",
      ),
      r.next[3]!,
    );
    assert.ok(r.next[4]!.includes("--gateway"), r.next[4]!);
    const steps = r.next.join("\n");
    assert.doesNotMatch(
      steps,
      /record|REPLICATOR_STATE_TOKEN|ssh-keygen|setup github-app|setup plan|app\.localhost|--fleet/,
    );

    // With --gateway, the sign-in: the GitHub App first, then the pod from the fleet file.
    const signed = initHost({
      dir: tmp(),
      profile: "docker",
      gateway: true,
    });
    assert.equal(signed.spec!.gateway?.host, "gateway.localhost");
    const signedSteps = signed.next.join("\n");
    assert.ok(
      signedSteps.includes("hq setup github-app --host local"),
      signedSteps,
    );
    assert.ok(signedSteps.includes("hq host images --host local"), signedSteps);
    assert.ok(signedSteps.includes("open http://app.localhost"), signedSteps);

    const ported = initHost({
      dir: tmp(),
      profile: "docker",
      id: "laptop",
      port: "8080",
      gateway: true,
    });
    assert.equal(ported.spec!.transport.local?.port, 8080);
    assert.ok(
      ported.next.join("\n").includes("open http://app.localhost:8080"),
    );
    assert.ok(
      initHost({
        dir: tmp(),
        profile: "docker",
        gatewayTag: "v2.0.0",
      }).errors.includes("--gateway-tag belongs to --gateway"),
    );

    const refused = initHost({
      dir: tmp(),
      profile: "docker",
      zone: "dev.example.com",
      address: "203.0.113.10",
      port: "http",
    });
    assert.equal(refused.ok, false);
    assert.match(
      refused.errors.join("\n"),
      /--zone belongs to the profiles with a server/,
    );
    assert.match(refused.errors.join("\n"), /--address belongs/);
    assert.match(refused.errors.join("\n"), /--port `http` is not a port/);
    assert.ok(
      initHost({
        dir: tmp(),
        profile: "ssh",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.10",
        email: "a@b.example",
        port: "8080",
      }).errors.includes("--port belongs to --profile docker"),
    );
  });

  it("docker: --id names the host instead (a second person's computer in the same HQ)", () => {
    const dir = tmp();
    assert.equal(initHost({ dir, profile: "docker" }).ok, true);
    const second = initHost({ dir, profile: "docker", id: "bobs-laptop" });
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.written, [path.join("hosts", "bobs-laptop.yml")]);
    assert.ok(
      initHost({ dir, profile: "docker" }).errors[0]?.includes(
        "refusing to overwrite: hosts/local.yml",
      ),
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
    assert.equal(backend({}).backend, "file");
    const ci = backend({ ci: true });
    assert.equal(ci.backend, "ephemeral");
    assert.ok(
      ci.text?.includes(
        "ends with it, unless\n  # `hq state export` takes it along",
      ),
      ci.text,
    );
    assert.equal(backend({ ci: true, state: "file" }).backend, "file");
    assert.equal(backend({ state: "ephemeral" }).backend, "ephemeral");
    assert.ok(
      backend({ state: "r2" }).errors?.includes(
        "--state `r2` is not one of file, ephemeral",
      ),
    );
    assert.ok(
      initHost({
        dir: tmp(),
        profile: "ssh",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.10",
        email: "a@b.example",
        state: "ephemeral",
      }).errors.includes("--state `ephemeral` is not one of file, s3, r2"),
    );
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
    assert.deepEqual(manualDnsRecords(own, "203.0.113.10"), [
      "*.dev.example.com  A  203.0.113.10",
    ]);
    assert.ok(manualDnsRecords(own, "2001:db8::1")[0]?.includes("  AAAA  "));
    const ref = initHost({
      dir: tmp(),
      profile: "hetzner",
      id: "ref",
      zone: "dev.example.com",
      account: "0123456789abcdef0123456789abcdef",
    }).spec!;
    assert.deepEqual(manualDnsRecords(ref, "203.0.113.10"), []);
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
    assert.equal(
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
      0,
    );
    assert.ok(out.join("\n").includes("wrote hosts/box.yml"));
    assert.ok(out.join("\n").includes("hq plan host box"));
    assert.equal(
      await run(["init", "host", "--profile", "aws", "--dir", dir], io),
      1,
    );
    assert.ok(err.join("\n").includes("--region is required"));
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
    assert.equal(await run(["init", "host", "--profile", "docker"], io), 0);
    assert.equal(
      fs.existsSync(path.join(repo, ".hq", "hosts", "local.yml")),
      true,
    );
    assert.equal(fs.existsSync(path.join(repo, "hosts")), false);
    assert.equal(loadHostSpec("local", path.join(repo, ".hq")).id, "local");
  });
});

describe("init host reads the Cloudflare account from the token", () => {
  const accounts = (rows: unknown[], ok = true) =>
    (async (url: string, init?: { headers?: Record<string, string> }) => {
      assert.equal(url, "https://api.cloudflare.com/client/v4/accounts");
      assert.equal(init?.headers?.Authorization, "Bearer TOKEN-CANARY");
      return {
        ok,
        status: ok ? 200 : 403,
        text: async () => JSON.stringify({ result: rows }),
      };
    }) as never;

  it("answers the account when the token sees exactly one, and nothing otherwise", async () => {
    assert.deepEqual(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([{ id: ACCOUNT, name: "Acme" }]),
      ),
      { id: ACCOUNT, name: "Acme" },
    );
    assert.equal(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([
          { id: ACCOUNT, name: "a" },
          { id: ACCOUNT.replace(/0/g, "1"), name: "b" },
        ]),
      ),
      undefined,
    );
    assert.equal(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([], false),
      ),
      undefined,
    );
    assert.equal(
      await edgeAccountFromEnv(
        { CLOUDFLARE_API_TOKEN: "TOKEN-CANARY" } as NodeJS.ProcessEnv,
        accounts([{ id: "nope", name: "x" }]),
      ),
      undefined,
    );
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
    assert.equal(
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
      0,
    );
    assert.ok(
      err
        .join("\n")
        .includes("using the one Cloudflare account this token sees: Acme"),
    );
    assert.equal(read(dir, "box").state.accountId, ACCOUNT);
    assert.ok(![...out, ...err].join("\n").includes("TOKEN-CANARY"));
  });
});

describe("init host --gateway", () => {
  const make = (extra: Record<string, unknown>) => {
    const dir = tempDir("init-gw-");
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
      assert.equal(r.ok, true);
      assertParts(r.spec!.gateway, {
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
    assertParts(tagged.r.spec!.gateway, {
      imageTag: "v9.9.9",
    });
    assert.notEqual(tagged.r.spec!.gateway!.app?.serve, "host");
  });

  it("names who manages it, or says that somebody has to be named", () => {
    const ssh = {
      profile: "ssh",
      address: "203.0.113.10",
      email: "a@b.co",
      gateway: true,
    };
    const named = make({ ...ssh, managers: ["alice", "bob"] }).r;
    assert.deepEqual(named.spec!.gateway!.defaultManagers, ["alice", "bob"]);
    assert.ok(!named.next.join("\n").includes("defaultManagers"));
    assert.ok(make(ssh).r.next.join("\n").includes("defaultManagers"));
    const flags = (more: Record<string, unknown>) =>
      hostInitOptions({ gateway: true, ...more } as never, "/hq", {}).managers;
    assert.deepEqual(flags({ users: ["alice,bob"] }), ["alice"]);
    assert.deepEqual(flags({ users: ["alice"], managers: ["carol"] }), [
      "carol",
    ]);
  });

  it("leaves the file as it was without the flag, and refuses a tag without it or a bad one", () => {
    const { r } = make({
      profile: "ssh",
      address: "203.0.113.10",
      email: "a@b.co",
    });
    assert.equal(r.spec!.gateway, undefined);
    assert.ok(r.next.join("\n").includes("re-run with `--gateway`"));
    for (const bad of [
      { gatewayTag: "v1.0.0" },
      { gateway: true, gatewayTag: "not a tag" },
    ])
      assert.equal(
        make({
          profile: "ssh",
          address: "203.0.113.10",
          email: "a@b.co",
          ...bad,
        }).r.ok,
        false,
      );
  });

  it("leaves the sign-in secrets to the plan, which names the two commands that make them", () => {
    const { r } = make({
      profile: "ssh",
      address: "203.0.113.10",
      email: "a@b.co",
      gateway: true,
    });
    const next = r.next.join("\n");
    assert.ok(next.includes("hq setup plan --host h1"), next);
    for (const name of [
      "gatewayAppId",
      "gatewayAppPrivateKey",
      "gatewayGithubClientId",
      "gatewayGithubClientSecret",
    ])
      assert.ok(!next.includes(`store \`${name}\``), next);
  });
});

describe("init host --private-images", () => {
  const make = (extra: Record<string, unknown>) =>
    initHost({
      dir: tempDir("init-priv-"),
      id: "h1",
      zone: "example.com",
      profile: "ssh",
      address: "203.0.113.10",
      email: "a@b.co",
      ...extra,
    } as never);

  it("adds the registry read token the host's pulls need (the plan lists it)", () => {
    const r = make({ privateImages: true, gateway: true });
    assert.equal(r.ok, true);
    assert.equal(r.spec!.image?.pull?.tokenFrom, "secret:ghcrPullToken");
    assert.ok(!r.next.join("\n").includes("ghcrPullToken"));
  });

  it("is absent without the flag", () => {
    const r = make({});
    assert.equal(r.spec!.image?.pull, undefined);
    assert.ok(!r.next.join("\n").includes("ghcrPullToken"));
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
    assert.deepEqual(r.errors, []);
    const spec = read(dir, "box");
    assert.equal(spec.machine.provider, "terraform");
    assertParts(spec.machine.terraform, {
      folder: "infra",
      addressOutput: "server_ip",
      apply: false,
    });
    assert.equal(
      path.resolve(dir, "hosts", spec.terraform.infra!.dir),
      path.join(at, "infra"),
    );
    assert.equal(spec.transport.ssh?.address, undefined);
    assert.match(
      r.next[0]!,
      /runs `terraform output` in it, reads `server_ip` and applies nothing/,
    );
  });

  it("two folders, or two addresses, are a person's choice: it lists them", () => {
    const two = checkout({ "a/main.tf": ROOT + IP, "b/main.tf": ROOT + IP });
    const many = initHost({ ...FLAGS, dir: tmp(), checkouts: [two] });
    assert.match(many.errors.join(), /say where the server is.*\/a .*\/b /);
    const dir = tmp();
    const named = { ...FLAGS, dir, terraform: path.join(two, "b") };
    fs.appendFileSync(path.join(two, "b/main.tf"), 'output "app_ip" {}\n');
    assert.match(
      initHost(named).errors.join(),
      /--terraform-output <name>.*server_ip, app_ip/,
    );
    assert.match(
      initHost({ ...named, terraformOutput: "nope" }).errors.join(),
      /not an output/,
    );
    assert.deepEqual(
      initHost({ ...named, terraformOutput: "app_ip" }).errors,
      [],
    );
    assert.equal(read(dir, "box").machine.terraform?.addressOutput, "app_ip");
  });

  it("an address and a folder are two answers, and a folder belongs to ssh alone", () => {
    const at = checkout({ "main.tofu": ROOT + IP });
    assert.equal(
      initHost({ ...FLAGS, dir: tmp(), address: "203.0.113.9", terraform: at })
        .errors.length,
      1,
    );
    assert.match(
      initHost({
        ...FLAGS,
        profile: "docker",
        zone: undefined,
        email: undefined,
        dir: tmp(),
        terraform: at,
      }).errors.join(),
      /--terraform belongs/,
    );
    const dir = tmp();
    assert.deepEqual(initHost({ ...FLAGS, dir, terraform: at }).errors, []);
    assert.ok(
      read(dir, "box").terraform.infra?.dir?.includes(path.basename(at)),
    );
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
    assert.equal(code, 0);
    assert.ok(said.join("\n").includes("wrote"), said.join("\n"));
    assert.equal(
      read(path.join(hq, ".hq"), "box").terraform.infra?.dir,
      "../../terraform",
    );
  });
});
