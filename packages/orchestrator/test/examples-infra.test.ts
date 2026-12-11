import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeContext, REPO_ROOT_ENV } from "../src/index.js";
import { run, type Io } from "../src/cli.js";
import { defaultEngineRange, initRepo, type InitProfile } from "../src/init.js";
import {
  diffWithPolicy,
  loadDefinition,
  openRepoInfra,
} from "../src/infra/repo.js";
import type { SstRunner } from "../src/infra/driver.js";
import { encodeSecretName } from "../src/infra/names.js";
import { assertNoSecretOutputs } from "../src/infra/policy.js";
import { declaredSecrets } from "../src/infra/secrets-schema.js";
import { repoDoctor } from "../src/repo-doctor.js";
import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";
import { REPO_ROOT } from "./helpers/specs.js";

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

beforeAll(async () => {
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

function runner(held: readonly string[]): SstRunner {
  return async (args) => ({
    code: 0,
    stderr: "",
    stdout:
      args[0] === "secret" && args[1] === "list"
        ? `# app/stage\n${held.map((n) => `${encodeSecretName(n)}=value-of-${n}`).join("\n")}\n`
        : args[0] === "diff"
          ? "[]"
          : "",
  });
}

const env = () => ({
  REPLICATOR_STATE_TOKEN: "token-value",
  ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
  ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
});

describe("examples/infra", () => {
  it("has one directory per profile, each with a README", () => {
    expect(
      fs
        .readdirSync(EXAMPLES)
        .filter(
          (f) =>
            !f.startsWith(".") &&
            fs.statSync(path.join(EXAMPLES, f)).isDirectory(),
        )
        .sort(),
    ).toEqual(PROFILES.map(([p]) => p).sort());
    for (const [p] of PROFILES)
      expect(fs.existsSync(path.join(EXAMPLES, p, "README.md"))).toBe(true);
  });

  describe.each(PROFILES)("%s", (profile, name) => {
    const dir = path.join(EXAMPLES, profile);
    const config = path.join(dir, "orchestrator.config.ts");

    it("is what `orchestrator init --profile` writes (the engine range aside)", () => {
      const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "ex-"));
      const r = initRepo({
        dir: fresh,
        name,
        zone: "acme.example",
        account: ACCOUNT,
        ref: "a".repeat(40),
        release: "v1",
        profile,
      });
      expect(r.ok).toBe(true);
      const files = r.written.filter((f) => !f.startsWith(".github/"));
      expect(files.length).toBeGreaterThanOrEqual(2);
      for (const f of files)
        expect(normal(fs.readFileSync(path.join(dir, f), "utf8"))).toBe(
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
      expect(
        present(dir)
          .filter((f) => f !== "README.md")
          .sort(),
      ).toEqual([...files].sort());
      // the range is one the running engine is inside
      expect(fs.readFileSync(config, "utf8")).toContain(
        `engine: "${defaultEngineRange()}"`,
      );
    });

    it.each(["staging", "production"])(
      "diffs offline at %s with its declared secrets held, policy clean",
      async (stage) => {
        const infra = await openRepoInfra({
          config,
          stage,
          env: env(),
          run: runner((await declared(dir)).map((s) => s.name)),
        });
        expect(infra.definition.name).toBe(name);
        expect(infra.protect).toBe(stage === "production");
        expect(infra.repoRoot).toBe(dir);
        const { events, violations } = await diffWithPolicy(infra, {});
        expect([events, violations]).toEqual([[], []]);
      },
    );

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
              ((await def.run(makeContext(def, stage, secrets))) ??
                {}) as Record<string, unknown>,
          );
          const types = r.resources.map((x) => x.type);
          const wantsSite = profile !== "worker";
          const wantsWorker = profile !== "static-site";
          expect(types.some((t) => t.includes("PagesProject"))).toBe(wantsSite);
          expect(types.some((t) => t.includes("WorkersScript"))).toBe(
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
      expect(report.findings.filter((f) => f.level !== "ok")).toEqual([]);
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
          infraRun: runner(held),
        };
        const code = await run(
          ["infra", "diff", "--config", config, "--stage", "staging"],
          io,
        );
        return { code, err: err.join("\n") };
      };
      const none = await go([]);
      expect(none.code).toBe(required.length ? 1 : 0);
      for (const n of required) expect(none.err).toContain(n);
      expect((await go((await declared(dir)).map((s) => s.name))).code).toBe(0);
    });
  });
});
