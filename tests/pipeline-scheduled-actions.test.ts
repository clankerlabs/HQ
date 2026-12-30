import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadAction } from "./helpers/run-workflow-step";

/**
 * The two scheduled checks a repository's rendered pipelines call: the `previews` action (preview
 * expiry) and the `drift` action (the drift check). Both run on an adopter's runner with the
 * adopter's credential, from the engine checkout the rendered workflow makes at `.factory/`, so their
 * shape is pinned against the YAML: a composite action, no `secrets` context and no permission of its
 * own, the state token an INPUT that reaches exactly one step's environment, every run body free of
 * expressions, no tool installed -- and the steps that decide something (the input checks, the drift
 * loop, the failure step) are EXECUTED. The workflows that call them are rendered from the set's
 * templates (`packages/orchestrator/test/standard-rendered.test.ts`) and this repository's own copies are
 * held by the dogfood test of the scheduled callers. SHA pins and the no-Pulumi rule live in
 * sha-pinned-uses and workflow-tool-pinning.
 */
const ACTIONS = ["previews", "drift"] as const;

describe.each(ACTIONS)(
  "the %s action is a composite with one credential",
  (name) => {
    const { raw, doc, steps } = loadAction(name);
    const code = raw
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");

    it("is composite, takes the state token as a required input and reads no secrets context", () => {
      expect(doc.runs.using).toBe("composite");
      expect(doc.inputs["state-token"]).toMatchObject({ required: true });
      expect(doc.inputs["state-token"]).not.toHaveProperty("default");
      expect(code).not.toMatch(/\bsecrets\./);
      expect(code).not.toMatch(/id-token|permissions:/);
    });

    it("declares the standard defaults, and an account is an identifier with no default", () => {
      expect(doc.inputs.config!.default).toBe("orchestrator.config.ts");
      expect(doc.inputs["state-account"]!.default).toBe("");
    });

    it("every run step names its shell and runs under bash", () => {
      for (const s of steps.filter((x) => x.run !== undefined))
        expect({ step: s.name, shell: s.shell }).toEqual({
          step: s.name,
          shell: "bash",
        });
    });

    it("uses nothing but a SHA-pinned upload step, and installs nothing", () => {
      const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
      expect(uses.map((u) => u.split("@")[0])).toEqual(
        name === "drift" ? ["actions/upload-artifact"] : [],
      );
      for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
      expect(raw).not.toMatch(
        /pulumi|get\.[a-z]+\.com|curl[^\n]*\|\s*(sudo\s+)?(ba)?sh/i,
      );
    });

    it("the state credential is in the environment of exactly one step, never in a run body", () => {
      const holders = steps.filter((s) =>
        JSON.stringify(s.env ?? {}).includes("inputs.state-token"),
      );
      expect(holders).toHaveLength(1);
      expect(holders[0]!.name).toMatch(/^orchestrator infra (previews|drift)/);
      for (const s of steps) expect(s.run ?? "").not.toContain("state-token");
      expect(code.match(/inputs\.state-token/g)).toHaveLength(1);
    });

    it("no run body interpolates an expression: inputs reach a script as env data", () => {
      for (const s of steps) {
        const body = (s.run ?? "")
          .split("\n")
          .filter((l) => !/^\s*#/.test(l))
          .join("\n");
        expect({ step: s.name, expr: /\$\{\{/.test(body) }).toEqual({
          step: s.name,
          expr: false,
        });
      }
    });
  },
);

type Step = { run?: string };

/** Run a step's body with exactly this environment, in a scratch directory. */
function exec(step: Step, env: Record<string, string>, cwd?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-wf-"));
  const files = {
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
    RUNNER_TEMP: dir,
  };
  for (const f of [files.GITHUB_OUTPUT, files.GITHUB_STEP_SUMMARY])
    fs.writeFileSync(f, "");
  // GitHub runs a `run:` step as `bash -e {0}`: a bare failing command ends the step.
  const r = spawnSync("bash", ["-e", "-c", step.run!], {
    cwd: cwd ?? dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      FACTORY_ROOT: path.resolve(__dirname, ".."),
      ...files,
      ...env,
    },
  });
  return {
    status: r.status,
    out: r.stdout + r.stderr,
    output: fs.readFileSync(files.GITHUB_OUTPUT, "utf8"),
    summary: fs.readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
    dir,
  };
}

/** What GitHub supplies to the first step of a scheduled workflow. */
const SAFE = { GITHUB_EVENT_NAME: "schedule" };

/** A checkout holding the config file, and a fake engine that records its argv and exits as its stage says. */
function sandbox(
  exitByStage: Record<string, number> = {},
  /** What `infra stage` says of every stage. */
  stage: Record<string, unknown> = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-co-"));
  fs.mkdirSync(path.join(dir, ".orchestrator"));
  fs.writeFileSync(path.join(dir, "orchestrator.config.ts"), "");
  fs.writeFileSync(path.join(dir, "factory.yml"), "");
  const bin = path.join(dir, "fake-engine.js");
  fs.writeFileSync(
    bin,
    `const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, "argv.log"))}, a.join(" ") + "\\n");
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : undefined);
if (a[1] === "stage") { console.log(JSON.stringify(${JSON.stringify(stage)})); process.exit(0); }
const out = at("--summary-out");
const stage = at("--stage");
const codes = ${JSON.stringify(exitByStage)};
const code = codes[stage] ?? 0;
if (out) fs.writeFileSync(out, "### app / " + stage + ": " + (code === 2 ? "drift" : "no drift") + "\\n");
console.log("fake engine: " + a.join(" "));
process.exit(code);
`,
  );
  return {
    dir,
    bin,
    argv: () =>
      fs
        .readFileSync(path.join(dir, "argv.log"), "utf8")
        .replace(/^infra stage .*\n/gm, ""),
  };
}

describe("the previews action, executed", () => {
  const loaded = loadAction("previews");
  const { doc } = loaded;
  const named = (prefix: string) => loaded.named(prefix).step;

  it("lists by default and removes only when asked", () => {
    const s = sandbox();
    const step = named("orchestrator infra previews");
    const env = {
      FACTORY_BIN: s.bin,
      CONFIG: "orchestrator.config.ts",
      REPLICATOR_STATE_TOKEN: "token-value",
    };
    const list = exec(step, { ...env, REMOVE: "false" }, s.dir);
    expect(list.status).toBe(0);
    expect(s.argv()).toBe("infra previews --config orchestrator.config.ts\n");
    fs.rmSync(path.join(s.dir, "argv.log"));
    const remove = exec(step, { ...env, REMOVE: "true" }, s.dir);
    expect(remove.status).toBe(0);
    expect(s.argv()).toBe(
      "infra previews --config orchestrator.config.ts --remove --yes\n",
    );
    // the token is never on the command line the step prints
    expect(list.out + remove.out).not.toContain("token-value");
  });

  it("a verb that fails fails the step (the pipe through tee does not hide it), and a missing token is refused", () => {
    const s = sandbox({});
    fs.writeFileSync(s.bin, "process.exit(1);\n");
    const step = named("orchestrator infra previews");
    const r = exec(
      step,
      {
        FACTORY_BIN: s.bin,
        CONFIG: "orchestrator.config.ts",
        REMOVE: "true",
        REPLICATOR_STATE_TOKEN: "t",
      },
      s.dir,
    );
    expect(r.status).not.toBe(0);
    const none = exec(
      step,
      {
        FACTORY_BIN: s.bin,
        CONFIG: "orchestrator.config.ts",
        REMOVE: "false",
      },
      s.dir,
    );
    expect(none.status).toBe(1);
    expect(none.out).toContain("REPLICATOR_STATE_TOKEN");
  });

  it("the input checks refuse a path outside the checkout, a remove that is not true or false and a short account", () => {
    const step = named("Check the inputs");
    const base = {
      ...SAFE,
      CONFIG: "orchestrator.config.ts",
      REMOVE: "false",
      STATE_ACCOUNT: "",
    };
    expect(exec(step, base).status).toBe(0);
    expect(
      exec(step, { ...base, REMOVE: "true", STATE_ACCOUNT: "a".repeat(32) })
        .status,
    ).toBe(0);
    for (const [over, message] of [
      [{ CONFIG: "../x.ts" }, /inside the caller/],
      [{ CONFIG: "/etc/x" }, /inside the caller/],
      [{ REMOVE: "yes" }, /true or false/],
      [{ STATE_ACCOUNT: "abc" }, /32-character/],
    ] as const) {
      const r = exec(step, { ...base, ...over });
      expect(r.status).toBe(1);
      expect(r.out).toMatch(message);
    }
  });

  it("removal is off unless the caller turns it on", () => {
    expect(doc.inputs.remove!.default).toBe("false");
  });
});

describe("the drift action, executed", () => {
  const loaded = loadAction("drift");
  const { doc } = loaded;
  const named = (prefix: string) => loaded.named(prefix).step;
  const base = (s: ReturnType<typeof sandbox>) => ({
    FACTORY_BIN: s.bin,
    CONFIG: "orchestrator.config.ts",
    POLICY: "",
    GITHUB_REPOSITORY: "acme/web",
    STAGES: "staging,production",
    REPLICATOR_STATE_TOKEN: "token-value",
  });

  it("checks every stage even after one drifted, names each summary <owner>__<repo>__<stage>.md with the time, and reports who drifted", () => {
    const s = sandbox({ production: 2 });
    const r = exec(named("orchestrator infra drift"), base(s), s.dir);
    expect(r.status).toBe(0);
    expect(r.output).toContain("drifted=production");
    expect(r.output).toContain("failed=\n");
    expect(s.argv().split("\n").filter(Boolean)).toEqual([
      `infra drift --config orchestrator.config.ts --stage staging --summary-out ${r.dir}/drift/acme__web__staging.md`,
      `infra drift --config orchestrator.config.ts --stage production --summary-out ${r.dir}/drift/acme__web__production.md`,
    ]);
    const md = fs.readFileSync(
      path.join(r.dir, "drift", "acme__web__production.md"),
      "utf8",
    );
    expect(md).toContain("### app / production: drift");
    expect(md).toMatch(/<!-- checked: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ -->/);
    expect(r.out).not.toContain("token-value");
  });

  it("a stage whose Terraform folder pins no version is a check that could not run, and the others are checked", () => {
    const s = sandbox(
      {},
      { terraform: { dir: "infra", command: "tofu", version: null } },
    );
    const r = exec(named("orchestrator infra drift"), base(s), s.dir);
    expect(r.output).toContain("failed=staging production");
    expect(r.out).toContain(
      "::error::the Terraform folder infra pins no exact version of tofu",
    );
  });

  it("a stage that is a Terraform folder is checked with the version it pins, first on PATH", () => {
    const s = sandbox(
      {},
      { terraform: { dir: "infra", command: "terraform", version: "1.17.3" } },
    );
    // Installed by an earlier stage of this run: nothing is downloaded again.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "runner-"));
    const bin = path.join(temp, "terraform", "terraform-1.17.3");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "terraform"), "", { mode: 0o755 });
    fs.writeFileSync(
      s.bin,
      fs
        .readFileSync(s.bin, "utf8")
        .replace(
          "process.exit(code)",
          "console.log(process.env.PATH.split(':')[0]); process.exit(code)",
        ),
    );
    const r = exec(
      named("orchestrator infra drift"),
      { ...base(s), RUNNER_TEMP: temp },
      s.dir,
    );
    expect(r.output).toContain("failed=\n");
    expect(r.out).toContain(`\n${bin}\n`);
  });

  it("a run that fails (exit 1) is a failure of its own, never mistaken for drift, and passes --policy only when given", () => {
    const s = sandbox({ staging: 1 });
    const r = exec(
      named("orchestrator infra drift"),
      { ...base(s), POLICY: "factory.yml" },
      s.dir,
    );
    expect(r.output).toContain("failed=staging");
    expect(r.output).toContain("drifted=\n");
    expect(s.argv()).toContain("--policy factory.yml");
  });

  it("the final step fails the job on drift or on a check that could not run, and passes when clean", () => {
    const step = named("Fail the job when");
    const run = (env: Record<string, string>) => exec(step, env);
    expect(run({ DRIFTED: "", FAILED: "" }).status).toBe(0);
    const drift = run({ DRIFTED: "production", FAILED: "" });
    expect(drift.status).not.toBe(0);
    expect(drift.out).toContain("::error::drift in: production");
    const failed = run({ DRIFTED: "", FAILED: "staging" });
    expect(failed.status).not.toBe(0);
    expect(failed.out).toContain("could not run for: staging");
  });

  it("writes the markdown to the job summary, keeps the summaries as an artifact, and opens no issue", () => {
    const step = named("Job summary");
    const s = sandbox({ production: 2 });
    const ran = exec(named("orchestrator infra drift"), base(s), s.dir);
    const r = exec(
      step,
      {
        DRIFTED: "production",
        FAILED: "",
        ORCHESTRATOR_REF: "v1",
        CONFIG: "orchestrator.config.ts",
        STAGES: "staging,production",
        GITHUB_REPOSITORY: "acme/web",
        RUNNER_TEMP: ran.dir,
      },
      ran.dir,
    );
    expect(r.summary).toContain("### app / production: drift");
    const up = named("Keep the summaries");
    expect(up.if).toBe("always()");
    expect(up.with?.name).toBe("orchestrator-drift");
    const code = loaded.raw
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    expect(code).not.toMatch(/gh issue|issues:\s*write|gh api/);
  });

  it("takes the stages as a required input and checks each one is an identifier", () => {
    expect(doc.inputs.stages!.required).toBe(true);
    const step = named("Check the inputs");
    const ok = {
      ...SAFE,
      STAGES: "staging,production",
      CONFIG: "orchestrator.config.ts",
      POLICY: "",
      STATE_ACCOUNT: "",
    };
    expect(exec(step, ok).status).toBe(0);
    for (const [over, message] of [
      [{ STAGES: "" }, /stages is required/],
      [{ STAGES: "staging,,x" }, /identifier/],
      [{ STAGES: "staging;rm" }, /identifier/],
      [{ CONFIG: "../x" }, /inside the caller/],
      [{ POLICY: "/etc/x" }, /policy must be/],
      [{ STATE_ACCOUNT: "zz" }, /32-character/],
    ] as const) {
      const r = exec(step, { ...ok, ...over });
      expect(r.status).toBe(1);
      expect(r.out).toMatch(message);
    }
  });
});

describe.each(ACTIONS)(
  "the %s action holds no secret for a pull request",
  (name) => {
    const step = loadAction(name).named("Check the inputs").step;
    const base = {
      ...SAFE,
      CONFIG: "orchestrator.config.ts",
      REMOVE: "false",
      STATE_ACCOUNT: "",
      STAGES: "staging",
      POLICY: "",
    };

    it.each(["pull_request", "pull_request_target"])(
      "refuses the %s event before anything else runs",
      (event) => {
        const r = exec(step, { ...base, GITHUB_EVENT_NAME: event });
        expect(r.status).toBe(1);
        expect(r.out).toMatch(/not run for a pull request/);
      },
    );

    it.each(["schedule", "workflow_dispatch", "push"])(
      "accepts the %s event",
      (event) => {
        expect(exec(step, { ...base, GITHUB_EVENT_NAME: event }).status).toBe(
          0,
        );
      },
    );
  },
);
