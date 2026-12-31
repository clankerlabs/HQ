import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { describeTerraform, makeContext, REPO_ROOT_ENV } from "../src/index.ts";
import { readTerraformFolder } from "../src/providers/terraform-folder.ts";
import { run, type Io } from "../src/cli.ts";
import {
  defaultEngineRange,
  initRepo,
  type InitProfile,
} from "../src/init/init.ts";
import {
  diffWithPolicy,
  loadDefinition,
  openRepoInfra,
} from "../src/infra/repo.ts";
import type { InfraIo } from "../src/infra/driver.ts";
import { fakeSecretStore } from "./helpers/fake-infra.ts";
import { assertNoSecretOutputs } from "../src/infra/policy.ts";
import { declaredSecrets } from "../src/infra/secrets-schema.ts";
import { repoDoctor } from "../src/doctor/repo-doctor.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * `examples/infra/<profile>/` are complete mini-repositories, and they must not
 * rot: each is (1) exactly what `orchestrator init --profile <profile>` writes,
 * (2) read by the same offline path init's acceptance uses (`infra diff` over
 * the fake runner, policy included), (3) built under Pulumi's mocks with the
 * stage's secrets, (4) at peace with `orchestrator doctor`, and (5) refused by the
 * preflight when its declared secrets are missing.
 */
const EXAMPLES = path.join(REPO_ROOT, "examples", "infra");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const PROFILES: [InitProfile, string][] = [
  ["static-site", "acme-site"],
  ["worker", "acme-api"],
  ["site-and-worker", "acme-app"],
];

before(async () => {
  await installMocks();
});

const RANGE = /engine: "[^"]*"|"engine": "[^"]*"/g;
const normal = (t: string) => t.replace(RANGE, "engine: RANGE");

async function declared(dir: string) {
  const config = path.join(dir, "orchestrator.config.ts");
  const l = declaredSecrets(await loadDefinition(config), config);
  if (l.kind !== "ok") throw new Error(`${dir}: secrets are ${l.kind}`);
  return l.schema.secrets;
}

/** The infrastructure's seams, with a value stored for each of these names. */
const holding = (held: readonly string[]): InfraIo =>
  fakeSecretStore(Object.fromEntries(held.map((n) => [n, `value-of-${n}`]))).io;

const env = () => ({
  REPLICATOR_STATE_TOKEN: "token-value",
  ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
  ORCHESTRATOR_WORKDIR: tempDir("wd-"),
});

describe("examples/infra", () => {
  it("terraform/ is read, keeps its stages apart and says which program it needs", async () => {
    const dir = path.join(EXAMPLES, "terraform");
    const def = await loadDefinition(path.join(dir, "orchestrator.config.ts"));
    for (const stage of ["staging", "production", "pr-1"]) {
      const t = describeTerraform(def, stage)!;
      assert.equal(t.workspace, stage);
      const got = readTerraformFolder(path.join(dir, t.dir));
      assertParts(got, {
        command: "terraform",
        outputs: ["uploads", ...Object.values(t.appEnv!)],
      });
      assert.match(got!.version!, /^\d+\.\d+\.\d+$/);
      for (const f of t.varFiles!)
        assert.equal(fs.existsSync(path.join(dir, t.dir, f)), true);
    }
  });

  it("has one directory per profile and one for Terraform, each with a README", () => {
    assert.deepEqual(
      fs
        .readdirSync(EXAMPLES)
        .filter(
          (f) =>
            !f.startsWith(".") &&
            fs.statSync(path.join(EXAMPLES, f)).isDirectory(),
        )
        .sort(),
      [...PROFILES.map(([p]) => p), "terraform"].sort(),
    );
    for (const p of [...PROFILES.map(([p]) => p), "terraform"])
      assert.equal(fs.existsSync(path.join(EXAMPLES, p, "README.md")), true);
  });

  for (const [profile, name] of PROFILES)
    describe(`${profile}`, () => {
      const dir = path.join(EXAMPLES, profile);
      const config = path.join(dir, "orchestrator.config.ts");

      it("is what `orchestrator init --profile` writes (the engine range aside)", () => {
        const fresh = tempDir("ex-");
        const r = initRepo({
          dir: fresh,
          name,
          zone: "acme.example",
          account: ACCOUNT,
          ref: "a".repeat(40),
          release: "v1",
          profile,
        });
        assert.equal(r.ok, true);
        const files = r.written.filter((f) => !f.startsWith(".github/"));
        assert.ok(files.length >= 2);
        for (const f of files)
          assert.equal(
            normal(fs.readFileSync(path.join(dir, f), "utf8")),
            normal(fs.readFileSync(path.join(fresh, f), "utf8")),
          );
        // and nothing else is in the example but its README (no workflow: its pins are the adopter's)
        const present = (d: string): string[] =>
          fs
            .readdirSync(d, { withFileTypes: true })
            .flatMap((e) =>
              e.isDirectory()
                ? present(path.join(d, e.name)).map((x) => `${e.name}/${x}`)
                : [e.name],
            );
        assert.deepEqual(
          present(dir)
            .filter((f) => f !== "README.md")
            .sort(),
          [...files].sort(),
        );
        // the range is one the running engine is inside
        assert.ok(
          fs
            .readFileSync(config, "utf8")
            .includes(`engine: "${defaultEngineRange()}"`),
        );
      });

      for (const stage of ["staging", "production"])
        it(`diffs offline at ${stage} with its declared secrets held, policy clean`, async () => {
          const infra = await openRepoInfra({
            config,
            stage,
            env: env(),
            io: holding((await declared(dir)).map((s) => s.name)),
          });
          assert.equal(infra.definition.name, name);
          assert.equal(infra.protect, stage === "production");
          assert.equal(infra.repoRoot, dir);
          const { events, violations } = await diffWithPolicy(infra, {});
          assert.deepEqual([events, violations], [[], []]);
        });

      it("builds its resources under Pulumi's mocks, with no secret in an output", async () => {
        const secrets = Object.fromEntries(
          (await declared(dir)).map((s) => [s.name, `value-of-${s.name}`]),
        );
        const def = await loadDefinition(config);
        process.env[REPO_ROOT_ENV] = dir;
        try {
          for (const stage of ["staging", "production"]) {
            const { outputs, run: r } = await runProgram(
              async () =>
                ((await def.run!(makeContext(def, stage, secrets))) ??
                  {}) as Record<string, unknown>,
            );
            const types = r.resources.map((x) => x.type);
            const wantsSite = profile !== "worker";
            const wantsWorker = profile !== "static-site";
            assert.equal(
              types.some((t) => t.includes("PagesProject")),
              wantsSite,
            );
            assert.equal(
              types.some((t) => t.includes("WorkersScript")),
              wantsWorker,
            );
            assertNoSecretOutputs(
              outputs,
              Object.entries(secrets)
                .filter(([n]) => !(def.plain ?? []).includes(n))
                .map(([, v]) => v),
            );
          }
        } finally {
          delete process.env[REPO_ROOT_ENV];
        }
      });

      it("`orchestrator doctor` finds its files in agreement", async () => {
        const report = await repoDoctor({ dir, env: {} });
        assert.deepEqual(
          report.findings.filter((f) => f.level !== "ok"),
          [],
        );
      });

      it("is refused by the preflight when a required secret is missing, and passes when held", async () => {
        const required = (await declared(dir))
          .filter((s) => s.required)
          .map((s) => s.name);
        const go = async (held: string[]) => {
          const err: string[] = [];
          const io: Io = {
            out: () => undefined,
            err: (s) => err.push(s),
            env: env(),
            infra: holding(held),
          };
          const code = await run(
            ["infra", "diff", "--config", config, "--stage", "staging"],
            io,
          );
          return { code, err: err.join("\n") };
        };
        const none = await go([]);
        assert.equal(none.code, required.length ? 1 : 0);
        for (const n of required) assert.ok(none.err.includes(n), none.err);
        assert.equal(
          (await go((await declared(dir)).map((s) => s.name))).code,
          0,
        );
      });
    });
});
