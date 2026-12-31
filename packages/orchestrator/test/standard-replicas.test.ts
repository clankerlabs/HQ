import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import type { AppDefinition } from "../src/index.ts";
import type { ReplicaDeclaration } from "../src/replicator/targets.ts";
import { checkStandard } from "../src/standard/check.ts";
import { loadStandard } from "../src/standard/load.ts";
import {
  activeRendered,
  renderEntry,
  resolveValues,
} from "../src/standard/render.ts";
import { standardRun } from "../src/standard/run.ts";
import { standardSync } from "../src/standard/sync.ts";
import { checkWorkflows } from "../src/standard/workflow-rules.ts";

/**
 * The replicas pipeline of the `repo` standard: `replicas.yml` is rendered ONLY for a repository whose config
 * declares at least one replica, one job per replica named after it, and kept by `standard sync --write` like
 * every other rendered file. A repository with no replica renders nothing, and `standard check --strict` (no
 * finding at all) accepts both.
 */
const COMMIT = "a".repeat(40);
const WORKFLOW = ".github/workflows/replicas.yml";
const repo = loadStandard("repo");

const HQ: ReplicaDeclaration = {
  name: "hq",
  repository: "acme/hq",
  manifest: "replicas/hq/manifest.json",
  mode: "push",
  ownerName: "Acme",
  values: {
    siteDomain: "docs.acme.org",
    pagesProject: "acme-docs",
    stateAccountId: "1234567890abcdef1234567890abcdef",
  },
};
const PARTNER: ReplicaDeclaration = {
  name: "partner",
  repository: "acme/partner",
  manifest: "replicas/partner/manifest.json",
  mode: "branch",
};

type Job = {
  name: string;
  if: string;
  environment?: string;
  permissions: Record<string, string>;
  steps: {
    name?: string;
    id?: string;
    uses?: string;
    run?: string;
    with?: Record<string, string>;
  }[];
};
type Doc = {
  name: string;
  on: {
    push: { tags: string[] };
    workflow_dispatch: {
      inputs: Record<
        string,
        {
          required?: boolean;
          type: string;
          default?: string;
          options?: string[];
        }
      >;
    };
  };
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

/** The set's files rendered for `declared` and `replicas`, written to a folder. */
function render(
  replicas: readonly ReplicaDeclaration[] | undefined,
  declared: Record<string, string | boolean> = {},
) {
  const dir = tempDir("replicas-");
  const { values, problems } = resolveValues(repo, {
    dir,
    declared: { engineRef: COMMIT, ...declared },
    replicas,
  });
  assert.deepEqual(problems, []);
  const paths: string[] = [];
  for (const e of activeRendered(repo, values)) {
    fs.mkdirSync(path.dirname(path.join(dir, e.path)), { recursive: true });
    fs.writeFileSync(path.join(dir, e.path), renderEntry(repo, e, values).text);
    paths.push(e.path);
  }
  const file = path.join(dir, WORKFLOW);
  return {
    dir,
    paths,
    text: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "",
    doc: fs.existsSync(file)
      ? (parseYaml(fs.readFileSync(file, "utf8")) as Doc)
      : undefined,
  };
}

describe("a repository with no replica renders nothing of it", () => {
  it("renders no replicas.yml without a declaration, with an empty one, and beside every other switch", () => {
    for (const replicas of [undefined, []])
      assert.deepEqual(render(replicas).paths, [".github/workflows/ci.yml"]);
    assert.ok(
      !render(undefined, {
        deploy: true,
        drift: true,
        previews: true,
        images: true,
      }).paths.includes(WORKFLOW),
    );
  });

  it("keeps the values the set declares exactly as they were: `replicas` is not one of them", () => {
    assert.ok(!Object.keys(repo.values).includes("replicas"));
    const { problems } = resolveValues(repo, {
      dir: tempDir("replicas-"),
      declared: { engineRef: COMMIT, replicas: true },
    });
    assert.deepEqual(
      problems.map((p) => p.name),
      ["replicas"],
    );
    assert.ok(
      problems[0]!.message.includes("not a value of the repo standard"),
    );
  });
});

describe("a repository that declares replicas", () => {
  it("renders replicas.yml, after every other file, and only then", () => {
    assert.deepEqual(render([HQ]).paths, [
      ".github/workflows/ci.yml",
      WORKFLOW,
    ]);
    assert.deepEqual(
      render([HQ], { deploy: true, drift: true, images: true }).paths,
      [
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yml",
        ".github/workflows/infra.yml",
        ".github/workflows/drift.yml",
        ".github/workflows/images.yml",
        WORKFLOW,
      ],
    );
  });

  it("is one job per replica, named after it, in the order they are declared", () => {
    const { doc } = render([HQ, PARTNER]);
    assert.equal(doc!.name, "replicas");
    assert.deepEqual(Object.keys(doc!.jobs), ["hq", "partner"]);
    for (const [id, job] of Object.entries(doc!.jobs))
      assert.equal(job.name, id);
    assert.deepEqual(Object.keys(render([HQ]).doc!.jobs), ["hq"]);
  });

  it("runs on a release tag, and by hand with a tag and a dry run: no input carries a credential", () => {
    const { doc } = render([HQ]);
    assert.deepEqual(Object.keys(doc!.on).sort(), [
      "push",
      "workflow_dispatch",
    ]);
    assert.deepEqual(doc!.on.push, { tags: ["v*"] });
    const inputs = doc!.on.workflow_dispatch.inputs;
    // `run_key` is no credential: the title of the run, which the workflow that dispatched it looks for
    assert.deepEqual(Object.keys(inputs), [
      "tag",
      "dry_run",
      "run_key",
      "checked_tree",
    ]);
    // Nor is `checked_tree`: it is compared with the tree this run exports, and names nothing else.
    assertParts(inputs.checked_tree, {
      required: false,
      default: "",
    });
    assertParts(inputs.run_key, {
      required: false,
      default: "",
    });
    assertParts(inputs.tag, {
      required: true,
      type: "string",
    });
    assertParts(inputs.dry_run, {
      type: "choice",
      default: "false",
      options: ["false", "true"],
    });
    assert.equal(inputs.dry_run!.options!.length, 2);
  });

  it("has no tag trigger when `replicasOnTag` is false: a dispatch is then the only way in, and everything else is unchanged", () => {
    const off = render([HQ], { replicasOnTag: false });
    assert.deepEqual(Object.keys(off.doc!.on), ["workflow_dispatch"]);
    assert.deepEqual(Object.keys(off.doc!.on.workflow_dispatch.inputs), [
      "tag",
      "dry_run",
      "run_key",
      "checked_tree",
    ]);
    assert.deepEqual(off.doc!.jobs.hq, render([HQ]).doc!.jobs.hq);
    assert.deepEqual(
      Object.keys(render([HQ], { replicasOnTag: true }).doc!.on),
      ["push", "workflow_dispatch"],
    );
  });

  it("reads at the top, at each job too, and queues its runs per tag without ever cancelling one", () => {
    const { doc } = render([HQ, PARTNER]);
    assert.deepEqual(doc!.permissions, { contents: "read" });
    for (const job of Object.values(doc!.jobs))
      assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(doc!.concurrency["cancel-in-progress"], false);
    assert.ok(
      doc!.concurrency.group.includes("github.ref_name"),
      doc!.concurrency.group,
    );
    assert.ok(
      doc!.concurrency.group.includes("inputs.tag"),
      doc!.concurrency.group,
    );
  });

  it("a manual run is from the default branch only; a tag push is always the tag's own", () => {
    const { doc } = render([HQ]);
    assert.equal(
      doc!.jobs.hq!.if,
      "github.event_name == 'push' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    );
  });

  it("checks out the tag with its history, then the pinned engine, then runs the one action", () => {
    const job = render([HQ]).doc!.jobs.hq!;
    const [tag, config, engine, setup, publish] = job.steps;
    assert.match(tag!.uses!, /^actions\/checkout@[0-9a-f]{40}$/);
    assertParts(tag!.with, {
      "fetch-depth": 0,
      "persist-credentials": false,
    });
    assert.ok(tag!.with!.ref?.includes("refs/tags/"), tag!.with!.ref);
    // the file the action loads with the state token is the DEFAULT BRANCH's, at a path of its own
    assertParts(config!.with, {
      repository: "${{ github.repository }}",
      ref: "${{ github.event.repository.default_branch }}",
      path: ".default-branch",
      "persist-credentials": false,
    });
    assertParts(engine!.with, {
      ref: COMMIT,
      path: ".factory",
      "persist-credentials": false,
    });
    assert.equal(setup!.uses, "./.factory/.github/actions/setup-orchestrator");
    assert.equal(publish!.uses, "./.factory/.github/actions/replicator");
    assertParts(publish!.with, {
      config: ".default-branch/orchestrator.config.ts",
    });
    // then the result is recorded and kept for the workflow that dispatched this one
    assert.equal(job.steps.length, 7);
    const [record, keep] = job.steps.slice(5);
    assert.equal(record!.name, "Record what was published");
    assert.match(keep!.uses!, /^actions\/upload-artifact@[0-9a-f]{40}$/);
    assertParts(keep!.with, { name: "replica-result-hq" });
    // the only shell is that one record, which reads the action's outputs through the environment
    assert.deepEqual(
      job.steps.filter((s) => s.run !== undefined),
      [record],
    );
    assert.ok(!record!.run?.includes("${{"), record!.run);
  });

  it("gives the action the replica's own entry and nothing it was not given", () => {
    const { doc } = render([HQ, PARTNER], { stage: "staging" });
    assert.deepEqual(
      doc!.jobs.hq!.steps.find((s) => s.id === "replica")!.with,
      {
        name: "hq",
        repository: "acme/hq",
        manifest: "replicas/hq/manifest.json",
        mode: "push",
        "owner-name": "Acme",
        values:
          '{"pagesProject":"acme-docs","siteDomain":"docs.acme.org","stateAccountId":"1234567890abcdef1234567890abcdef"}',
        tag: "${{ inputs.tag || github.ref_name }}",
        "dry-run": "${{ inputs.dry_run || 'false' }}",
        "checked-tree": "${{ inputs.checked_tree }}",
        stage: "staging",
        config: ".default-branch/orchestrator.config.ts",
        "state-token": "${{ secrets.REPLICATOR_STATE_TOKEN }}",
        "state-account": null,
        engine: ".factory",
      },
    );
    // a replica with no display name and no values passes neither
    const partner = doc!.jobs.partner!.steps.find(
      (s) => s.id === "replica",
    )!.with!;
    assert.ok(!("owner-name" in partner));
    assert.equal(partner.values, "{}");
    assert.equal(partner.mode, "branch");
  });

  it("reads one secret, the state token, beside the one that reads a private engine", () => {
    const { text } = render([HQ, PARTNER]);
    assert.deepEqual(
      [
        ...new Set([...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])),
      ].sort(),
      ["FACTORY_GITHUB_TOKEN", "REPLICATOR_STATE_TOKEN"],
    );
    // the state token is the one the set names, under a name of the repository's own when it has one
    const own = render([HQ], { stateSecret: "TEAM_STATE" }).text;
    assert.ok(own.includes("secrets.TEAM_STATE"), own);
    assert.ok(!own.includes("secrets.REPLICATOR_STATE_TOKEN"), own);
  });

  it("passes the workflow rules as rendered: pins, permissions, triggers, secrets, injection, concurrency", () => {
    const { dir } = render([HQ, PARTNER], {
      environment: "release",
      hostApp: "acme-host",
      hostStage: "dev",
      hostAccount: "6".repeat(32),
    });
    assert.deepEqual(checkWorkflows(dir, repo.secretsAllowed), []);
    for (const text of [
      render([HQ]).text,
      render([HQ], { engineSelf: true }).text,
    ])
      for (const m of text.matchAll(/^\s*uses:\s*(\S+)/gm)) {
        const u = m[1]!;
        assert.equal(u.startsWith("./") || /@[0-9a-f]{40}$/.test(u), true);
      }
  });

  it("puts every job in the environment that holds the state token, when there is one", () => {
    const withEnv = render([HQ, PARTNER], { environment: "release" }).doc!;
    for (const job of Object.values(withEnv.jobs))
      assert.equal(job.environment, "release");
    for (const job of Object.values(render([HQ]).doc!.jobs))
      assert.ok(!("environment" in job));
  });

  it("takes the engine from the run for the engine's own copy, and a host app's token for a private one", () => {
    const self = render([HQ], { engineSelf: true });
    assert.ok(
      self.text.includes("repository: ${{ github.repository }}"),
      self.text,
    );
    assert.ok(self.text.includes("ref: ${{ github.sha }}"), self.text);
    const app = render([HQ], {
      hostApp: "acme-host",
      hostStage: "dev",
      hostAccount: "6".repeat(32),
    });
    const names = app.doc!.jobs.hq!.steps.map((s) => s.name);
    assert.ok(names.includes("Mint the engine's read token (token only)"));
    assert.ok(app.text.includes("steps.engine_app.outputs.token"), app.text);
    assert.ok(!render([HQ]).text.includes("engine_app"));
  });

  it("writes a name, a path and a display name into the file as one word each, whatever they hold", () => {
    const odd: ReplicaDeclaration = {
      ...HQ,
      repository: "acme/hq.git",
      manifest: "replicas/my replica/manifest: x.json",
      ownerName: 'Acme "Labs": #1 & Co',
    };
    const w = render([odd]).doc!.jobs.hq!.steps.find(
      (s) => s.id === "replica",
    )!.with!;
    assert.equal(w.manifest, "replicas/my replica/manifest: x.json");
    assert.equal(w["owner-name"], 'Acme "Labs": #1 & Co');
    assert.equal(w.repository, "acme/hq.git");
  });

  it("refuses a value a workflow would read as an expression, naming the entry", () => {
    for (const change of [
      { ownerName: "Acme ${{ secrets.X }}" },
      { manifest: "replicas/${{ github.token }}.json" },
    ]) {
      const { problems } = resolveValues(repo, {
        dir: tempDir("replicas-"),
        declared: { engineRef: COMMIT },
        replicas: [{ ...HQ, ...change }],
      });
      assert.equal(problems.length, 1);
      assert.equal(problems[0]!.name, "replicas");
      assert.ok(problems[0]!.message.includes("replicas[0] (hq)"));
      assert.ok(problems[0]!.message.includes("expression"));
    }
  });

  it("is the same bytes for the same input, and a changed job template changes the header's digest", () => {
    const a = render([HQ, PARTNER]).text;
    assert.equal(render([HQ, PARTNER]).text, a);
    assert.match(
      a.split("\n")[0]!,
      /^# orchestrator standard repo@\d+, template replicas\.yml\.tpl [0-9a-f]{12}$/,
    );
    // the digest covers both templates: the workflow around the jobs and the job
    const set = tempDir("replicas-set-");
    fs.cpSync(path.resolve(import.meta.dirname, "../standards"), set, {
      recursive: true,
    });
    const jobFile = path.join(set, "repo/pipelines/replicas.job.yml.tpl");
    fs.appendFileSync(jobFile, "      # a changed template\n");
    const changed = loadStandard("repo", set);
    const values = resolveValues(changed, {
      dir: tempDir("replicas-"),
      declared: { engineRef: COMMIT },
      replicas: [HQ],
    }).values;
    const entry = activeRendered(changed, values).find(
      (e) => e.path === WORKFLOW,
    )!;
    const head = (std: typeof repo, v: Record<string, string>) =>
      renderEntry(std, entry, v).text.split("\n")[0];
    const base = resolveValues(repo, {
      dir: tempDir("replicas-"),
      declared: { engineRef: COMMIT },
      replicas: [HQ],
    }).values;
    assert.notEqual(head(changed, values), head(repo, base));
  });
});

describe("standard sync keeps the file, and standard check holds it to its render", () => {
  const declared = { engineRef: COMMIT };

  it("writes it for a repository that declares replicas, and then does nothing", () => {
    const dir = tempDir("replicas-repo-");
    const first = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      write: true,
    });
    assert.ok(first.created.includes(WORKFLOW));
    assert.equal(fs.existsSync(path.join(dir, WORKFLOW)), true);
    const again = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      write: true,
    });
    assert.deepEqual([...again.created, ...again.refreshed], []);
    // without `write` it says what it would do and writes nothing
    const dry = tempDir("replicas-dry-");
    assert.ok(
      standardSync({
        dir: dry,
        standard: repo,
        values: declared,
        replicas: [HQ],
        write: false,
      }).created.includes(WORKFLOW),
    );
    assert.equal(fs.existsSync(path.join(dry, WORKFLOW)), false);
  });

  it("writes nothing of it for a repository that declares none", () => {
    const dir = tempDir("replicas-none-");
    const r = standardSync({
      dir,
      standard: repo,
      values: declared,
      write: true,
    });
    assert.ok(![...r.created, ...r.refreshed, ...r.kept].includes(WORKFLOW));
    assert.equal(fs.existsSync(path.join(dir, WORKFLOW)), false);
  });

  it("renders it again when a replica is added, and one more job per replica", () => {
    const dir = tempDir("replicas-more-");
    standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      write: true,
    });
    const r = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ, PARTNER],
      write: true,
    });
    assert.deepEqual(r.refreshed, [WORKFLOW]);
    const doc = parseYaml(
      fs.readFileSync(path.join(dir, WORKFLOW), "utf8"),
    ) as Doc;
    assert.deepEqual(Object.keys(doc.jobs), ["hq", "partner"]);
  });

  it("check accepts a tree that was just rendered, with and without replicas, with no finding at all", () => {
    for (const replicas of [undefined, [HQ, PARTNER]] as const) {
      const dir = tempDir("replicas-check-");
      standardSync({
        dir,
        standard: repo,
        values: declared,
        ...(replicas ? { replicas } : {}),
        write: true,
      });
      fs.writeFileSync(
        path.join(dir, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n",
      );
      const report = checkStandard({
        dir,
        standard: repo,
        values: declared,
        ...(replicas ? { replicas } : {}),
      });
      assert.deepEqual(
        report.findings.filter(
          (f) => f.rule === "rendered-file" || f.rule.startsWith("workflow-"),
        ),
        [],
      );
      assert.deepEqual(report.rendered, {
        total: replicas ? 2 : 1,
        matching: replicas ? 2 : 1,
      });
    }
  });

  it("check says where a hand edit differs, and that a missing file is rendered by sync", () => {
    const dir = tempDir("replicas-edit-");
    standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      write: true,
    });
    const file = path.join(dir, WORKFLOW);
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}# by hand\n`);
    const edited = checkStandard({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
    }).findings.filter((f) => f.rule === "rendered-file");
    assert.deepEqual(
      edited.map((f) => f.path),
      [WORKFLOW],
    );
    assert.ok(edited[0]!.fix.includes("standard sync --write"));
    fs.rmSync(file);
    const missing = checkStandard({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
    }).findings.filter((f) => f.rule === "rendered-file");
    assert.ok(missing[0]!.message.includes("is missing"));
    // a replica added to the config makes a tree without the file a finding; one with none does not
    assert.deepEqual(
      checkStandard({ dir, standard: repo, values: declared }).findings.filter(
        (f) => f.rule === "rendered-file",
      ),
      [],
    );
  });

  it("check reports a replica it cannot render once, at the config", () => {
    const dir = tempDir("replicas-bad-");
    const findings = checkStandard({
      dir,
      standard: repo,
      values: declared,
      replicas: [{ ...HQ, ownerName: "${{ secrets.X }}" }],
    }).findings.filter((f) => f.rule === "rendered-file");
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.path, "orchestrator.config.ts");
    assert.ok(findings[0]!.fix.includes("`replicas` block"));
  });

  it("a path the repository owns is left alone, replicas or not", () => {
    const dir = tempDir("replicas-own-");
    const own = [{ path: WORKFLOW, reason: "a hand-written release workflow" }];
    const r = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      own,
      write: true,
    });
    assert.ok(!r.created.includes(WORKFLOW));
    assert.ok(r.kept.includes(WORKFLOW));
  });
});

describe("standard run reads the replicas out of the config", () => {
  const def = (replicas?: readonly ReplicaDeclaration[]): AppDefinition =>
    ({
      name: "demo",
      stages: {},
      standard: { profile: "repo", values: { engineRef: COMMIT } },
      ...(replicas ? { replicas } : {}),
    }) as unknown as AppDefinition;

  function tree(replicas: readonly ReplicaDeclaration[] | undefined) {
    const dir = tempDir("replicas-run-");
    standardSync({
      dir,
      standard: repo,
      values: { engineRef: COMMIT },
      ...(replicas ? { replicas } : {}),
      write: true,
    });
    fs.writeFileSync(path.join(dir, "orchestrator.config.ts"), "// config\n");
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    return dir;
  }

  it("checks the file a config with replicas renders, and none for a config without", async () => {
    const withReplicas = await standardRun({
      dir: tree([HQ]),
      loadDefinition: async () => def([HQ]),
    });
    assert.deepEqual(withReplicas.rendered, { total: 2, matching: 2 });
    assert.equal(withReplicas.ok, true);
    const without = await standardRun({
      dir: tree(undefined),
      loadDefinition: async () => def(),
    });
    assert.deepEqual(without.rendered, { total: 1, matching: 1 });
    assert.equal(without.ok, true);
    // the tree has the file and the config forgot to declare the replica: the config is the truth, the file is stale
    const stale = await standardRun({
      dir: tree([HQ]),
      loadDefinition: async () => def(),
    });
    assert.deepEqual(stale.rendered, { total: 1, matching: 1 });
  });

  it("a config whose replicas changed makes the tree out of date, with the fix named", async () => {
    const report = await standardRun({
      dir: tree([HQ]),
      loadDefinition: async () => def([HQ, PARTNER]),
    });
    const stale = report.findings.filter((f) => f.rule === "rendered-file");
    assert.deepEqual(
      stale.map((f) => f.path),
      [WORKFLOW],
    );
    assert.equal(report.ok, false);
  });
});
