import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import * as yaml from "yaml";
import { ROOT } from "./helpers/repository.ts";
import { renderTemplate } from "../packages/orchestrator/src/init/init.ts";
import { loadAction, runWorkflowStep } from "./helpers/run-workflow-step.ts";

/**
 * The standard CI of a repository (docs/standard.md): the composite action
 * `.github/actions/ci` (the standard check, the install, the scripts) and the
 * `ci.yml` the standard renders, which runs that action from its own checkout of
 * the engine at ONE pinned commit. No workflow of another repository is called.
 *
 * The action holds no secret and sets no permission; its steps that decide
 * something are EXECUTED through `loadAction`. What an action cannot hold (the
 * job, the permissions, the engine checkout, the secrets) is asserted on the
 * rendered file.
 */
const ci = loadAction("ci");

describe("the `ci` action", () => {
  it("holds no secret and widens nothing, and declares a shell on every run", () => {
    const text = ci.raw
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(text, /\$\{\{[^}]*\bsecrets\b/);
    assert.doesNotMatch(text, /permissions:|id-token/);
    assert.equal(ci.doc.runs.using, "composite");
    for (const s of ci.steps) if (s.run) assert.equal(s.shell, "bash");
  });

  it("checks the standard before it installs, then runs the scripts as data", () => {
    const order = ci.steps.map((s) => s.name);
    assert.ok(
      order.indexOf("Check the tree against the repository standard") <
        order.indexOf("Install the workspace"),
    );
    assert.ok(
      ci
        .named("Check the tree")
        .step.run?.includes("standard check --dir . --strict"),
    );
    assert.equal(
      ci.named("Check the tree").step.if,
      "inputs.standard == 'true'",
    );
    // One package manager, from the lockfile and nothing else.
    assert.equal(
      ci.named("Install the workspace").step.run,
      "pnpm install --frozen-lockfile",
    );
    assert.ok(
      ci
        .named("Run the workspace's scripts")
        .step.run?.includes('pnpm run --if-present "$c"'),
    );
    assert.doesNotMatch(ci.raw, /\bnpm (ci|install|run)\b/);
    // The script names are env data, never spliced into the script text.
    assert.ok(
      !ci.named("Run the workspace's scripts").step.run?.includes("${{"),
    );
    assert.ok(!ci.named("Check the commands").step.run?.includes("${{"));
  });

  it("restores the caller's pnpm store, keyed on its own lockfile, before it installs", () => {
    const names = ci.steps.map((s) => s.name);
    const restore = ci.steps.find(
      (s) => s.name === "Restore the workspace's package store",
    )!;
    assert.match(restore.uses!, /^actions\/setup-node@[0-9a-f]{40}$/);
    assertParts(restore.with, {
      cache: "pnpm",
      "cache-dependency-path": "pnpm-lock.yaml",
    });
    assert.ok(
      names.indexOf(restore.name!) < names.indexOf("Install the workspace"),
    );
    // after the engine's own store: the action runs after `setup-orchestrator`
  });

  it("hands the install the engine's read token as a git rewrite, and only when there is one", () => {
    const env = ci.named("Install the workspace").step.env!;
    assert.equal(env.GIT_CONFIG_COUNT, "${{ inputs.git-token && '2' || '0' }}");
  });

  it("refuses a script name that is not a plain package script (executed)", () => {
    const run = (commands: string) =>
      runWorkflowStep(ci.named("Check the commands").step, {
        COMMANDS: commands,
      });
    assert.equal(run("lint,check:types,test").status, 0);
    for (const bad of ["lint;rm -rf /", "$(id)", "a b", ",", "-x"])
      assert.equal(run(bad).status, 1);
  });
});

describe("the pipeline the standard renders", () => {
  const tpl = fs.readFileSync(
    path.join(
      ROOT,
      "packages/orchestrator/standards/repo/pipelines/ci.yml.tpl",
    ),
    "utf8",
  );
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const values = {
    engineRepo: "owner/engine",
    engineRef: sha,
    engineCheckoutRef: sha,
    engineCheckoutRepo: "owner/engine",
    ciEngineTokenExpr: "secrets.FACTORY_GITHUB_TOKEN || github.token",
    ciGitTokenExpr: "secrets.FACTORY_GITHUB_TOKEN",
    productionBranch: "main",
    ciCommands: "lint,test",
    stateSecret: "REPLICATOR_STATE_TOKEN",
  };
  type Step = {
    name: string;
    uses?: string;
    run?: string;
    with?: Record<string, string>;
  };
  const text = renderTemplate(tpl, values);
  const rendered = yaml.parse(text);
  const steps = rendered.jobs.ci.steps as Step[];

  it("checks the engine out at one commit and runs the action from that checkout", () => {
    const engine = steps.find((x) => x.with?.path === ".factory")!;
    assertParts(engine.with, {
      repository: "owner/engine",
      ref: sha,
    });
    assert.ok(
      steps.map((x) => x.uses).includes("./.factory/.github/actions/ci"),
    );
  });

  it("reaches the engine only through that checkout and the setup action, and runs the `ci` action last", () => {
    assert.deepEqual(
      steps.map((x) => x.name),
      [
        "Check out the caller",
        "Check out the engine at the pinned commit",
        "Set up orchestrator (node, the engine)",
        "CI (the standard check, the install and the scripts)",
      ],
    );
    assert.equal(
      steps[2]!.uses,
      "./.factory/.github/actions/setup-orchestrator",
    );
    assert.equal(steps[3]!.uses, "./.factory/.github/actions/ci");
    // The file runs no script of its own: every step is an action.
    for (const s of steps) assert.equal(s.run, undefined);
    assert.doesNotMatch(text, /\bnpm (ci|install|run)\b/);
  });

  it("passes only inputs the action declares, holds no write permission and names the one job `CI passed`", () => {
    const call = steps.find((x) => x.uses === "./.factory/.github/actions/ci")!;
    for (const k of Object.keys(call.with!))
      assert.ok(Object.keys(ci.doc.inputs).includes(k));
    // No host app, so no step mints a token: the repository's own secret is all that is passed on.
    assert.deepEqual(call.with, {
      commands: "lint,test",
      "git-token": "${{ secrets.FACTORY_GITHUB_TOKEN }}",
    });
    assert.deepEqual(Object.keys(rendered.jobs), ["ci"]);
    assert.deepEqual(rendered.permissions, { contents: "read" });
    assert.equal(rendered.jobs.ci.permissions, undefined);
    assert.equal(rendered.jobs.ci.name, "CI passed");
  });

  it("takes two optional secrets, both only to read a private engine, and uses no other", () => {
    const withApp = renderTemplate(tpl, {
      ...values,
      hostApp: "hq",
      hostStage: "dev",
      hostAccount: "a".repeat(32),
      ciHostApp: "hq",
      ciEngineTokenExpr:
        "secrets.FACTORY_GITHUB_TOKEN || steps.engine_app.outputs.token || github.token",
      ciGitTokenExpr:
        "steps.engine_app.outputs.token || secrets.FACTORY_GITHUB_TOKEN",
    });
    const doc = yaml.parse(withApp);
    const secrets = doc.on.workflow_call.secrets;
    assert.deepEqual(Object.keys(secrets).sort(), [
      "FACTORY_GITHUB_TOKEN",
      "REPLICATOR_STATE_TOKEN",
    ]);
    for (const s of Object.values<{ required: boolean }>(secrets))
      assert.equal(s.required, false);
    for (const t of [text, withApp]) {
      const used = new Set(
        [...t.matchAll(/\$\{\{[^}]*secrets\.([A-Z_]+)/g)].map((m) => m[1]),
      );
      for (const name of used)
        assert.ok(
          ["FACTORY_GITHUB_TOKEN", "REPLICATOR_STATE_TOKEN"].includes(name!),
        );
    }
    // Without a host store the state token is named by no step at all.
    assert.deepEqual(
      steps.filter((s) =>
        JSON.stringify(s).includes("secrets.REPLICATOR_STATE_TOKEN"),
      ),
      [],
    );
    // With one, it reaches the one step that mints the engine's read token, before the
    // engine is checked out, and no other.
    const appSteps = doc.jobs.ci.steps as Step[];
    const holders = appSteps
      .filter((s) =>
        JSON.stringify(s).includes("secrets.REPLICATOR_STATE_TOKEN"),
      )
      .map((s) => s.name);
    assert.deepEqual(holders, ["Mint the engine's read token (token only)"]);
    const names = appSteps.map((s) => s.name);
    assert.ok(
      names.indexOf(holders[0]!) <
        names.indexOf("Check out the engine at the pinned commit"),
    );
    const mint = appSteps[names.indexOf(holders[0]!)]!;
    assert.equal(mint.uses, "./.github/actions/checkout-toolkit");
    assertParts(mint.with, { ref: sha, checkout: "false" });
    // A pull request never mints it: the token is not an input of a step that runs for one.
    assert.equal(
      (mint as { if?: string }).if,
      "github.event_name != 'pull_request'",
    );
    const call = appSteps.find(
      (x) => x.uses === "./.factory/.github/actions/ci",
    )!;
    assert.equal(
      call.with!["git-token"],
      "${{ steps.engine_app.outputs.token || secrets.FACTORY_GITHUB_TOKEN }}",
    );
  });
});
