import assert from "node:assert/strict";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { ActionNeededError } from "../src/shared/action-needed.ts";
import { ensureHostKeypair, hostUp } from "../src/host/up.ts";
import { hostDown } from "../src/host/down.ts";
import { rememberSpecDir } from "../src/providers/custom.ts";
import { profilesOf } from "../src/host/profiles.ts";
import { spawnTerraform } from "../src/providers/terraform-run.ts";
import {
  terraformAcquire,
  terraformDoctor,
  terraformList,
  terraformPrograms,
  terraformRelease,
  terraformResolve,
  type TerraformContext,
} from "../src/providers/terraform.ts";
import { withTerraformOutputs } from "../src/providers/secrets/terraform-outputs.ts";
import type { SecretsProvider } from "../src/providers/secrets/types.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { requiredSecrets } from "../src/schema/preflight.ts";
import { handedOverEngine } from "./helpers/handed-over-engine.ts";
import { freshSpec, TEST_SECRETS } from "./helpers/specs.ts";

/**
 * The Terraform folders of a host: one declares its server, and their outputs can be secrets. The folder is a real
 * configuration (`fixtures/terraform-host`), run by a stand-in for `terraform` (`helpers/fake-terraform.ts`)
 * and, on a machine that has the real one, by that too.
 */
const TOKEN = "fake-provider-token-LEAK-CANARY";
const FAKE = path.join(import.meta.dirname, "helpers", "fake-terraform.ts");
const HAS_REAL =
  spawnSync("terraform", ["version"], {
    env: { ...process.env, CHECKPOINT_DISABLE: "1" },
  }).status === 0;

let tmp: string;
before(() => {
  tmp = tempDir("terraform-provider-");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
/** `folder` is the entry under `terraform`; `machine` what `machine.terraform` says of it. */
function world(
  machine: Record<string, unknown> = {},
  real = false,
  folder: Record<string, unknown> = {},
) {
  const cwd = path.join(tmp, `w${++counter}`);
  const dir = path.join(cwd, "infra");
  fs.cpSync(path.join(import.meta.dirname, "fixtures", "terraform-host"), dir, {
    recursive: true,
  });
  const bin = path.join(cwd, "bin");
  fs.mkdirSync(bin);
  if (!real)
    for (const name of ["terraform", "tofu"])
      fs.symlinkSync(FAKE, path.join(bin, name));
  const spec = freshSpec({
    terraform: { infra: { dir: "./infra", ...folder } },
    machine: {
      provider: "terraform",
      terraform: { folder: "infra", ...machine },
      firewall: { ssh: true },
    },
    runtime: "compose",
    transport: { provider: "ssh", ssh: { user: "ubuntu" } },
    ingress: { provider: "none" },
    access: { provider: "none" },
  } as never);
  const lines: string[] = [];
  const ctx: TerraformContext = {
    spec,
    secrets: { ...TEST_SECRETS, fakeToken: TOKEN },
    cwd,
    log: (l) => lines.push(l),
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: cwd,
      AWS_PROFILE: "work",
      REPLICATOR_STATE_TOKEN: "the-engine's-own",
    },
  };
  const calls = (): {
    sub: string;
    args: string[];
    env: Record<string, string>;
  }[] =>
    fs.existsSync(path.join(dir, "calls.jsonl"))
      ? fs
          .readFileSync(path.join(dir, "calls.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  /** The owner's own `terraform apply`, outside HQ. */
  const ownerApplies = async () => {
    for (const args of [
      ["init", "-input=false"],
      ["plan", `-out=${path.join(cwd, "p")}`],
      ["apply", path.join(cwd, "p")],
    ]) {
      const r = await spawnTerraform({
        command: "terraform",
        args,
        cwd: dir,
        env: ctx.env as Record<string, string>,
        onLine: () => {},
      });
      assertParts(r, { code: 0 });
    }
  };
  return { spec, ctx, lines, dir, calls, ownerApplies };
}

for (const real of [false, true])
  (real && !HAS_REAL ? describe.skip : describe)(
    real ? "with the real terraform" : "with the stand-in",
    () => {
      it("apply: false reads the address its owner's apply left, applies nothing and gives nothing back", async () => {
        const w = world({}, real);
        await assert.rejects(terraformAcquire(w.ctx), {
          message:
            /holds no output `address`: run `terraform apply` there first/,
        });
        assert.equal(await terraformResolve(w.ctx), undefined);
        await w.ownerApplies();
        const state = () =>
          fs.readFileSync(path.join(w.dir, "terraform.tfstate"), "utf8");
        const before = state();

        await terraformDoctor(w.ctx);
        const m = await terraformAcquire(w.ctx);
        assertParts(m, {
          address: "198.51.100.7",
          created: false,
        });
        assert.deepEqual(await terraformResolve(w.ctx), m);
        assert.deepEqual(await terraformList(w.ctx), []);
        await assert.rejects(terraformRelease(w.ctx, m.identity), {
          message: /nothing was destroyed/,
        });
        assert.equal(state(), before);
      });

      it("apply: true makes the server with the host's public key, once; down destroys exactly the machine it listed", async () => {
        const w = world({ apply: true }, real);
        await terraformDoctor(w.ctx);
        const made = await terraformAcquire(w.ctx);
        assertParts(made, {
          address: "198.51.100.7",
          created: true,
        });
        assert.ok(
          fs
            .readFileSync(path.join(w.dir, "terraform.tfstate"), "utf8")
            .includes(TEST_SECRETS.hostSshPublicKey!),
        );
        assert.equal((await terraformAcquire(w.ctx)).created, false);

        assert.deepEqual(await terraformList(w.ctx), [made.identity]);
        await assert.rejects(
          terraformRelease(w.ctx, { ...made.identity, cloudId: "192.0.2.1" }),
          { message: /nothing was destroyed/ },
        );
        assert.notEqual(await terraformResolve(w.ctx), undefined);
        await terraformRelease(w.ctx, made.identity);
        assert.deepEqual(await terraformList(w.ctx), []);
        assert.equal(await terraformResolve(w.ctx), undefined);
      });

      it("a plan that would replace the server is refused, and the server stays", async () => {
        const w = world({ apply: true }, real);
        await terraformAcquire(w.ctx).catch(async () => {
          await terraformDoctor(w.ctx);
          await terraformAcquire(w.ctx);
        });
        const bigger: TerraformContext = {
          ...w.ctx,
          spec: {
            ...w.spec,
            machine: {
              ...w.spec.machine,
              terraform: {
                ...w.spec.machine.terraform!,
                variables: { size: "large" },
              },
            },
          },
        };
        await assert.rejects(terraformAcquire(bigger), {
          message:
            /would delete or replace terraform_data\.server.*nothing was applied/s,
        });
        assert.equal((await terraformResolve(w.ctx))?.address, "198.51.100.7");
      });

      it("a variable the folder does not declare is Terraform's own refusal, by name", async () => {
        const w = world(
          { apply: true, sshKeyVariable: "authorized_key" },
          real,
        );
        await terraformDoctor(w.ctx);
        await assert.rejects(terraformAcquire(w.ctx), {
          message: /`terraform plan` failed.*authorized_key/s,
        });
      });

      it("one folder holds the servers of several hosts, each by its name in the output's map", async () => {
        const w = world({ addressOutput: "servers" }, real);
        await w.ownerApplies();
        const as = (id: string, block = {}) => {
          const spec = { ...w.spec, id };
          spec.machine = {
            ...spec.machine,
            terraform: { ...spec.machine.terraform!, ...block },
          };
          return terraformResolve({ ...w.ctx, spec });
        };
        assert.equal((await as("eu"))?.address, "198.51.100.7");
        assert.equal((await as("us"))?.address, "198.51.100.9");
        assert.equal(
          (await as("acme-us", { addressKey: "us" }))?.address,
          "198.51.100.9",
        );
        assert.equal(await as("later"), undefined);
        await assert.rejects(as("asia"), {
          message:
            /names .*eu.*, and not `asia`: add it there and apply, .*addressKey/,
        });
        await assert.rejects(as("eu", { apply: true }), {
          message: /holds several servers.*belongs to one host/,
        });
      });

      it("an output is a secret of the host: read when asked for, beside the ones its store holds", async () => {
        const w = world({}, real);
        await w.ownerApplies();
        const set = mock.fn(async () => {});
        const store: SecretsProvider = {
          kind: "orchestrator",
          resolve: async (names) =>
            Object.fromEntries(names.map((n) => [n, `stored-${n}`])),
          list: async () => ["apiKey"],
          set,
          describe: () => "the store",
        };
        const spec = HostSpecSchema.parse({
          ...JSON.parse(JSON.stringify(w.spec)),
          terraform: {
            infra: { dir: "./infra", env: { TF_TOKEN_x: "secret:tfToken" } },
          },
          secrets: {
            provider: "orchestrator",
            terraform: {
              DB_PASSWORD: "infra.admin_password",
              DB_POOL: "infra.pool",
              GONE: "infra.gone",
            },
          },
        });
        const p = withTerraformOutputs(store, spec, {
          cwd: w.ctx.cwd,
          log: w.ctx.log,
          env: w.ctx.env,
        });
        assert.deepEqual(
          await p.resolve(["DB_PASSWORD", "DB_POOL", "apiKey"]),
          {
            DB_PASSWORD: "sensitive-LEAK-CANARY",
            DB_POOL: '{"size":5,"tls":true}',
            apiKey: "stored-apiKey",
          },
        );
        await assert.rejects(p.resolve(["GONE"]), {
          message:
            /GONE is the output `gone` of \.\/infra .* no such output: apply it there first/,
        });
        assert.deepEqual(await p.list(), [
          "apiKey",
          "DB_PASSWORD",
          "DB_POOL",
          "GONE",
        ]);
        await assert.rejects(p.set!("DB_PASSWORD", "x"), {
          message: /change it there/,
        });
        await p.set!("apiKey", "x");
        assert.equal(set.mock.callCount(), 1);
        assert.ok(!w.lines.join("\n").includes("LEAK-CANARY"));
        if (real) return;
        // Read once, with what it signs in with from the store; nothing is read when nothing of it is asked.
        const reads = () => w.calls().filter((c) => c.sub === "output");
        assert.equal(reads().length, 1);
        assert.equal(reads()[0]!.env.TF_TOKEN_x, "stored-tfToken");
      });

      it("neither a sensitive output nor the plan's JSON is ever logged", async () => {
        const w = world({ apply: true }, real);
        await terraformDoctor(w.ctx);
        await terraformAcquire(w.ctx);
        await terraformResolve(w.ctx);
        assert.match(w.lines.join("\n"), /terraform apply: Apply complete/);
        assert.ok(!w.lines.join("\n").includes("LEAK-CANARY"));
      });
    },
  );

describe("`host up` and `host down` of a host in a Terraform folder", () => {
  const { PATH, GITHUB_ACTIONS } = process.env;
  // These run as from a person's machine: on a hosted runner a state in a file is refused, which has a test of its own.
  beforeEach(() => {
    delete process.env.GITHUB_ACTIONS;
  });
  afterEach(() => {
    process.env.PATH = PATH;
    if (GITHUB_ACTIONS !== undefined)
      process.env.GITHUB_ACTIONS = GITHUB_ACTIONS;
  });
  async function up(block: Record<string, unknown>) {
    const w = world(block);
    process.env.PATH = w.ctx.env!.PATH;
    rememberSpecDir(w.spec, w.ctx.cwd);
    if (!block.apply) await w.ownerApplies();
    const engine = () =>
      handedOverEngine({ machines: () => 1, secrets: TEST_SECRETS });
    const e = engine();
    const out = await hostUp(w.spec, e.deps);
    assert.equal(out.serverIp, "198.51.100.7");
    assertParts(e.sshScripts.at(-1)!.target, {
      host: "198.51.100.7",
      user: "ubuntu",
    });
    return { w, engine };
  }

  it("a folder HQ reads: down stops what HQ started on the server and leaves the folder as it was", async () => {
    const { w, engine } = await up({});
    const state = path.join(w.dir, "terraform.tfstate");
    const before = fs.readFileSync(state, "utf8");
    const e = engine();
    const steps = await hostDown(w.spec, e.deps);
    assert.equal(e.sshScripts.length, 1);
    assert.equal(e.sshScripts[0]!.target.host, "198.51.100.7");
    assert.ok(!steps.map((s) => s[1]).includes("exec:index/machine:Machine"));
    assert.equal(fs.readFileSync(state, "utf8"), before);
  });

  it("two hosts of one folder: each is brought up on its own server", async () => {
    const w = world({ addressOutput: "servers" });
    process.env.PATH = w.ctx.env!.PATH;
    await w.ownerApplies();
    const at: string[] = [];
    for (const id of ["eu", "us"]) {
      const spec = freshSpec({
        ...JSON.parse(JSON.stringify(w.spec)),
        id,
        namePrefix: id,
      } as never);
      rememberSpecDir(spec, w.ctx.cwd);
      const e = handedOverEngine({ machines: () => 1, secrets: TEST_SECRETS });
      await hostUp(spec, e.deps);
      at.push(e.sshScripts.at(-1)!.target.host);
    }
    assert.deepEqual(at, ["198.51.100.7", "198.51.100.9"]);
  });

  it("a folder HQ applies: a dry run destroys nothing, and down destroys the folder after the stack", async () => {
    const { w, engine } = await up({ apply: true });
    const dry = await hostDown(w.spec, engine().deps, { dryRun: true });
    assert.ok(dry.map((s) => s[2]).includes(`exec:${w.spec.id}::198.51.100.7`));
    assert.notEqual(await terraformResolve(w.ctx), undefined);
    const e = engine();
    await hostDown(w.spec, e.deps);
    assert.ok(e.ops.includes("destroy"));
    assert.equal(await terraformResolve(w.ctx), undefined);
  });
});

describe("what terraform is run with", () => {
  it("its own secrets and the names passed on, never the engine's environment", async () => {
    const w = world({}, false, {
      workspace: "dev",
      backendConfig: ["bucket=acme-state"],
      env: { TF_TOKEN_app_terraform_io: "secret:fakeToken" },
      passEnv: ["AWS_PROFILE"],
    });
    // A lock file written by OpenTofu is what says that the folder is OpenTofu's.
    fs.writeFileSync(
      path.join(w.dir, ".terraform.lock.hcl"),
      'provider "registry.opentofu.org/hashicorp/aws" {}\n',
    );
    await terraformDoctor(w.ctx);
    assert.ok(
      w
        .calls()
        .find((c) => c.sub === "init")!
        .args.includes("-backend-config=bucket=acme-state"),
    );
    const { env } = w.calls()[0]!;
    assertParts(env, {
      TF_TOKEN_app_terraform_io: TOKEN,
      TF_WORKSPACE: "dev",
      AWS_PROFILE: "work",
      TF_INPUT: "0",
      CHECKPOINT_DISABLE: "1",
    });
    assert.ok(!("REPLICATOR_STATE_TOKEN" in env));
    assert.ok(w.lines.join("\n").includes("tofu init:"));
  });

  it("the version the folder pins is the only one that runs, and the one a workflow installs", async () => {
    const pinned = (version: string) => {
      const w = world();
      fs.writeFileSync(path.join(w.dir, ".terraform-version"), `${version}\n`);
      return w;
    };
    await terraformDoctor(pinned("1.17.3").ctx);
    const w = pinned("1.16.0");
    for (const verb of [terraformDoctor, terraformResolve])
      await assert.rejects(verb(w.ctx), {
        message:
          /pins terraform 1\.16\.0, and the one on this machine is 1\.17\.3/,
      });
    assert.deepEqual(
      new Set(w.calls().map((c) => c.sub)),
      new Set(["version"]),
    );
    assert.deepEqual(terraformPrograms(w.spec, w.ctx.cwd), [
      { dir: "./infra", command: "terraform", version: "1.16.0" },
    ]);
    const loose = world();
    assertParts(terraformPrograms(loose.spec, loose.ctx.cwd), [
      { version: null },
    ]);
  });

  it("a missing program and a missing folder say what to do", async () => {
    const w = world();
    w.ctx.env = { PATH: "/nowhere" };
    await assert.rejects(terraformDoctor(w.ctx), {
      message: /`terraform` could not be started .* install it/,
    });
    await assert.rejects(
      terraformDoctor(world({}, false, { dir: "./elsewhere" }).ctx),
      { message: /elsewhere holds no Terraform files/ },
    );
  });

  it("an output that is not one address is refused; another output is named", async () => {
    const w = world({ addressOutput: "both" });
    await w.ownerApplies();
    await assert.rejects(terraformResolve(w.ctx), {
      message:
        /the output `both` of \.\/infra is not one host name or IP address/,
    });
  });

  it("a state in a file is refused on a runner that is thrown away, when HQ would apply", async () => {
    const hosted = { GITHUB_ACTIONS: "true" };
    const w = world({ apply: true });
    Object.assign(w.ctx.env!, hosted);
    await assert.rejects(terraformDoctor(w.ctx), { message: /remote backend/ });
    fs.writeFileSync(
      path.join(w.dir, ".terraform", "terraform.tfstate"),
      JSON.stringify({ backend: { type: "s3" } }),
    );
    assert.notEqual(await terraformDoctor(w.ctx), undefined);
  });
});

describe("the spec", () => {
  const issues = (machine: Record<string, unknown>, transport = {}) =>
    (
      HostSpecSchema.safeParse({
        ...JSON.parse(JSON.stringify(world().spec)),
        machine: { firewall: { ssh: true }, ...machine },
        transport: { provider: "ssh", ...transport },
      }).error?.issues ?? []
    )
      .map((i) => i.message)
      .join("\n");

  it("needs its block and only its block, over ssh, with the address left to the folder", () => {
    assert.ok(
      issues({ provider: "terraform" }).includes(
        "needs a `terraform` block (the folder: `folder`)",
      ),
    );
    assert.ok(
      issues({ provider: "existing", terraform: { folder: "infra" } }).includes(
        "belongs to `machine.provider: terraform`",
      ),
    );
    assert.ok(
      issues(
        { provider: "terraform", terraform: { folder: "infra" } },
        { ssh: { address: "198.51.100.7" } },
      ).includes("drop `transport.ssh.address`"),
    );
  });

  it("variables are for a folder HQ applies, and never the key's own", () => {
    const tf = (t: Record<string, unknown>) =>
      issues({ provider: "terraform", terraform: { folder: "infra", ...t } });
    assert.ok(tf({ variables: { size: "s" } }).includes("`apply: true`"));
    assert.ok(
      tf({ apply: true, variables: { ssh_public_key: "k" } }).includes(
        "is the variable HQ fills",
      ),
    );
    assert.equal(tf({ apply: true, variables: { size: "s" } }), "");
  });

  it("names only folders the spec holds, and signs in with what is stored", () => {
    const says = (over: Record<string, unknown>) =>
      (
        HostSpecSchema.safeParse({
          ...JSON.parse(JSON.stringify(world().spec)),
          ...over,
        }).error?.issues ?? []
      )
        .map((i) => i.message)
        .join("\n");
    const secrets = (DB: string) => ({
      secrets: { provider: "orchestrator", terraform: { DB } },
    });
    assert.equal(says(secrets("infra.db")), "");
    assert.ok(says(secrets("db")).includes("`<folder>.<output>`"));
    assert.ok(
      says(secrets("data.db")).includes(
        "`data` is not a name under `terraform`, which holds infra",
      ),
    );
    assert.ok(says({ terraform: {} }).includes("which holds no folder"));
    assert.ok(
      says({
        ...secrets("infra.db"),
        terraform: { infra: { dir: "x", env: { X: "secret:DB" } } },
      }).includes("is itself an output"),
    );
  });

  it("is the `ssh` profile; HQ mints the key only for a server it makes", async () => {
    const read = world({}, false, {
      env: { X: "secret:fakeToken" },
    }).spec;
    const applied = world({ apply: true }).spec;
    assert.deepEqual(
      profilesOf(read).map((p) => p.id),
      ["ssh"],
    );
    assert.equal(machineProvider(read).createsServer, false);
    assert.equal(machineProvider(applied).createsServer, true);
    assert.equal(machineProvider(read).ownsFirewall, false);
    assert.ok(
      requiredSecrets(read)
        .map((s) => s.name)
        .includes("fakeToken"),
    );
    const store = {
      describe: () => "the store",
      resolve: async (names: string[]) => {
        const { MissingSecretsError } = await import(
          "../src/providers/secrets/types.ts"
        );
        throw new MissingSecretsError(names, "the store");
      },
      set: async () => {},
    };
    const ensure = (spec: HostSpec) =>
      ensureHostKeypair(
        spec,
        {
          keygen: async () => ({ privateKey: "a", publicKey: "b" }),
          log: () => {},
        },
        store as never,
      );
    await assert.rejects(ensure(read), ActionNeededError);
    assert.equal(await ensure(applied), "minted");
  });
});

it("the example is a spec the engine accepts, and its folder has the output the spec names", () => {
  const examples = path.join(import.meta.dirname, "..", "..", "..", "examples");
  const file = path.join(examples, ".hq", "hosts", "terraform.yml");
  const spec = HostSpecSchema.parse(yaml.parse(fs.readFileSync(file, "utf8")));
  const {
    folder: name,
    addressOutput,
    sshKeyVariable,
  } = spec.machine.terraform!;
  const { dir } = spec.terraform[name]!;
  const folder = fs.readFileSync(
    path.join(path.dirname(file), dir, "main.tf"),
    "utf8",
  );
  assert.ok(folder.includes(`output "${addressOutput}"`), folder);
  assert.ok(folder.includes(`variable "${sshKeyVariable}"`), folder);
});
