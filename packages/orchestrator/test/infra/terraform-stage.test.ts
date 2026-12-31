import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { orchestrator, type TerraformStage } from "../../src/index.ts";
import { run, type Io } from "../../src/cli.ts";
import { checkPolicy } from "../../src/infra/policy.ts";
import { stepOf } from "../../src/infra/terraform-driver.ts";
import { fakeSecretStore } from "../helpers/fake-infra.ts";

/**
 * `terraform(ctx)`: the infra verbs over a repository's own Terraform folder. The folder is a real configuration
 * (`fixtures/terraform-stage`), run by a stand-in for `terraform` and, where it is installed, by the real one.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const PASSWORD = "hunter2-LEAK-CANARY";
const FAKE = path.join(
  import.meta.dirname,
  "..",
  "helpers",
  "fake-terraform-stage.ts",
);
const HAS_REAL =
  spawnSync("terraform", ["version"], {
    env: { ...process.env, CHECKPOINT_DISABLE: "1" },
  }).status === 0;

let tmp: string;
before(() => {
  tmp = tempDir("terraform-stage-");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.TEST_VARIABLES;
  delete process.env.TEST_REPLACEABLE;
});

let counter = 0;
function world(real: boolean, env: NodeJS.ProcessEnv = {}) {
  const root = path.join(tmp, `w${++counter}`);
  fs.cpSync(
    path.join(import.meta.dirname, "..", "fixtures", "terraform-stage"),
    root,
    {
      recursive: true,
    },
  );
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  if (!real) fs.symlinkSync(FAKE, path.join(bin, "terraform"));
  const work = path.join(root, "work");
  const objects = new Map<string, string>();
  const said: string[] = [];
  const { io: infra } = fakeSecretStore({ databasePassword: PASSWORD });
  const io: Io = {
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      REPLICATOR_STATE_TOKEN: "the-engine's-own",
      ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
      ORCHESTRATOR_WORKDIR: work,
      ...env,
    },
    infra,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const at = String(url);
      if (at.startsWith("https://runner.test/"))
        return new Response(JSON.stringify({ value: `token-for-${at}` }));
      const key = at.split("/objects/")[1];
      if (key && init?.method === "PUT")
        objects.set(decodeURIComponent(key), String(init.body));
      if (key && init?.method === "DELETE")
        objects.delete(decodeURIComponent(key));
      return new Response(JSON.stringify({ success: true, result: {} }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  };
  const verb = (name: string, stage: string, ...more: string[]) => {
    said.length = 0;
    return run(
      [
        "infra",
        ...name.split(" "),
        "--config",
        path.join(root, "orchestrator.config.ts"),
        "--stage",
        stage,
        ...more,
      ],
      io,
    );
  };
  // On a runner a secret is first named to the runner itself, which hides it and never shows that line.
  const text = () =>
    said.filter((line) => !line.startsWith("::add-mask::")).join("\n");
  const digest = () => /plan digest: (\S+)/.exec(text())![1]!;
  /** Every file left in the work folder, but Terraform's own data. */
  const left = () =>
    (fs.readdirSync(work, { recursive: true }) as string[]).filter(
      (f) =>
        !f.includes("terraform-data") &&
        fs.statSync(path.join(work, f)).isFile(),
    );
  return {
    root,
    verb,
    text,
    digest,
    left,
    objects,
    infra: path.join(root, "infra"),
  };
}

for (const real of [false, true])
  (real && !HAS_REAL ? describe.skip : describe)(
    real ? "with the real terraform" : "with the stand-in",
    () => {
      it("plans a stage, applies the plan that was read, and applies no other", async () => {
        const w = world(real);
        assert.equal(await w.verb("diff", "staging"), 0);
        assert.ok(
          w.text().includes("create terraform_data terraform_data.database"),
        );
        assert.ok(
          w.text().includes('create terraform_data terraform_data.web["a::b"]'),
        );
        assert.ok(w.text().includes("acme/staging: 2 step(s), policy ok"));
        assert.ok(!w.text().includes(PASSWORD));
        assert.deepEqual(w.left(), []);
        const approved = w.digest();

        assert.equal(
          await w.verb("deploy", "staging", "--approve", approved),
          0,
        );
        assert.ok(w.text().includes("acme/staging deployed: url"));
        assert.ok(!w.text().includes(PASSWORD));
        assert.deepEqual(w.left(), []);

        // The same approval is no approval of what comes next.
        process.env.TEST_VARIABLES = JSON.stringify({ size: "large" });
        assert.equal(
          await w.verb("deploy", "staging", "--approve", approved),
          1,
        );
        assert.ok(w.text().includes("the plan changed since it was approved"));
        assert.equal(await w.verb("diff", "staging"), 0);
        assert.ok(
          w
            .text()
            .includes(
              "update terraform_data terraform_data.database (input, output)",
            ),
        );
        delete process.env.TEST_VARIABLES;
        assert.equal(await w.verb("diff", "staging"), 0);
        assert.ok(w.text().includes("acme/staging: 0 step(s), policy ok"));
      });

      it("keeps the stages apart, and lets a protected one lose nothing that is not named", async () => {
        const w = world(real);
        assert.equal(await w.verb("deploy", "staging"), 0);
        assert.equal(await w.verb("deploy", "production"), 0);
        const outputs = path.join(w.root, "outputs.json");
        const env = path.join(w.root, "app.env");
        assert.equal(
          await w.verb(
            "deploy",
            "production",
            "--outputs-out",
            outputs,
            "--env-out",
            env,
          ),
          0,
        );
        assert.deepEqual(JSON.parse(fs.readFileSync(outputs, "utf8")), {
          url: "https://production.acme.example",
        });
        assert.ok(
          fs
            .readFileSync(env, "utf8")
            .includes(`DATABASE_URL=postgres://app:${PASSWORD}@db`),
        );
        assert.ok(!w.text().includes(PASSWORD));

        process.env.TEST_VARIABLES = JSON.stringify({ release: "2" });
        assert.equal(await w.verb("diff", "staging"), 0);
        assert.equal(await w.verb("deploy", "production"), 1);
        assert.ok(
          w
            .text()
            .includes(
              'protected-stage: replace terraform_data `terraform_data.web["a::b"]`',
            ),
        );
        // Named once by who runs it, or for good by the repository.
        assert.equal(
          await w.verb(
            "diff",
            "production",
            "--allow-destroy",
            'terraform_data.web["a::b"]',
          ),
          0,
        );
        process.env.TEST_REPLACEABLE = "terraform_data";
        assert.equal(await w.verb("deploy", "production"), 0);
      });

      it("removes a stage only when it is confirmed, and a preview with its workspace", async () => {
        const w = world(real);
        assert.equal(await w.verb("deploy", "staging"), 0);
        assert.equal(await w.verb("remove", "staging"), 1);
        assert.ok(w.text().includes("acme/staging holds 2 resource(s)"));
        assert.equal(
          await w.verb("remove", "staging", "--confirm", "remove staging"),
          0,
        );
        assert.ok(
          w
            .text()
            .includes("acme/staging removed: 2 resource(s) deleted, none left"),
        );

        assert.equal(await w.verb("deploy", "pr-7"), 0);
        const kept = () =>
          (fs.readdirSync(w.infra, { recursive: true }) as string[]).filter(
            (f) => f.includes("pr-7"),
          );
        assert.notDeepEqual(kept(), []);
        assert.equal(await w.verb("remove", "pr-7"), 0);
        assert.deepEqual(kept(), []);
        assert.deepEqual(w.left(), []);
      });

      it("finds no drift in a stage that was just applied, and leaves the person's own folder alone", async () => {
        const w = world(real);
        assert.equal(await w.verb("deploy", "staging"), 0);
        assert.equal(await w.verb("drift", "staging"), 0);
        assert.ok(w.text().includes("acme/staging: no drift"));
        assert.equal(fs.existsSync(path.join(w.infra, ".terraform")), false);
      });
    },
  );

describe("a stage's Terraform folder", () => {
  it("reports what changed outside, and not what a provider fills in when it reads", async () => {
    const w = world(false);
    assert.equal(await w.verb("deploy", "staging"), 0);
    fs.writeFileSync(path.join(w.infra, "drifted"), "");
    assert.equal(await w.verb("drift", "staging"), 2);
    assert.ok(!w.text().includes("terraform_data.database"));
    assert.ok(
      w
        .text()
        .includes('changed terraform_data terraform_data.web["a::b"] (gone)'),
    );
  });

  it("a held lock names the verb that clears it, and the verb clears it", async () => {
    const w = world(false);
    fs.writeFileSync(path.join(w.infra, "locked"), "");
    assert.equal(await w.verb("diff", "staging"), 1);
    assert.match(
      w.text(),
      /hq infra unlock --config \S+ --stage staging --yes/,
    );
    assert.equal(await w.verb("unlock", "staging", "--yes"), 0);
    assert.equal(await w.verb("diff", "staging"), 0);
  });

  it("a state kept in a file is refused on a runner that is thrown away", async () => {
    const w = world(false, {
      GITHUB_ACTIONS: "true",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.test/",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer",
    });
    assert.equal(await w.verb("diff", "staging"), 1);
    assert.ok(w.text().includes("infra keeps its Terraform state in a file"));
    assert.deepEqual(w.left(), []);
  });

  it("signs in with the run's own identity, for the audience the stage names, and leaves no token behind", async () => {
    const runner = {
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "self-hosted",
    };
    const w = world(false, {
      ...runner,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.test/",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer",
    });
    assert.equal(await w.verb("deploy", "staging"), 0);
    const token = "token-for-https://runner.test/?audience=sts.example";
    assert.ok(w.text().includes(`signed in with ${token.length} characters`));
    assert.deepEqual(w.left(), []);
    const none = world(false, runner);
    assert.equal(await none.verb("diff", "staging"), 1);
    assert.ok(none.text().includes("id-token: write"));
  });

  it("says which program a runner installs, without a credential", async () => {
    const w = world(false);
    assert.equal(await w.verb("stage", "production"), 0);
    assertParts(JSON.parse(w.text()), {
      kind: "stage",
      terraform: { dir: "infra", command: "terraform", version: "1.17.3" },
    });
  });

  it("--import is the folder's own `import` block", async () => {
    const w = world(false);
    assert.equal(await w.verb("diff", "staging", "--import", "a=b"), 2);
    assert.ok(w.text().includes("`import` block"));
  });
});

describe("orchestrator.app with terraform(ctx)", () => {
  const app = (terraform: (stage: string) => TerraformStage, more = {}) =>
    orchestrator.app({
      name: "acme",
      stages: { staging: {}, production: {} },
      terraform: (ctx) => terraform(ctx.stage),
      ...more,
    });

  it("takes a folder each, a backend each or a workspace each, and refuses one state for two", () => {
    app((s) => ({ dir: `infra/${s}` }));
    app((s) => ({ dir: "infra", backendConfig: [`${s}.hcl`] }));
    app((s) => ({ dir: "infra", workspace: s }));
    app((s) => ({ dir: "infra", env: { TF_CLOUD_PROJECT: s } }));
    assert.throws(
      () => app((s) => ({ dir: "infra", varFiles: [`${s}.tfvars`] })),
      {
        message:
          /`staging` and `production` would open the same Terraform state \(infra\)/,
      },
    );
    assert.throws(
      () => app((s) => ({ dir: s === "staging" ? "infra" : "./infra/" })),
      { message: /same Terraform state/ },
    );
    assert.throws(
      () =>
        app(
          (s) => ({ dir: "infra", workspace: s.startsWith("pr-") ? "pr" : s }),
          {
            preview: { pattern: "pr-{number}" },
          },
        ),
      { message: /`pr-1` and `pr-2` would open the same/ },
    );
  });

  it("is built by run or by terraform, never both and never neither", () => {
    assert.throws(() => app((s) => ({ dir: s }), { run: () => ({}) }), {
      message: /declare one of them/,
    });
    assert.throws(
      () => orchestrator.app({ name: "acme", stages: { staging: {} } }),
      { message: /declare one of them/ },
    );
  });
});

describe("the policy over a Terraform plan", () => {
  const steps = (actions: string[], ...types: string[]) =>
    types.map(
      (type) =>
        stepOf({
          address: `${type}.x`,
          type,
          change: { actions, replace_paths: [] },
        })!,
    );
  const rules = (
    events: ReturnType<typeof steps>,
    o: Parameters<typeof checkPolicy>[1] = {},
  ) =>
    checkPolicy(events, o, { protect: false }).map(
      (v) => `${v.rule} ${v.type}`,
    );

  it("knows data and DNS by the providers' own type names, on a stage that is not protected too", () => {
    const data = [
      "aws_s3_bucket",
      "google_storage_bucket",
      "azurerm_storage_account",
      "aws_db_instance",
      "aws_rds_cluster",
      "aws_dynamodb_table",
      "google_sql_database_instance",
      "azurerm_mssql_server",
      "cloudflare_r2_bucket",
      "digitalocean_database_cluster",
      "neon_project",
      "aws_ebs_volume",
      "aws_efs_file_system",
      "google_compute_disk",
      "aws_secretsmanager_secret",
      "aws_kms_key",
    ];
    assert.deepEqual(
      rules(steps(["delete", "create"], ...data)),
      data.map((t) => `data-loss ${t}`),
    );
    const dns = [
      "aws_route53_record",
      "cloudflare_dns_record",
      "google_dns_record_set",
    ];
    assert.deepEqual(
      rules(steps(["delete"], ...dns)),
      dns.map((t) => `dns ${t}`),
    );
    assert.deepEqual(
      rules(
        steps(
          ["create", "delete"],
          "aws_instance",
          "aws_ecs_task_definition",
          "aws_lambda_function",
          "aws_security_group_rule",
          "null_resource",
          "cloudflare_workers_script",
        ),
      ),
      [],
    );
  });

  it("holds the organisation's protected kinds, a database being no server", () => {
    const data = { protectedKinds: ["server"] } as const;
    const o = { data: { protectedKinds: [...data.protectedKinds] } } as never;
    assert.deepEqual(
      rules(
        steps(
          ["delete"],
          "aws_instance",
          "hcloud_server",
          "aws_lambda_function",
        ),
        o,
      ),
      ["protected-kind aws_instance", "protected-kind hcloud_server"],
    );
    assert.deepEqual(rules(steps(["delete"], "aws_db_instance"), o), [
      "data-loss aws_db_instance",
    ]);
  });

  it("`replaceable` covers a replacement and never a delete", () => {
    const at = (actions: string[]) =>
      stepOf(
        {
          address: "aws_db_instance.a",
          type: "aws_db_instance",
          change: { actions, replace_paths: [] },
        },
        ["aws_db_instance"],
      )!;
    assert.deepEqual(rules([at(["create", "delete"])]), []);
    assert.deepEqual(rules([at(["delete"])]), ["data-loss aws_db_instance"]);
  });
});
