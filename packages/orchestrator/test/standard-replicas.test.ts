import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import type { AppDefinition } from "../src/index.js";
import type { ReplicaDeclaration } from "../src/replicator-config.js";
import { checkStandard } from "../src/standard/check.js";
import { loadStandard } from "../src/standard/load.js";
import {
  activeRendered,
  renderEntry,
  resolveValues,
} from "../src/standard/render.js";
import { standardRun } from "../src/standard/run.js";
import { standardSync } from "../src/standard/sync.js";
import { checkWorkflows } from "../src/standard/workflow-rules.js";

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

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
  const dir = tmp("replicas-");
  const { values, problems } = resolveValues(repo, {
    dir,
    declared: { engineRef: COMMIT, ...declared },
    replicas,
  });
  expect(problems).toEqual([]);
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
      expect(render(replicas).paths).toEqual([".github/workflows/ci.yml"]);
    expect(
      render(undefined, {
        deploy: true,
        drift: true,
        previews: true,
        images: true,
      }).paths,
    ).not.toContain(WORKFLOW);
  });

  it("keeps the values the set declares exactly as they were: `replicas` is not one of them", () => {
    expect(Object.keys(repo.values)).not.toContain("replicas");
    const { problems } = resolveValues(repo, {
      dir: tmp("replicas-"),
      declared: { engineRef: COMMIT, replicas: true },
    });
    expect(problems.map((p) => p.name)).toEqual(["replicas"]);
    expect(problems[0]!.message).toContain("not a value of the repo standard");
  });
});

describe("a repository that declares replicas", () => {
  it("renders replicas.yml, after every other file, and only then", () => {
    expect(render([HQ]).paths).toEqual([".github/workflows/ci.yml", WORKFLOW]);
    expect(
      render([HQ], { deploy: true, drift: true, images: true }).paths,
    ).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/infra.yml",
      ".github/workflows/drift.yml",
      ".github/workflows/images.yml",
      WORKFLOW,
    ]);
  });

  it("is one job per replica, named after it, in the order they are declared", () => {
    const { doc } = render([HQ, PARTNER]);
    expect(doc!.name).toBe("replicas");
    expect(Object.keys(doc!.jobs)).toEqual(["hq", "partner"]);
    for (const [id, job] of Object.entries(doc!.jobs))
      expect(job.name).toBe(id);
    expect(Object.keys(render([HQ]).doc!.jobs)).toEqual(["hq"]);
  });

  it("runs on a release tag, and by hand with a tag and a dry run: no input carries a credential", () => {
    const { doc } = render([HQ]);
    expect(Object.keys(doc!.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(doc!.on.push).toEqual({ tags: ["v*"] });
    const inputs = doc!.on.workflow_dispatch.inputs;
    // `run_key` is no credential: the title of the run, which the workflow that dispatched it looks for
    expect(Object.keys(inputs)).toEqual([
      "tag",
      "dry_run",
      "run_key",
      "checked_tree",
    ]);
    // Nor is `checked_tree`: it is compared with the tree this run exports, and names nothing else.
    expect(inputs.checked_tree).toMatchObject({ required: false, default: "" });
    expect(inputs.run_key).toMatchObject({ required: false, default: "" });
    expect(inputs.tag).toMatchObject({ required: true, type: "string" });
    expect(inputs.dry_run).toMatchObject({
      type: "choice",
      default: "false",
      options: ["false", "true"],
    });
  });

  it("has no tag trigger when `replicasOnTag` is false: a dispatch is then the only way in, and everything else is unchanged", () => {
    const off = render([HQ], { replicasOnTag: false });
    expect(Object.keys(off.doc!.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(off.doc!.on.workflow_dispatch.inputs)).toEqual([
      "tag",
      "dry_run",
      "run_key",
      "checked_tree",
    ]);
    expect(off.doc!.jobs.hq).toEqual(render([HQ]).doc!.jobs.hq);
    expect(Object.keys(render([HQ], { replicasOnTag: true }).doc!.on)).toEqual([
      "push",
      "workflow_dispatch",
    ]);
  });

  it("reads at the top, at each job too, and queues its runs per tag without ever cancelling one", () => {
    const { doc } = render([HQ, PARTNER]);
    expect(doc!.permissions).toEqual({ contents: "read" });
    for (const job of Object.values(doc!.jobs))
      expect(job.permissions).toEqual({ contents: "read" });
    expect(doc!.concurrency["cancel-in-progress"]).toBe(false);
    expect(doc!.concurrency.group).toContain("github.ref_name");
    expect(doc!.concurrency.group).toContain("inputs.tag");
  });

  it("a manual run is from the default branch only; a tag push is always the tag's own", () => {
    const { doc } = render([HQ]);
    expect(doc!.jobs.hq!.if).toBe(
      "github.event_name == 'push' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    );
  });

  it("checks out the tag with its history, then the pinned engine, then runs the one action", () => {
    const job = render([HQ]).doc!.jobs.hq!;
    const [tag, config, engine, setup, publish] = job.steps;
    expect(tag!.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(tag!.with).toMatchObject({
      "fetch-depth": 0,
      "persist-credentials": false,
    });
    expect(tag!.with!.ref).toContain("refs/tags/");
    // the file the action loads with the state token is the DEFAULT BRANCH's, at a path of its own
    expect(config!.with).toMatchObject({
      repository: "${{ github.repository }}",
      ref: "${{ github.event.repository.default_branch }}",
      path: ".default-branch",
      "persist-credentials": false,
    });
    expect(engine!.with).toMatchObject({
      ref: COMMIT,
      path: ".factory",
      "persist-credentials": false,
    });
    expect(setup!.uses).toBe("./.factory/.github/actions/setup-orchestrator");
    expect(publish!.uses).toBe("./.factory/.github/actions/replicator");
    expect(publish!.with).toMatchObject({
      config: ".default-branch/orchestrator.config.ts",
    });
    // then the result is recorded and kept for the workflow that dispatched this one
    expect(job.steps).toHaveLength(7);
    const [record, keep] = job.steps.slice(5);
    expect(record!.name).toBe("Record what was published");
    expect(keep!.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(keep!.with).toMatchObject({ name: "replica-result-hq" });
    // the only shell is that one record, which reads the action's outputs through the environment
    expect(job.steps.filter((s) => s.run !== undefined)).toEqual([record]);
    expect(record!.run).not.toContain("${{");
  });

  it("gives the action the replica's own entry and nothing it was not given", () => {
    const { doc } = render([HQ, PARTNER], { stage: "staging" });
    expect(doc!.jobs.hq!.steps.find((s) => s.id === "replica")!.with).toEqual({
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
    });
    // a replica with no display name and no values passes neither
    const partner = doc!.jobs.partner!.steps.find(
      (s) => s.id === "replica",
    )!.with!;
    expect(partner).not.toHaveProperty("owner-name");
    expect(partner.values).toBe("{}");
    expect(partner.mode).toBe("branch");
  });

  it("reads one secret, the state token, beside the one that reads a private engine", () => {
    const { text } = render([HQ, PARTNER]);
    expect(
      [
        ...new Set([...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])),
      ].sort(),
    ).toEqual(["FACTORY_GITHUB_TOKEN", "REPLICATOR_STATE_TOKEN"]);
    // the state token is the one the set names, under a name of the repository's own when it has one
    const own = render([HQ], { stateSecret: "TEAM_STATE" }).text;
    expect(own).toContain("secrets.TEAM_STATE");
    expect(own).not.toContain("secrets.REPLICATOR_STATE_TOKEN");
  });

  it("passes the workflow rules as rendered: pins, permissions, triggers, secrets, injection, concurrency", () => {
    const { dir } = render([HQ, PARTNER], {
      environment: "release",
      hostApp: "acme-host",
      hostStage: "dev",
      hostAccount: "6".repeat(32),
    });
    expect(checkWorkflows(dir, repo.secretsAllowed)).toEqual([]);
    for (const text of [
      render([HQ]).text,
      render([HQ], { engineSelf: true }).text,
    ])
      for (const m of text.matchAll(/^\s*uses:\s*(\S+)/gm)) {
        const u = m[1]!;
        expect(u.startsWith("./") || /@[0-9a-f]{40}$/.test(u)).toBe(true);
      }
  });

  it("puts every job in the environment that holds the state token, when there is one", () => {
    const withEnv = render([HQ, PARTNER], { environment: "release" }).doc!;
    for (const job of Object.values(withEnv.jobs))
      expect(job.environment).toBe("release");
    for (const job of Object.values(render([HQ]).doc!.jobs))
      expect(job).not.toHaveProperty("environment");
  });

  it("takes the engine from the run for the engine's own copy, and a host app's token for a private one", () => {
    const self = render([HQ], { engineSelf: true });
    expect(self.text).toContain("repository: ${{ github.repository }}");
    expect(self.text).toContain("ref: ${{ github.sha }}");
    const app = render([HQ], {
      hostApp: "acme-host",
      hostStage: "dev",
      hostAccount: "6".repeat(32),
    });
    const names = app.doc!.jobs.hq!.steps.map((s) => s.name);
    expect(names).toContain("Mint the engine's read token (token only)");
    expect(app.text).toContain("steps.engine_app.outputs.token");
    expect(render([HQ]).text).not.toContain("engine_app");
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
    expect(w.manifest).toBe("replicas/my replica/manifest: x.json");
    expect(w["owner-name"]).toBe('Acme "Labs": #1 & Co');
    expect(w.repository).toBe("acme/hq.git");
  });

  it("refuses a value a workflow would read as an expression, naming the entry", () => {
    for (const change of [
      { ownerName: "Acme ${{ secrets.X }}" },
      { manifest: "replicas/${{ github.token }}.json" },
    ]) {
      const { problems } = resolveValues(repo, {
        dir: tmp("replicas-"),
        declared: { engineRef: COMMIT },
        replicas: [{ ...HQ, ...change }],
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]!.name).toBe("replicas");
      expect(problems[0]!.message).toContain("replicas[0] (hq)");
      expect(problems[0]!.message).toContain("expression");
    }
  });

  it("is the same bytes for the same input, and a changed job template changes the header's digest", () => {
    const a = render([HQ, PARTNER]).text;
    expect(render([HQ, PARTNER]).text).toBe(a);
    expect(a.split("\n")[0]).toMatch(
      /^# orchestrator standard repo@\d+, template replicas\.yml\.tpl [0-9a-f]{12}$/,
    );
    // the digest covers both templates: the workflow around the jobs and the job
    const set = tmp("replicas-set-");
    fs.cpSync(path.resolve(__dirname, "../standards"), set, {
      recursive: true,
    });
    const jobFile = path.join(set, "repo/pipelines/replicas.job.yml.tpl");
    fs.appendFileSync(jobFile, "      # a changed template\n");
    const changed = loadStandard("repo", set);
    const values = resolveValues(changed, {
      dir: tmp("replicas-"),
      declared: { engineRef: COMMIT },
      replicas: [HQ],
    }).values;
    const entry = activeRendered(changed, values).find(
      (e) => e.path === WORKFLOW,
    )!;
    const head = (std: typeof repo, v: Record<string, string>) =>
      renderEntry(std, entry, v).text.split("\n")[0];
    const base = resolveValues(repo, {
      dir: tmp("replicas-"),
      declared: { engineRef: COMMIT },
      replicas: [HQ],
    }).values;
    expect(head(changed, values)).not.toBe(head(repo, base));
  });
});

describe("standard sync keeps the file, and standard check holds it to its render", () => {
  const declared = { engineRef: COMMIT };

  it("writes it for a repository that declares replicas, and then does nothing", () => {
    const dir = tmp("replicas-repo-");
    const first = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      write: true,
    });
    expect(first.created).toContain(WORKFLOW);
    expect(fs.existsSync(path.join(dir, WORKFLOW))).toBe(true);
    const again = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      write: true,
    });
    expect([...again.created, ...again.refreshed]).toEqual([]);
    // without `write` it says what it would do and writes nothing
    const dry = tmp("replicas-dry-");
    expect(
      standardSync({
        dir: dry,
        standard: repo,
        values: declared,
        replicas: [HQ],
        write: false,
      }).created,
    ).toContain(WORKFLOW);
    expect(fs.existsSync(path.join(dry, WORKFLOW))).toBe(false);
  });

  it("writes nothing of it for a repository that declares none", () => {
    const dir = tmp("replicas-none-");
    const r = standardSync({
      dir,
      standard: repo,
      values: declared,
      write: true,
    });
    expect([...r.created, ...r.refreshed, ...r.kept]).not.toContain(WORKFLOW);
    expect(fs.existsSync(path.join(dir, WORKFLOW))).toBe(false);
  });

  it("renders it again when a replica is added, and one more job per replica", () => {
    const dir = tmp("replicas-more-");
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
    expect(r.refreshed).toEqual([WORKFLOW]);
    const doc = parseYaml(
      fs.readFileSync(path.join(dir, WORKFLOW), "utf8"),
    ) as Doc;
    expect(Object.keys(doc.jobs)).toEqual(["hq", "partner"]);
  });

  it("check accepts a tree that was just rendered, with and without replicas, with no finding at all", () => {
    for (const replicas of [undefined, [HQ, PARTNER]] as const) {
      const dir = tmp("replicas-check-");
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
      expect(
        report.findings.filter(
          (f) => f.rule === "rendered-file" || f.rule.startsWith("workflow-"),
        ),
      ).toEqual([]);
      expect(report.rendered).toEqual({
        total: replicas ? 2 : 1,
        matching: replicas ? 2 : 1,
      });
    }
  });

  it("check says where a hand edit differs, and that a missing file is rendered by sync", () => {
    const dir = tmp("replicas-edit-");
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
    expect(edited.map((f) => f.path)).toEqual([WORKFLOW]);
    expect(edited[0]!.fix).toContain("standard sync --write");
    fs.rmSync(file);
    const missing = checkStandard({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
    }).findings.filter((f) => f.rule === "rendered-file");
    expect(missing[0]!.message).toContain("is missing");
    // a replica added to the config makes a tree without the file a finding; one with none does not
    expect(
      checkStandard({ dir, standard: repo, values: declared }).findings.filter(
        (f) => f.rule === "rendered-file",
      ),
    ).toEqual([]);
  });

  it("check reports a replica it cannot render once, at the config", () => {
    const dir = tmp("replicas-bad-");
    const findings = checkStandard({
      dir,
      standard: repo,
      values: declared,
      replicas: [{ ...HQ, ownerName: "${{ secrets.X }}" }],
    }).findings.filter((f) => f.rule === "rendered-file");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.path).toBe("orchestrator.config.ts");
    expect(findings[0]!.fix).toContain("`replicas` block");
  });

  it("a path the repository owns is left alone, replicas or not", () => {
    const dir = tmp("replicas-own-");
    const own = [{ path: WORKFLOW, reason: "a hand-written release workflow" }];
    const r = standardSync({
      dir,
      standard: repo,
      values: declared,
      replicas: [HQ],
      own,
      write: true,
    });
    expect(r.created).not.toContain(WORKFLOW);
    expect(r.kept).toContain(WORKFLOW);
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
    const dir = tmp("replicas-run-");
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
    expect(withReplicas.rendered).toEqual({ total: 2, matching: 2 });
    expect(withReplicas.ok).toBe(true);
    const without = await standardRun({
      dir: tree(undefined),
      loadDefinition: async () => def(),
    });
    expect(without.rendered).toEqual({ total: 1, matching: 1 });
    expect(without.ok).toBe(true);
    // the tree has the file and the config forgot to declare the replica: the config is the truth, the file is stale
    const stale = await standardRun({
      dir: tree([HQ]),
      loadDefinition: async () => def(),
    });
    expect(stale.rendered).toEqual({ total: 1, matching: 1 });
  });

  it("a config whose replicas changed makes the tree out of date, with the fix named", async () => {
    const report = await standardRun({
      dir: tree([HQ]),
      loadDefinition: async () => def([HQ, PARTNER]),
    });
    const stale = report.findings.filter((f) => f.rule === "rendered-file");
    expect(stale.map((f) => f.path)).toEqual([WORKFLOW]);
    expect(report.ok).toBe(false);
  });
});
