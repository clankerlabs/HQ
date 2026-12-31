import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { checkStandard } from "../src/standard/check.ts";
import { checkWorkflows } from "../src/standard/workflow-rules.ts";
import { loadStandard } from "../src/standard/load.ts";

/**
 * The `workflow-*` rules: one file that breaks each, one that holds, and the standard check
 * running them over a repository's own workflows and composite actions.
 */
const COMMIT = "a".repeat(40);
const ALLOWED = ["REPLICATOR_STATE_TOKEN"];

function repo(files: Record<string, string>): string {
  const dir = tempDir("workflow-rules-");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const good = `name: x
on: [push]
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${COMMIT} # v4
      - run: echo hi
`;

const rules = (files: Record<string, string>, allowed = ALLOWED) =>
  checkWorkflows(repo(files), allowed).map((f) => f.rule);

describe("workflow rules", () => {
  it("a workflow that holds every rule has no finding", () => {
    assert.deepEqual(rules({ ".github/workflows/x.yml": good }), []);
  });

  it("workflow-pin: a tag, a branch, an image by tag and a path out of the repository", () => {
    const f = checkWorkflows(
      repo({
        ".github/workflows/x.yml": good.replace(
          "- run: echo hi",
          `- uses: actions/cache@v4
      - uses: a/b@main
      - uses: docker://alpine:3
      - uses: ./../elsewhere
      - uses: ./.factory/.github/actions/ci
      - uses: docker://alpine@sha256:${"b".repeat(64)}`,
        ),
      }),
      ALLOWED,
    );
    assert.equal(f.filter((x) => x.rule === "workflow-pin").length, 4);
  });

  it("workflow-pin: a reusable workflow call is pinned too, and a composite action's steps count", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/x.yml": `name: x
on: [push]
permissions:
  contents: read
jobs:
  a:
    uses: o/r/.github/workflows/w.yml@v1
`,
        ".github/actions/a/action.yml": `name: a
runs:
  using: composite
  steps:
    - uses: actions/checkout@v4
`,
      }),
      ["workflow-pin", "workflow-pin"],
    );
  });

  it("workflow-permissions: none, write at the top, write-all on a job", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "permissions:\n  contents: read\n",
          "",
        ),
        ".github/workflows/b.yml": good.replace(
          "contents: read",
          "contents: write",
        ),
        ".github/workflows/c.yml": good.replace(
          "    runs-on: ubuntu-latest",
          "    permissions: write-all\n    runs-on: ubuntu-latest",
        ),
      }),
      ["workflow-permissions", "workflow-permissions", "workflow-permissions"],
    );
  });

  it("workflow-permissions: a job may widen a named scope", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "    runs-on: ubuntu-latest",
          "    permissions:\n      contents: write\n    runs-on: ubuntu-latest",
        ),
      }),
      [],
    );
  });

  it("workflow-trigger: pull_request_target", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "on: [push]",
          "on:\n  pull_request_target:\n    branches: [main]",
        ),
      }),
      ["workflow-trigger"],
    );
  });

  it("workflow-secrets: a secret the set does not allow, and `secrets: inherit`", () => {
    const f = checkWorkflows(
      repo({
        ".github/workflows/a.yml": good.replace(
          "- run: echo hi",
          "- run: deploy\n        env:\n          T: ${{ secrets.SOMETHING_ELSE }}\n          S: ${{ secrets.REPLICATOR_STATE_TOKEN }}\n          G: ${{ secrets.GITHUB_TOKEN }}",
        ),
        ".github/workflows/b.yml": `name: b
on: [push]
permissions:
  contents: read
jobs:
  a:
    uses: ./.github/workflows/a.yml
    secrets: inherit
`,
      }),
      ALLOWED,
    );
    assert.deepEqual(
      f.map((x) => x.rule),
      ["workflow-secrets", "workflow-secrets"],
    );
    assert.ok(f[0]!.message.includes("SOMETHING_ELSE"));
  });

  it("workflow-trigger: the repository's own stateSecret name is held to the same rule", () => {
    const wf = good
      .replace("on: [push]", "on: [pull_request]")
      .replace(
        "- run: echo hi",
        "- uses: ./.github/actions/x\n        with:\n          state-token: ${{ secrets.OUR_STATE_TOKEN }}",
      );
    const dir = repo({ ".github/workflows/a.yml": wf });
    const names = ["REPLICATOR_STATE_TOKEN", "OUR_STATE_TOKEN"];
    assert.deepEqual(
      checkWorkflows(dir, [...ALLOWED, "OUR_STATE_TOKEN"], names).map(
        (f) => f.rule,
      ),
      ["workflow-trigger"],
    );
  });

  it("workflow-trigger: a pull request's run does not read the state token unless the step is skipped for one", () => {
    const withToken = (extra: string, trigger = "pull_request") =>
      good
        .replace("on: [push]", `on: [${trigger}]`)
        .replace(
          "- run: echo hi",
          `- uses: ./.github/actions/x\n        ${extra}with:\n          state-token: \${{ secrets.REPLICATOR_STATE_TOKEN }}`,
        );
    assert.deepEqual(rules({ ".github/workflows/a.yml": withToken("") }), [
      "workflow-trigger",
    ]);
    // A job-level read, and a read through the reusable-workflow call's `secrets:`.
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good
          .replace("on: [push]", "on: [pull_request]")
          .replace(
            "    runs-on: ubuntu-latest",
            "    env:\n      T: ${{ secrets.REPLICATOR_STATE_TOKEN }}\n    runs-on: ubuntu-latest",
          ),
      }),
      ["workflow-trigger"],
    );
    // Guarded on the step or on the job: no finding.
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": withToken(
          "if: github.event_name != 'pull_request'\n        ",
        ),
      }),
      [],
    );
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": withToken("").replace(
          "    runs-on: ubuntu-latest",
          "    if: github.event_name != 'pull_request'\n    runs-on: ubuntu-latest",
        ),
      }),
      [],
    );
    // A workflow that no pull request starts may read it.
    assert.deepEqual(
      rules({ ".github/workflows/a.yml": withToken("", "workflow_dispatch") }),
      [],
    );
    // A `workflow_call` declaration of the secret is not a read.
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "on: [push]",
          "on:\n  pull_request:\n  workflow_call:\n    secrets:\n      REPLICATOR_STATE_TOKEN:\n        required: false",
        ),
      }),
      [],
    );
  });

  it("workflow-secrets: a word in a shell line is not a read", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "echo hi",
          "echo 'secrets.provider is a store'",
        ),
      }),
      [],
    );
  });

  it("workflow-injection: untrusted text in a run, not in env", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "- run: echo hi",
          '- run: echo "${{ github.event.pull_request.title }}"',
        ),
        ".github/workflows/b.yml": good.replace(
          "- run: echo hi",
          '- run: echo "${{ inputs.target }}"',
        ),
      }),
      ["workflow-injection", "workflow-injection"],
    );
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "- run: echo hi",
          '- run: echo "$T"\n        env:\n          T: ${{ github.event.pull_request.title }}',
        ),
      }),
      [],
    );
  });

  it("workflow-injection: a branch or tag name is outsider text too (ref_name, ref, head_ref)", () => {
    for (const expr of [
      "github.ref_name",
      "github.ref",
      "github.head_ref",
      "format('{0}', github.ref_name)",
    ])
      assert.deepEqual(
        rules({
          ".github/workflows/a.yml": good.replace(
            "- run: echo hi",
            `- run: echo "\${{ ${expr} }}"`,
          ),
        }),
        ["workflow-injection"],
      );
    // Through env the name is data, and `ref_name` in a `with:` or an `if:` is no shell line.
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "- run: echo hi",
          "- run: echo \"$B\"\n        env:\n          B: ${{ github.ref_name }}\n        if: github.ref == 'refs/heads/main'",
        ),
      }),
      [],
    );
  });

  it("workflow-concurrency: what applies must queue, never cancel", () => {
    const apply = good.replace(
      "- run: echo hi",
      "- run: pnpm orchestrator infra deploy --stage production",
    );
    assert.deepEqual(rules({ ".github/workflows/a.yml": apply }), [
      "workflow-concurrency",
    ]);
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": apply.replace(
          "jobs:",
          "concurrency:\n  group: g\n  cancel-in-progress: true\njobs:",
        ),
      }),
      ["workflow-concurrency"],
    );
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": apply.replace(
          "jobs:",
          "concurrency:\n  group: g\n  cancel-in-progress: false\njobs:",
        ),
      }),
      [],
    );
  });

  it("workflow-concurrency: a comment that names the verb is not an apply", () => {
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "- run: echo hi",
          "- run: |\n          # runs the host converge section\n          echo hi",
        ),
      }),
      [],
    );
  });

  it("workflow-concurrency: a rehearsal (--dry-run) is not an apply, on one line or continued", () => {
    for (const run of [
      "- run: pnpm exec wrangler deploy --dry-run --outdir dist",
      "- run: |\n          pnpm exec wrangler deploy \\\n            --dry-run --outdir dist",
    ])
      assert.deepEqual(
        rules({
          ".github/workflows/a.yml": good.replace("- run: echo hi", run),
        }),
        [],
      );
    // The same command without the flag still applies.
    assert.deepEqual(
      rules({
        ".github/workflows/a.yml": good.replace(
          "- run: echo hi",
          "- run: pnpm exec wrangler deploy --outdir dist",
        ),
      }),
      ["workflow-concurrency"],
    );
  });

  it("a file that does not parse is left to GitHub", () => {
    assert.deepEqual(rules({ ".github/workflows/a.yml": "a: [unclosed" }), []);
  });
});

describe("standard check runs the workflow rules", () => {
  it("reports them as findings of the standard, with the standard's severity", () => {
    const dir = repo({
      ".github/workflows/a.yml": good.replace("@" + COMMIT, "@v4"),
    });
    const std = loadStandard("repo");
    const report = checkStandard({ dir, standard: std, hq: false });
    const hit = report.findings.find((f) => f.rule === "workflow-pin");
    assertParts(hit, {
      severity: "error",
      path: ".github/workflows/a.yml",
    });
  });

  it("the repo set allows the engine's own secrets", () => {
    const std = loadStandard("repo");
    assert.deepEqual(
      ["REPLICATOR_STATE_TOKEN", "FACTORY_GITHUB_TOKEN"].filter(
        (x) => !std.secretsAllowed.includes(x),
      ),
      [],
    );
  });
});
