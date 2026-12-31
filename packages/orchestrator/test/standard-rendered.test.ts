import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { app as defineApp } from "../src/app/app.ts";
import { REPLICA } from "../src/replica/replica.ts";
import { checkStandard } from "../src/standard/check.ts";
import { loadStandard, standardSearchDirs } from "../src/standard/load.ts";
import { checkWorkflows } from "../src/standard/workflow-rules.ts";
import {
  activeRendered,
  renderEntry,
  resolveValues,
  templateDigest,
} from "../src/standard/render.ts";
import { initStandard } from "../src/standard/init.ts";
import {
  checkStandardRemote,
  extractStandardDeclaration,
  parseTree,
} from "../src/standard/remote.ts";
import { standardSync } from "../src/standard/sync.ts";

/**
 * The `rendered` tier: a set's templates filled with the repository's values, checked byte for
 * byte, with a path the repository can take over. Real folders in a temp dir.
 */
const COMMIT = "a".repeat(40);

function put(dir: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

/** A set that extends the engine's `repo` and renders three files. */
function house(extra: Record<string, unknown> = {}): string {
  const dir = tempDir("standard-set-");
  put(dir, {
    "house.json": JSON.stringify({
      id: "house",
      extends: "repo",
      version: 3,
      rendered: [
        {
          path: ".github/workflows/ci.yml",
          template: "house/ci.yml.tpl",
          why: "the pipeline",
        },
        {
          path: "scripts/run.sh",
          template: "house/run.sh.tpl",
          why: "a script",
        },
        {
          path: "conf.json",
          template: "house/conf.json.tpl",
          why: "no comments",
        },
      ],
      values: {
        stage: {
          type: "enum",
          options: ["staging", "production"],
          default: "staging",
          why: "the stage",
        },
        buildCommand: {
          type: "string",
          default: "pnpm run build",
          why: "what builds",
        },
        engineRef: { type: "commit", why: "the engine commit" },
      },
      secretsAllowed: ["REPLICATOR_STATE_TOKEN"],
      ...extra,
    }),
    "house/ci.yml.tpl":
      "name: CI\non: push\njobs:\n  ci:\n    steps:\n      - run: %%buildCommand%%\n      - run: echo %%stage%% %%engineRef%% %%name%%\n",
    "house/run.sh.tpl": "#!/usr/bin/env bash\necho %%stage%%\n",
    "house/conf.json.tpl": '{ "stage": "%%stage%%" }\n',
  });
  return dir;
}

function load(set: string) {
  return loadStandard("house", standardSearchDirs([set]));
}

describe("the schema of a set that renders files", () => {
  it("merges rendered entries, values, secrets and conventions over the base", () => {
    const std = load(house({ conventions: { productionBranch: "trunk" } }));
    assert.deepEqual(
      std.rendered.map((r) => r.path),
      [
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yml",
        ".github/workflows/infra.yml",
        ".github/workflows/drift.yml",
        ".github/workflows/previews.yml",
        ".github/workflows/images.yml",
        ".github/workflows/replicas.yml",
        ".github/workflows/npm.yml",
        "scripts/run.sh",
        "conf.json",
      ],
    );
    // The base's values (the pipelines') stay; the set's own are laid over the same names.
    assert.deepEqual(
      ["engineRef", "stage", "buildCommand", "deploy"].filter(
        (x) => !Object.keys(std.values).includes(x),
      ),
      [],
    );
    // A set's names join the base's (the engine's own secrets), never replace them.
    assert.deepEqual(
      ["REPLICATOR_STATE_TOKEN", "FACTORY_GITHUB_TOKEN"].filter(
        (x) => !std.secretsAllowed.includes(x),
      ),
      [],
    );
    // A key the set states replaces the base's; the others keep the engine's defaults.
    assert.equal(std.conventions.productionBranch, "trunk");
    assert.ok(std.conventions.protectedTypes.length > 0);
  });

  it("a layer on top replaces an entry by path and a value by name", () => {
    const base = house();
    put(base, {
      "mine.json": JSON.stringify({
        id: "mine",
        extends: "house",
        version: 1,
        rendered: [
          {
            path: "conf.json",
            template: "mine/conf.json.tpl",
            why: "mine instead",
          },
        ],
        values: {
          stage: { type: "string", default: "preview", why: "my stage" },
        },
      }),
      "mine/conf.json.tpl": '{ "mine": "%%stage%%" }\n',
    });
    const std = loadStandard("mine", standardSearchDirs([base]));
    assert.equal(std.rendered.length, 10);
    assert.equal(
      std.rendered.find((r) => r.path === "conf.json")?.why,
      "mine instead",
    );
    assert.equal(std.values.stage?.default, "preview");
    const out = renderEntry(
      std,
      std.rendered.find((r) => r.path === "conf.json")!,
      { stage: "x" },
    );
    assert.equal(out.text, '{ "mine": "x" }\n');
  });

  for (const [name, values] of [
    ["an enum without options", { stage: { type: "enum", why: "x" } }],
    [
      "a default that is not one of the options",
      { stage: { type: "enum", options: ["a"], default: "b", why: "x" } },
    ],
    [
      "a commit default that is not a commit",
      { ref: { type: "commit", default: "main", why: "x" } },
    ],
    [
      "a boolean with a string default",
      { flag: { type: "boolean", default: "yes", why: "x" } },
    ],
    ["a value name with a digit", { a1: { type: "string", why: "x" } }],
  ] as const)
    it(`refuses ${name}`, () => {
      assert.throws(() => load(house({ values })), { message: /invalid/ });
    });
});

describe("resolving the values", () => {
  const std = load(house());

  it("takes the set's defaults, then what the repository declares", () => {
    const r = resolveValues(std, {
      dir: "/x/My_App",
      declared: { stage: "production", engineRef: COMMIT },
    });
    assert.deepEqual(r.problems, []);
    assertParts(r.values, {
      stage: "production",
      buildCommand: "pnpm run build",
      engineRef: COMMIT,
      name: "my-app",
    });
  });

  it("names a value that is unknown, of the wrong type, or not set", () => {
    const r = resolveValues(std, {
      dir: "/x/app",
      declared: { stage: "prod", nope: "x", buildCommand: true },
    });
    const text = r.problems.map((p) => p.message).join("\n");
    assert.ok(text.includes("`standard.values.nope` is not a value"), text);
    assert.ok(
      text.includes("`stage` must be one of staging, production"),
      text,
    );
    assert.ok(text.includes("`buildCommand` must be a string"), text);
    assert.ok(text.includes("`engineRef` is not set"), text);
  });

  it("renders a commit nobody set as the placeholder only when asked to", () => {
    const strict = resolveValues(std, { dir: "/x/app" });
    assert.deepEqual(
      strict.problems.map((p) => p.name),
      ["engineRef"],
    );
    const lenient = resolveValues(std, { dir: "/x/app", lenient: true });
    assert.deepEqual(lenient.problems, []);
    assert.equal(lenient.values.engineRef, "REPLACE_WITH_RELEASE_SHA");
  });
});

describe("rendering a file", () => {
  const std = load(house());
  const values = {
    stage: "staging",
    buildCommand: "make",
    engineRef: COMMIT,
    name: "app",
  };
  const entry = (p: string) => std.rendered.find((r) => r.path === p)!;

  it("heads a file that has comments with the set, its version and the template's digest", () => {
    const out = renderEntry(std, entry(".github/workflows/ci.yml"), values);
    const source = fs.readFileSync(
      path.join(std.dir, "house/ci.yml.tpl"),
      "utf8",
    );
    assert.equal(
      out.text.split("\n")[0],
      `# orchestrator standard house@3, template ci.yml.tpl ${templateDigest(source)}`,
    );
    assert.ok(out.text.includes("- run: make"), out.text);
    assert.ok(out.text.includes(`echo staging ${COMMIT} app`), out.text);
  });

  it("keeps a script's shebang first and gives a format with no comments no header", () => {
    const sh = renderEntry(std, entry("scripts/run.sh"), values).text;
    assert.equal(sh.split("\n")[0], "#!/usr/bin/env bash");
    assert.match(sh.split("\n")[1]!, /^# orchestrator standard house@3/);
    assert.equal(
      renderEntry(std, entry("conf.json"), values).text,
      '{ "stage": "staging" }\n',
    );
  });

  it("is the same bytes for the same input, and a changed template changes the header", () => {
    const a = renderEntry(std, entry("scripts/run.sh"), values).text;
    assert.equal(renderEntry(std, entry("scripts/run.sh"), values).text, a);
    assert.notEqual(templateDigest("a"), templateDigest("b"));
  });
});

describe("standard sync renders the tier", () => {
  const declared = { engineRef: COMMIT };

  it("creates the files, does nothing the second time, and renders again when a value changes", () => {
    const set = house();
    const std = load(set);
    const dir = tempDir("repo-");
    const first = standardSync({
      dir,
      standard: std,
      values: declared,
      write: true,
    });
    assert.deepEqual(
      [".github/workflows/ci.yml", "scripts/run.sh", "conf.json"].filter(
        (x) => !first.created.includes(x),
      ),
      [],
    );
    assert.equal(
      fs.readFileSync(path.join(dir, "conf.json"), "utf8"),
      '{ "stage": "staging" }\n',
    );
    const again = standardSync({
      dir,
      standard: std,
      values: declared,
      write: true,
    });
    assert.ok(!again.created.includes("conf.json"));
    assert.deepEqual(again.refreshed, []);
    const moved = standardSync({
      dir,
      standard: std,
      values: { ...declared, stage: "production" },
      write: true,
    });
    assert.deepEqual(
      ["conf.json", ".github/workflows/ci.yml"].filter(
        (x) => !moved.refreshed.includes(x),
      ),
      [],
    );
    assert.ok(
      fs
        .readFileSync(path.join(dir, "conf.json"), "utf8")
        .includes("production"),
    );
  });

  it("without `write` says what it would do and writes nothing", () => {
    const dir = tempDir("repo-");
    const r = standardSync({
      dir,
      standard: load(house()),
      values: declared,
      write: false,
    });
    assert.ok(r.created.includes("conf.json"));
    assert.equal(fs.existsSync(path.join(dir, "conf.json")), false);
  });

  it("never writes a path the repository owns, and says what is left to pin when the commit is unset", () => {
    const dir = tempDir("repo-");
    put(dir, { "conf.json": '{ "mine": true }\n' });
    const r = standardSync({
      dir,
      standard: load(house()),
      own: [{ path: "conf.json", reason: "ours" }],
      write: true,
    });
    assert.ok(r.kept.includes("conf.json"));
    assert.equal(
      fs.readFileSync(path.join(dir, "conf.json"), "utf8"),
      '{ "mine": true }\n',
    );
    assert.ok(r.next.join("\n").includes("standard.values.engineRef"));
  });

  it("refuses a value the set does not declare", () => {
    assert.throws(
      () =>
        standardSync({
          dir: tempDir("repo-"),
          standard: load(house()),
          values: { ...declared, nope: "x" },
          write: true,
        }),
      { message: /not a value of the house standard/ },
    );
  });
});

describe("standard check holds a rendered file to its render", () => {
  const std = load(house());
  const declared = { engineRef: COMMIT };
  const rendered = (opts: Parameters<typeof checkStandard>[0]) =>
    checkStandard(opts).findings.filter(
      (f) => f.rule === "rendered-file" || f.rule === "stale-own",
    );

  function synced(): string {
    const dir = tempDir("repo-");
    standardSync({ dir, standard: std, values: declared, write: true });
    return dir;
  }

  it("passes a tree that was just rendered", () => {
    assert.deepEqual(
      rendered({ dir: synced(), standard: std, values: declared }),
      [],
    );
  });

  it("says where a hand edit differs, and how to fix it", () => {
    const dir = synced();
    const file = path.join(dir, "conf.json");
    fs.writeFileSync(file, '{ "stage": "hand" }\n');
    const [f] = rendered({ dir, standard: std, values: declared });
    assertParts(f, {
      rule: "rendered-file",
      path: "conf.json",
      severity: "error",
    });
    assert.ok(
      f!.message.includes('line 1: expected `{ "stage": "staging" }`'),
      f!.message,
    );
    assert.ok(f!.fix.includes("standard.own"), f!.fix);
  });

  it("flags a missing file and a value change that was not rendered", () => {
    const dir = synced();
    fs.rmSync(path.join(dir, "scripts/run.sh"));
    assert.deepEqual(
      rendered({ dir, standard: std, values: declared }).map((f) => f.path),
      ["scripts/run.sh"],
    );
    const dir2 = synced();
    const moved = rendered({
      dir: dir2,
      standard: std,
      values: { ...declared, stage: "production" },
    });
    assert.deepEqual(moved.map((f) => f.path).sort(), [
      ".github/workflows/ci.yml",
      "conf.json",
      "scripts/run.sh",
    ]);
  });

  it("reports a value that is not set once, at the config, and compares no file", () => {
    const dir = synced();
    fs.writeFileSync(path.join(dir, "conf.json"), "hand\n");
    const found = rendered({ dir, standard: std });
    assert.equal(found.length, 1);
    assertParts(found[0], { path: "orchestrator.config.ts" });
    assert.ok(found[0]!.message.includes("`engineRef` is not set"));
  });

  it("a path the repository owns is not compared, and the finding goes quiet", () => {
    const dir = synced();
    fs.writeFileSync(path.join(dir, "conf.json"), "hand\n");
    assert.deepEqual(
      rendered({
        dir,
        standard: std,
        values: declared,
        own: [{ path: "conf.json", reason: "ours" }],
      }),
      [],
    );
  });

  it("an own entry that names no file of the set, or whose file is its render again, is stale", () => {
    const dir = synced();
    const found = rendered({
      dir,
      standard: std,
      values: declared,
      own: [
        { path: "conf.json", reason: "ours" },
        { path: "nothing.txt", reason: "never rendered" },
      ],
    });
    assert.deepEqual(found.map((f) => `${f.rule}:${f.path}`).sort(), [
      "stale-own:conf.json",
      "stale-own:nothing.txt",
    ]);
    assert.equal(
      found.every((f) => f.severity === "warn"),
      true,
    );
  });

  it("a standard that renders nothing checks nothing here", () => {
    const dir = tempDir("repo-");
    assert.deepEqual(
      rendered({ dir, standard: { ...loadStandard("repo"), rendered: [] } }),
      [],
    );
  });
});

describe("the declaration", () => {
  const base = { name: "app", stages: { production: {} } };

  it("accepts values and an own list with reasons", () => {
    assert.doesNotThrow(() =>
      defineApp({
        ...base,
        standard: {
          profile: "house",
          values: { stage: "production", flag: true },
          own: [{ path: "conf.json", reason: "ours" }],
        },
        run() {},
      }),
    );
  });

  it("refuses an own entry without a reason and a value that is neither a string nor a flag", () => {
    assert.throws(
      () =>
        defineApp({
          ...base,
          standard: {
            profile: "house",
            own: [{ path: "conf.json", reason: " " }],
          },
          run() {},
        }),
      { message: /needs a reason/ },
    );
    assert.throws(
      () =>
        defineApp({
          ...base,
          standard: {
            profile: "house",
            values: { stage: 3 as unknown as string },
          },
          run() {},
        }),
      { message: /must be a string or a boolean/ },
    );
  });
});

describe("init skeletons are the set's data", () => {
  it("a set that lists a skeleton replaces the engine's, and the others stay the engine's", () => {
    const set = house({
      init: { "orchestrator.config.standard.ts.tpl": "house/config.ts.tpl" },
    });
    fs.writeFileSync(
      path.join(set, "house", "config.ts.tpl"),
      '// house skeleton for %%name%%\nexport default { standard: "%%standardProfile%%" };\n',
    );
    const dir = tempDir("init-house-");
    const r = initStandard({ dir, name: "demo", ref: COMMIT }, load(set));
    assert.equal(r.ok, true);
    const config = fs.readFileSync(
      path.join(dir, "orchestrator.config.ts"),
      "utf8",
    );
    assert.ok(config.includes("// house skeleton for demo"), config);
    assert.ok(config.includes('standard: "house"'), config);
    // The engine's own skeleton of another name is still in use.
    assert.ok(
      fs
        .readFileSync(path.join(dir, ".devcontainer/devcontainer.json"), "utf8")
        .includes("orchestrator"),
    );
  });

  it("the engine's set carries the five skeletons init starts from", () => {
    const std = loadStandard("repo");
    assert.deepEqual(Object.keys(std.init).sort(), [
      "orchestrator.config.site-and-worker.ts.tpl",
      "orchestrator.config.standard.ts.tpl",
      "orchestrator.config.static.ts.tpl",
      "orchestrator.config.ts.tpl",
      "orchestrator.config.worker.ts.tpl",
    ]);
  });
});

describe("a repository read through the host's API", () => {
  const CONFIG = `export default orchestrator.app({
  name: "demo",
  standard: {
    profile: "house",
    values: { stage: "production", engineRef: "${COMMIT}", flag: true },
    own: [{ path: "scripts/run.sh", reason: "this one runs on the build host" }],
  },
});`;

  it("reads values and own out of the config's text", () => {
    assert.deepEqual(extractStandardDeclaration(CONFIG), {
      profile: "house",
      values: { stage: "production", engineRef: COMMIT, flag: true },
      own: [
        { path: "scripts/run.sh", reason: "this one runs on the build host" },
      ],
    });
    assert.deepEqual(
      extractStandardDeclaration(
        'x({ standard: { profile: "h", own: [{ path: "a" }] } })',
      ),
      { error: "an `own` entry's `path` or `reason` is not a string" },
    );
  });

  it("counts the rendered files that match, lists own, and judges a stale one from the listing", async () => {
    const std = load(house());
    const values = { engineRef: COMMIT };
    const have = new Map<string, string>();
    const resolved = resolveValues(std, { dir: "/x/demo", declared: values });
    for (const e of std.rendered)
      have.set(e.path, renderEntry(std, e, resolved.values).text);
    const tree = (texts: Map<string, string>) =>
      parseTree(
        JSON.stringify({
          tree: [...texts.keys()].map((p) => ({ path: p, type: "blob" })),
        }),
      );
    const check = (texts: Map<string, string>, extra = {}) =>
      checkStandardRemote({
        tree: tree(texts),
        standard: std,
        values,
        name: "demo",
        read: async (p) => texts.get(p),
        ...extra,
      });
    const clean = await check(have);
    assert.deepEqual(clean.rendered, { total: 3, matching: 3 });
    assert.deepEqual(
      clean.findings.filter((f) => f.rule === "rendered-file"),
      [],
    );

    const edited = new Map(have).set("conf.json", '{ "stage": "other" }\n');
    const stale = await check(edited);
    assert.deepEqual(stale.rendered, { total: 3, matching: 2 });
    assert.deepEqual(
      stale.findings
        .filter((f) => f.rule === "rendered-file")
        .map((f) => f.path),
      ["conf.json"],
    );

    const own = await check(edited, {
      own: [{ path: "conf.json", reason: "kept by hand" }],
    });
    assert.deepEqual(own.own, [{ path: "conf.json", reason: "kept by hand" }]);
    assert.deepEqual(
      own.findings.filter((f) => f.rule === "rendered-file"),
      [],
    );

    // A file the host would not give is neither missing nor stale.
    const unread = await check(have, {
      read: async (p: string) => (p === "conf.json" ? undefined : have.get(p)),
    });
    assert.deepEqual(
      unread.findings.filter((f) => f.rule === "rendered-file"),
      [],
    );
  });
});

describe("the engine's pipeline templates", () => {
  const repo = loadStandard("repo");
  const FULL = {
    engineRef: COMMIT,
    deploy: true,
    stateAccount: "5".repeat(32),
    buildCommand: "pnpm run build",
    workersCommand: "pnpm run workers",
    runtimeCommand: "pnpm run runtime",
    smokeCommand: "pnpm run smoke",
    hostApp: "acme-host",
    hostStage: "dev",
    hostAccount: "6".repeat(32),
  };

  /** Every rendered file of the set under `declared`, written to a folder. */
  function renderAll(declared: Record<string, string | boolean>): {
    dir: string;
    paths: string[];
  } {
    const dir = tempDir("pipelines-");
    const { values, problems } = resolveValues(repo, { dir, declared });
    assert.deepEqual(problems, []);
    const paths: string[] = [];
    for (const e of activeRendered(repo, values)) {
      put(dir, { [e.path]: renderEntry(repo, e, values).text });
      paths.push(e.path);
    }
    return { dir, paths };
  }

  it("a repository that only checks renders ci.yml alone; one that deploys renders three files", () => {
    assert.deepEqual(renderAll({ engineRef: COMMIT }).paths, [
      ".github/workflows/ci.yml",
    ]);
    assert.deepEqual(renderAll({ engineRef: COMMIT, deploy: true }).paths, [
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/infra.yml",
    ]);
  });

  it("the CI runs on a push by itself only where no release workflow calls it (never twice for one commit)", () => {
    const on = (declared: Record<string, string | boolean>) => {
      const { dir } = renderAll(declared);
      return (
        parseYaml(
          fs.readFileSync(path.join(dir, ".github/workflows/ci.yml"), "utf8"),
        ) as { on: Record<string, unknown> }
      ).on;
    };
    assert.deepEqual(Object.keys(on({ engineRef: COMMIT })), [
      "push",
      "pull_request",
      "workflow_dispatch",
      "workflow_call",
    ]);
    const withRelease = on({ engineRef: COMMIT, deploy: true });
    assert.deepEqual(Object.keys(withRelease), [
      "pull_request",
      "workflow_dispatch",
      "workflow_call",
    ]);
    const { dir } = renderAll({ engineRef: COMMIT, deploy: true });
    const release = parseYaml(
      fs.readFileSync(path.join(dir, ".github/workflows/deploy.yml"), "utf8"),
    ) as {
      on: Record<string, unknown>;
      jobs: Record<string, { uses?: string }>;
    };
    assert.ok(Object.keys(release.on).includes("push"));
    assert.equal(
      Object.values(release.jobs).some(
        (j) => j.uses === "./.github/workflows/ci.yml",
      ),
      true,
    );
  });

  describe("a release on a timer (`deployCron`)", () => {
    interface Deploy {
      on: { push?: unknown; schedule?: unknown; workflow_dispatch: unknown };
      jobs: Record<
        string,
        { needs?: string; if?: string; steps: { id?: string; run?: string }[] }
      >;
    }
    const deploy = (declared: Record<string, string | boolean>) =>
      parseYaml(
        fs.readFileSync(
          path.join(
            renderAll({ engineRef: COMMIT, deploy: true, ...declared }).dir,
            ".github/workflows/deploy.yml",
          ),
          "utf8",
        ),
      ) as Deploy;

    it("is off by default: a push releases and no job decides whether it is due", () => {
      const doc = deploy({});
      assert.deepEqual(doc.on.push, { branches: ["main"] });
      assert.equal(doc.on.schedule, undefined);
      assert.deepEqual(Object.keys(doc.jobs), ["ci", "release"]);
      assert.equal(doc.jobs.ci!.needs, undefined);
    });

    it("replaces the push, and the CI (so the release) waits for the verdict", () => {
      const doc = deploy({ deployCron: "23 */2 * * *" });
      assert.equal(doc.on.push, undefined);
      assert.deepEqual(doc.on.schedule, [{ cron: "23 */2 * * *" }]);
      assert.ok("workflow_dispatch" in doc.on);
      assertParts(doc.jobs.ci, {
        needs: "due",
        if: "needs.due.outputs.due == 'true'",
      });
      assertParts(doc.jobs.release, {
        needs: "ci",
        if: "needs.ci.result == 'success'",
      });
    });

    /** The rendered step itself, run with a `gh` that prints what the API would (or fails). */
    function verdict(event: string, ref: string, gh: string) {
      const script = deploy({
        deployCron: "23 */2 * * *",
      }).jobs.due!.steps.find((x) => x.id === "due")!.run!;
      const dir = tempDir("due-");
      put(dir, { "bin/gh": `#!/usr/bin/env bash\n${gh}\n`, out: "" });
      fs.chmodSync(path.join(dir, "bin/gh"), 0o755);
      const r = spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: {
          PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          GITHUB_REF_NAME: path.basename(ref),
          GITHUB_REPOSITORY: "acme/app",
          GITHUB_SHA: COMMIT,
          GITHUB_OUTPUT: path.join(dir, "out"),
          GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
        },
      });
      return {
        status: r.status,
        stdout: r.stdout,
        out: fs.readFileSync(path.join(dir, "out"), "utf8").trim(),
      };
    }

    for (const [_, event, gh, out] of [
      ["a new commit", "schedule", "echo 0", "due=true"],
      ["a commit a timed run took", "schedule", "echo 1", "due=false"],
      ["an API that does not answer", "schedule", "exit 1", "due=true"],
      ["a dispatch, always", "workflow_dispatch", "echo 1", "due=true"],
    ] as [string, string, string, string][])
      it(`${_}`, () => {
        assertParts(verdict(event, "refs/heads/main", gh), {
          status: 0,
          out,
        });
      });

    it("asks for the timed runs of this very commit", () => {
      const r = verdict(
        "schedule",
        "refs/heads/main",
        `case "$2" in *event=schedule*head_sha=${COMMIT}*) echo 1 ;; *) echo 0 ;; esac`,
      );
      assert.equal(r.out, "due=false");
    });

    it("fails, and says why, where the default branch is not the production branch", () => {
      const r = verdict("schedule", "refs/heads/develop", "echo 0");
      assertParts(r, { status: 1, out: "" });
      assert.ok(r.stdout.includes("default branch"), r.stdout);
    });
  });

  for (const [_, declared] of [
    ["the defaults", { engineRef: COMMIT, deploy: true }],
    [
      "a timer",
      { engineRef: COMMIT, deploy: true, deployCron: "23 */2 * * *" },
    ],
    ["every optional value set", FULL],
  ] as const)
    it(`${_}: each file is YAML and passes every workflow rule`, () => {
      const { dir, paths } = renderAll(declared);
      for (const p of paths) {
        const doc = parseYaml(fs.readFileSync(path.join(dir, p), "utf8")) as {
          jobs: Record<string, unknown>;
        };
        assert.ok(Object.keys(doc.jobs).length > 0);
      }
      assert.deepEqual(checkWorkflows(dir, repo.secretsAllowed), []);
    });

  it("an optional step is there only when its value is set, and the engine is pinned in every file", () => {
    const bare = fs.readFileSync(
      path.join(
        renderAll({ engineRef: COMMIT, deploy: true }).dir,
        ".github/workflows/deploy.yml",
      ),
      "utf8",
    );
    for (const step of [
      "Build",
      "Workers",
      "Runtime",
      "Smoke",
      "Mint the engine",
    ])
      assert.ok(!bare.includes(`name: ${step}`), bare);
    const full = renderAll(FULL);
    const text = fs.readFileSync(
      path.join(full.dir, ".github/workflows/deploy.yml"),
      "utf8",
    );
    for (const step of [
      "Build",
      "Workers",
      "Runtime",
      "Smoke",
      "Mint the engine",
    ])
      assert.ok(text.includes(`name: ${step}`), text);
    assert.ok(text.includes("host-app: acme-host"), text);
    for (const p of full.paths)
      assert.ok(
        fs
          .readFileSync(path.join(full.dir, p), "utf8")
          .match(/ref: [0-9a-f]{40}/g)
          ?.includes(`ref: ${COMMIT}`),
      );
  });

  it("an environment puts every job that holds the state token in it, and only those", () => {
    const read = (declared: Record<string, string | boolean>, file: string) => {
      const out = renderAll(declared);
      return parseYaml(fs.readFileSync(path.join(out.dir, file), "utf8")) as {
        jobs: Record<string, { environment?: string }>;
      };
    };
    const all = {
      engineRef: COMMIT,
      deploy: true,
      drift: true,
      previews: true,
    };
    for (const file of [
      ".github/workflows/deploy.yml",
      ".github/workflows/infra.yml",
      ".github/workflows/drift.yml",
      ".github/workflows/previews.yml",
    ]) {
      const none = Object.values(read(all, file).jobs);
      assert.deepEqual(
        none.map((j) => j.environment),
        none.map(() => undefined),
      );
      const jobs = read({ ...all, environment: "release" }, file).jobs;
      const holders = Object.entries(jobs).filter(([, j]) => j.environment);
      assert.deepEqual(
        holders.map(([n]) => n),
        file.endsWith("deploy.yml") ? ["release"] : [Object.keys(jobs)[0]],
      );
      assert.equal(holders[0]![1].environment, "release");
    }
    // The CI of a pull request never enters an environment.
    const ci = read(
      { ...all, environment: "release" },
      ".github/workflows/ci.yml",
    );
    assert.deepEqual(
      Object.values(ci.jobs).map((j) => j.environment),
      [undefined],
    );
  });

  it("an environment name is one GitHub accepts and YAML takes as a word", () => {
    for (const bad of ["a: b", "x\ny", "-lead", "'q'", "a".repeat(256)])
      assert.deepEqual(
        resolveValues(repo, {
          dir: "/x/app",
          declared: { engineRef: COMMIT, environment: bad },
        }).problems.map((p) => p.name),
        ["environment"],
      );
    assert.deepEqual(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: COMMIT, environment: "production release" },
      }).problems,
      [],
    );
  });

  it("the CI mints the engine's read token only outside a pull request, and not at all with the token kept in an environment", () => {
    const steps = (declared: Record<string, string | boolean>) => {
      const out = renderAll(declared);
      const doc = parseYaml(
        fs.readFileSync(path.join(out.dir, ".github/workflows/ci.yml"), "utf8"),
      ) as { jobs: Record<string, { steps: { id?: string; if?: string }[] }> };
      return Object.values(doc.jobs).flatMap((j) => j.steps);
    };
    const mint = steps(FULL).find((x) => x.id === "engine_app");
    assert.equal(mint?.if, "github.event_name != 'pull_request'");
    assert.equal(
      steps({ ...FULL, environment: "release" }).some(
        (x) => x.id === "engine_app",
      ),
      false,
    );
    // The release still mints it: its job is in the environment that holds the token.
    assert.ok(
      fs
        .readFileSync(
          path.join(
            renderAll({ ...FULL, environment: "release" }).dir,
            ".github/workflows/deploy.yml",
          ),
          "utf8",
        )
        .includes("id: engine_app"),
    );
  });

  it("a repository that is the engine checks out the repository the workflow runs in, never the upstream", () => {
    const { dir, paths } = renderAll({
      engineSelf: true,
      deploy: true,
      drift: true,
      previews: true,
    });
    assert.equal(paths.length, 5);
    for (const p of paths) {
      const text = fs.readFileSync(path.join(dir, p), "utf8");
      assert.ok(text.includes("repository: ${{ github.repository }}"), text);
      assert.ok(text.includes("ref: ${{ github.sha }}"), text);
      assert.ok(!text.includes(REPLICA.engineRepository), text);
    }
  });

  it("a repository that pins the engine checks out the engine's repository at the pin", () => {
    const { dir, paths } = renderAll({ engineRef: COMMIT, deploy: true });
    for (const p of paths)
      assert.ok(
        fs
          .readFileSync(path.join(dir, p), "utf8")
          .includes(
            `repository: ${REPLICA.engineRepository}\n          ref: ${COMMIT}`,
          ),
      );
  });

  it("without a host app no file reads a step that is not there, and no file has a doubled blank line", () => {
    const { dir, paths } = renderAll({
      engineSelf: true,
      deploy: true,
      drift: true,
      previews: true,
      buildCommand: "pnpm run build",
    });
    for (const p of paths) {
      const text = fs.readFileSync(path.join(dir, p), "utf8");
      assert.ok(!text.includes("engine_app"), text);
      // Where the host app's step would have been: one blank line between the two checkouts.
      const between = text.slice(
        text.indexOf("Check out the caller"),
        text.indexOf("Check out the engine at the pinned commit"),
      );
      assert.doesNotMatch(between, /\n\n\n/);
    }
  });

  it("with a host app the engine's read token is the one it mints, in every file", () => {
    const { dir, paths } = renderAll({
      ...FULL,
      drift: true,
      previews: true,
    });
    for (const p of paths) {
      const text = fs.readFileSync(path.join(dir, p), "utf8");
      assert.ok(text.includes("id: engine_app"), text);
      assert.ok(
        text.includes(
          "token: ${{ secrets.FACTORY_GITHUB_TOKEN || steps.engine_app.outputs.token || github.token }}",
        ),
        text,
      );
    }
  });

  it("the production branch is the set's convention", () => {
    const set = {
      ...repo,
      conventions: { ...repo.conventions, productionBranch: "trunk" },
    };
    const { values } = resolveValues(set, {
      dir: "/x/app",
      declared: { engineRef: COMMIT },
    });
    assert.ok(
      renderEntry(set, set.rendered[0]!, values).text.includes(
        "branches: [trunk]",
      ),
    );
  });

  it("the scheduled checks are opt-in: drift.yml and previews.yml render only when their switch is on", () => {
    const paths = (declared: Record<string, string | boolean>) =>
      renderAll({ engineRef: COMMIT, ...declared }).paths;
    assert.deepEqual(paths({ drift: true }), [
      ".github/workflows/ci.yml",
      ".github/workflows/drift.yml",
    ]);
    assert.deepEqual(paths({ previews: true }), [
      ".github/workflows/ci.yml",
      ".github/workflows/previews.yml",
    ]);
    assert.deepEqual(paths({ deploy: true, drift: true, previews: true }), [
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/infra.yml",
      ".github/workflows/drift.yml",
      ".github/workflows/previews.yml",
    ]);
  });

  for (const [_, declared] of [
    ["the defaults", { engineRef: COMMIT, drift: true, previews: true }],
    [
      "every optional value set",
      {
        ...FULL,
        drift: true,
        driftStages: "staging,production",
        driftCron: "5 3 * * 2",
        previews: true,
        previewsCron: "17 4 * * *",
        previewsRemove: true,
      },
    ],
  ] as const)
    it(`${_}: drift.yml and previews.yml are YAML, run only the engine's actions and pass every workflow rule`, () => {
      const { dir } = renderAll(declared);
      const read = (f: string) =>
        parseYaml(
          fs.readFileSync(path.join(dir, ".github/workflows", f), "utf8"),
        ) as {
          on: Record<string, unknown>;
          jobs: Record<
            string,
            {
              if: string;
              steps: {
                name?: string;
                uses?: string;
                run?: string;
                with?: object;
              }[];
            }
          >;
        };
      for (const [file, action] of [
        ["drift.yml", "drift"],
        ["previews.yml", "previews"],
      ] as const) {
        const doc = read(file);
        const job = Object.values(doc.jobs)[0]!;
        // from the default branch only, and a file that runs no script of its own
        assert.equal(
          job.if,
          "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
        );
        assert.equal(
          job.steps.every((s) => s.run === undefined),
          true,
        );
        assert.equal(
          job.steps.at(-1)!.uses,
          `./.factory/.github/actions/${action}`,
        );
        assert.ok(!Object.keys(doc.on).includes("pull_request"));
      }
      assert.deepEqual(checkWorkflows(dir, repo.secretsAllowed), []);
    });

  it("the schedule is there only when its cron is set, and the removal is off unless it is turned on", () => {
    const on = (declared: Record<string, string | boolean>, file: string) => {
      const { dir } = renderAll({ engineRef: COMMIT, ...declared });
      const text = fs.readFileSync(
        path.join(dir, ".github/workflows", file),
        "utf8",
      );
      return {
        text,
        doc: parseYaml(text) as {
          on: {
            schedule?: { cron: string }[];
            workflow_dispatch: { inputs: Record<string, { default: string }> };
          };
        },
      };
    };
    // drift: weekly by default, by hand only with an empty cron
    assert.deepEqual(on({ drift: true }, "drift.yml").doc.on.schedule, [
      { cron: "27 5 * * 1" },
    ]);
    assert.equal(
      on({ drift: true, driftStages: "staging,production" }, "drift.yml").doc.on
        .workflow_dispatch.inputs.stages!.default,
      "staging,production",
    );
    assert.equal(
      on({ drift: true, driftCron: "" }, "drift.yml").doc.on.schedule,
      undefined,
    );
    // previews: by hand by default, and only a listing
    const bare = on({ previews: true }, "previews.yml");
    assert.equal(bare.doc.on.schedule, undefined);
    assert.equal(bare.doc.on.workflow_dispatch.inputs.remove!.default, "false");
    assert.ok(
      bare.text.includes("remove: ${{ inputs.remove || 'false' }}"),
      bare.text,
    );
    const timed = on(
      { previews: true, previewsCron: "17 4 * * *", previewsRemove: true },
      "previews.yml",
    );
    assert.deepEqual(timed.doc.on.schedule, [{ cron: "17 4 * * *" }]);
    assert.ok(
      timed.text.includes("remove: ${{ inputs.remove || 'true' }}"),
      timed.text,
    );
  });

  describe("npm.yml, the command on the registry", () => {
    const published = {
      engineRef: COMMIT,
      publish: true,
      publishPackage: "@acme/tool",
      publishDir: "packages/cli",
    };
    const read = (declared: Record<string, string | boolean>) => {
      const { dir, paths } = renderAll(declared);
      const text = fs.readFileSync(
        path.join(dir, ".github/workflows/npm.yml"),
        "utf8",
      );
      return {
        dir,
        paths,
        text,
        doc: parseYaml(text) as {
          on: { workflow_dispatch: { inputs: Record<string, unknown> } };
          concurrency: { group: string };
          jobs: Record<
            string,
            {
              if: string;
              environment: string;
              permissions: Record<string, string>;
              steps: {
                name?: string;
                uses?: string;
                run?: string;
                with?: Record<string, string>;
              }[];
            }
          >;
        },
      };
    };

    it("renders only when `publish` is on", () => {
      assert.ok(
        !renderAll({ engineRef: COMMIT }).paths.includes(
          ".github/workflows/npm.yml",
        ),
      );
      assert.deepEqual(renderAll(published).paths, [
        ".github/workflows/ci.yml",
        ".github/workflows/npm.yml",
      ]);
    });

    it("a package of this tree is built by the root scripts named and published as the manifest says: no tag, no copy", () => {
      const { doc, dir, text } = read({
        ...published,
        publishCommands: "cli:check",
      });
      assert.deepEqual(Object.keys(doc.on.workflow_dispatch.inputs), [
        "dry_run",
        "run_key",
      ]);
      assert.equal(doc.concurrency.group, "npm-${{ github.repository }}");
      const job = doc.jobs.publish!;
      const got = job.steps.map((x) => x.uses ?? "");
      assert.equal(got.length, 5);
      assert.ok(got[0]!.includes("actions/checkout@"), got[0]!);
      assert.ok(got[1]!.includes("actions/checkout@"), got[1]!);
      assert.equal(got[2]!, "./.factory/.github/actions/setup-orchestrator");
      assert.equal(got[3]!, "./.factory/.github/actions/ci");
      assert.equal(got[4]!, "./.factory/.github/actions/npm-publish");
      assertParts(job.steps[3]!.with, {
        standard: "false",
        commands: "cli:check",
      });
      assert.deepEqual(job.steps.at(-1)!.with, {
        dir: "packages/cli",
        "dry-run": "${{ inputs.dry_run }}",
      });
      assert.ok(!text.includes("path: copy"), text);
      assert.deepEqual(checkWorkflows(dir, repo.secretsAllowed), []);
    });

    it("a package released from the public copy takes a tag, checks the copy out and publishes from it", () => {
      const { doc, dir } = read({
        ...published,
        publishCopy: "HQ",
        publishCommands: "cli:check",
      });
      // the commit is the replicator's: the copy's tag must be exactly it
      assert.deepEqual(Object.keys(doc.on.workflow_dispatch.inputs), [
        "tag",
        "commit",
        "dry_run",
        "run_key",
      ]);
      assert.equal(
        doc.concurrency.group,
        "npm-${{ github.repository }}-${{ inputs.tag }}",
      );
      const job = doc.jobs.publish!;
      // the first step checks the shapes before anything is checked out; the copy is a TAG's full name
      assert.ok(job.steps[0]!.run?.includes('[[ "$TAG" =~ $shape ]]'));
      assert.ok(job.steps[0]!.run?.includes("[0-9a-f]{40}"));
      const copy = job.steps.find((x) => x.with?.path === "copy")!;
      assertParts(copy.with, {
        repository: "${{ github.repository_owner }}/HQ",
        ref: "refs/tags/${{ inputs.tag }}",
        path: "copy",
      });
      assert.ok(
        job.steps
          .find((x) => /replicator published/.test(x.name ?? ""))!
          .run?.includes('[ "$head" = "$COMMIT" ]'),
      );
      // the copy is not built here: no install step, whatever commands are named
      assert.ok(
        !job.steps.map((x) => x.uses).includes("./.factory/.github/actions/ci"),
      );
      assertParts(job.steps.at(-1)!.with, {
        dir: "copy/packages/cli",
        tag: "${{ inputs.tag }}",
        repository: "${{ github.repository_owner }}/HQ",
      });
      assert.deepEqual(checkWorkflows(dir, repo.secretsAllowed), []);
    });

    it("trusts the workflow: one job from the default branch, the `npm` environment and an OIDC token, and no state token unless a first publish reads one", () => {
      const bare = read(published);
      const job = bare.doc.jobs.publish!;
      assert.deepEqual(Object.keys(bare.doc.jobs), ["publish"]);
      assert.equal(
        job.if,
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
      );
      assert.equal(job.environment, "npm");
      assert.deepEqual(job.permissions, {
        contents: "read",
        "id-token": "write",
      });
      assert.ok(
        !bare.text.includes("secrets.REPLICATOR_STATE_TOKEN"),
        bare.text,
      );
      const stored = read({
        ...published,
        publishTokenApp: "acme-host",
        publishTokenStage: "prod",
      });
      assertParts(stored.doc.jobs.publish!.steps.at(-1)!.with, {
        "token-app": "acme-host",
        "token-stage": "prod",
        "state-token": "${{ secrets.REPLICATOR_STATE_TOKEN }}",
      });
      assert.deepEqual(checkWorkflows(stored.dir, repo.secretsAllowed), []);
      assert.deepEqual(checkWorkflows(bare.dir, repo.secretsAllowed), []);
    });
  });

  it("the jobs that run a stage ask for the run's identity only with `idToken`", () => {
    const asks = (more: Record<string, string | boolean>) => {
      const { dir, paths } = renderAll({
        engineRef: COMMIT,
        deploy: true,
        drift: true,
        previews: true,
        ...more,
      });
      return paths.filter((p) =>
        /^ {6}id-token: write$/m.test(
          fs.readFileSync(path.join(dir, p), "utf8"),
        ),
      );
    };
    assert.deepEqual(asks({}), []);
    assert.deepEqual(
      asks({ idToken: true }).sort(),
      ["deploy", "drift", "infra", "previews"].map(
        (f) => `.github/workflows/${f}.yml`,
      ),
    );
  });

  it("images.yml renders only when `images` is on, and beside any other file the repository asks for", () => {
    const paths = (declared: Record<string, string | boolean>) =>
      renderAll({ engineRef: COMMIT, ...declared }).paths;
    assert.ok(!paths({}).includes(".github/workflows/images.yml"));
    assert.deepEqual(paths({ images: true }), [
      ".github/workflows/ci.yml",
      ".github/workflows/images.yml",
    ]);
    assert.deepEqual(paths({ deploy: true, drift: true, images: true }), [
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/infra.yml",
      ".github/workflows/drift.yml",
      ".github/workflows/images.yml",
    ]);
  });

  it("images.yml builds from the pinned engine with the one action, on a push of the pin and by hand, from the default branch", () => {
    const { dir } = renderAll({ engineRef: COMMIT, images: true });
    const text = fs.readFileSync(
      path.join(dir, ".github/workflows/images.yml"),
      "utf8",
    );
    const doc = parseYaml(text) as {
      on: {
        push: { branches: string[]; paths: string[] };
        workflow_dispatch: { inputs: Record<string, { default: string }> };
      };
      permissions: Record<string, string>;
      concurrency: { group: string; "cancel-in-progress": boolean };
      jobs: Record<
        string,
        {
          if: string;
          "runs-on": string;
          needs?: string[];
          permissions: Record<string, string>;
          steps: {
            uses?: string;
            run?: string;
            with?: Record<string, string>;
          }[];
        }
      >;
    };
    assert.deepEqual(Object.keys(doc.on).sort(), ["push", "workflow_dispatch"]);
    assert.deepEqual(doc.on.push, {
      branches: ["main"],
      paths: ["orchestrator.config.ts"],
    });
    assert.equal(doc.on.workflow_dispatch.inputs.push!.default, "true");
    assert.equal(doc.on.workflow_dispatch.inputs.rebuild!.default, "false");
    // the top level reads; the one job that pushes packages says so by name, and nothing else
    assert.deepEqual(doc.permissions, { contents: "read" });
    // a registry push queues and is never cancelled halfway
    assert.equal(doc.concurrency["cancel-in-progress"], false);
    // one build per platform on its own native runner, then ONE job that joins, signs and floats
    assert.deepEqual(Object.keys(doc.jobs), ["amd64", "arm64", "publish"]);
    const onDefault =
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
    for (const [arch, runner] of [
      ["amd64", "ubuntu-24.04"],
      ["arm64", "ubuntu-24.04-arm"],
    ] as const) {
      const job = doc.jobs[arch]!;
      assert.equal(job["runs-on"], runner);
      assert.deepEqual(job.permissions, {
        contents: "read",
        packages: "write",
      });
      assert.equal(job.if, onDefault);
      assert.equal(
        job.steps.every((x) => x.run === undefined),
        true,
      );
      const last = job.steps.at(-1)!;
      assert.equal(last.uses, "./.factory/.github/actions/build-images");
      // the repository's own variable, else the declared one; both empty: the action names ghcr.io and the owner
      assertParts(last.with, {
        engine: ".factory",
        namespace: "${{ vars.IMAGES_NAMESPACE || '' }}",
        platform: `linux/${arch}`,
      });
    }
    const publish = doc.jobs.publish!;
    assert.deepEqual(publish.needs, ["amd64", "arm64"]);
    // a dry run (push false) builds both platforms and publishes nothing
    assert.equal(
      publish.if,
      `${onDefault} && (inputs.push || 'true') == 'true'`,
    );
    // the signature's identity is the run's own OIDC token: the one job that signs asks for it, and no other
    assert.deepEqual(publish.permissions, {
      contents: "read",
      packages: "write",
      "id-token": "write",
    });
    assert.deepEqual(
      Object.entries(doc.jobs)
        .filter(([, job]) => job.permissions["id-token"] !== undefined)
        .map(([name]) => name),
      ["publish"],
    );
    assert.equal(
      publish.steps.every((x) => x.run === undefined),
      true,
    );
    const join = publish.steps.at(-1)!;
    assert.equal(join.uses, "./.factory/.github/actions/publish-images");
    assertParts(join.with, {
      "base-digests":
        "${{ needs.amd64.outputs.base-digest }} ${{ needs.arm64.outputs.base-digest }}",
      "gateway-digests":
        "${{ needs.amd64.outputs.gateway-digest }} ${{ needs.arm64.outputs.gateway-digest }}",
    });
    assert.ok(
      text.includes(
        `repository: ${REPLICA.engineRepository}\n          ref: ${COMMIT}`,
      ),
      text,
    );
    // the only secret it reads (in each job's engine checkout) is the one that reads a private engine: the actions push with the workflow's own token
    assert.deepEqual(
      new Set([...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])),
      new Set(["FACTORY_GITHUB_TOKEN"]),
    );
    assert.deepEqual(checkWorkflows(dir, repo.secretsAllowed), []);
  });

  it("images.yml takes the namespace from `imagesNamespace`, the engine from the run for an engine's own copy, and a host app's token", () => {
    const render = (declared: Record<string, string | boolean>) =>
      fs.readFileSync(
        path.join(
          renderAll({ images: true, ...declared }).dir,
          ".github/workflows/images.yml",
        ),
        "utf8",
      );
    assert.ok(
      render({
        engineRef: COMMIT,
        imagesNamespace: "ghcr.io/acme/team",
      }).includes(
        "namespace: ${{ vars.IMAGES_NAMESPACE || 'ghcr.io/acme/team' }}",
      ),
    );
    const self = render({ engineSelf: true });
    assert.ok(self.includes("repository: ${{ github.repository }}"), self);
    assert.ok(self.includes("ref: ${{ github.sha }}"), self);
    assert.ok(!self.includes("engine_app"), self);
    const app = render({ ...FULL, images: true });
    assert.ok(app.includes("id: engine_app"), app);
    assert.ok(app.includes("host-app: acme-host"), app);
    // an environment holds every job that mints a token from the state token
    const jobs = (declared: Record<string, string | boolean>) =>
      Object.values(
        parseYaml(render(declared)).jobs as Record<
          string,
          { environment?: string }
        >,
      ).map((job) => job.environment);
    assert.deepEqual(jobs({ ...FULL, environment: "release" }), [
      "release",
      "release",
      "release",
    ]);
    assert.deepEqual(jobs({ ...FULL }), [undefined, undefined, undefined]);
  });

  it("images.yml refuses what it cannot hold: a value that is not a string", () => {
    assert.deepEqual(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: COMMIT, images: "yes" },
      }).problems.map((p) => p.name),
      ["images"],
    );
    assert.deepEqual(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: COMMIT, imagesNamespace: true },
      }).problems.map((p) => p.name),
      ["imagesNamespace"],
    );
  });

  it("infra.yml offers diff, remove and unlock, and unlock names the stage", () => {
    const { dir } = renderAll({ engineRef: COMMIT, deploy: true });
    const doc = parseYaml(
      fs.readFileSync(path.join(dir, ".github/workflows/infra.yml"), "utf8"),
    ) as {
      on: {
        workflow_dispatch: {
          inputs: {
            action: { options: string[] };
            confirm: { description: string };
          };
        };
      };
      jobs: { infra: { steps: { name?: string; with?: { verb?: string } }[] } };
    };
    assert.deepEqual(doc.on.workflow_dispatch.inputs.action.options, [
      "diff",
      "remove",
      "unlock",
    ]);
    assert.ok(
      doc.on.workflow_dispatch.inputs.confirm.description.includes(
        "unlock <stage>",
      ),
      doc.on.workflow_dispatch.inputs.confirm.description,
    );
    // the verb is the chosen action itself, after the validation that checks the typed text
    const names = doc.jobs.infra.steps.map((s) => s.name ?? "");
    assert.ok(
      names.findIndex((n) => n.startsWith("Validate")) <
        names.findIndex((n) => n.startsWith("orchestrator infra")),
    );
    assert.equal(
      doc.jobs.infra.steps.at(-1)!.with!.verb,
      "${{ inputs.action }}",
    );
  });

  it("init --profile repo writes a tree that passes `standard check --strict` untouched", () => {
    const dir = tempDir("init-pipelines-");
    const r = initStandard({ dir, name: "demo", ref: COMMIT }, "repo");
    assert.equal(r.ok, true);
    assert.ok(r.written.includes(".github/workflows/ci.yml"));
    assert.ok(!r.written.includes(".github/workflows/deploy.yml"));
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    const report = checkStandard({
      dir,
      standard: repo,
      values: { engineRef: COMMIT },
    });
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.rendered, { total: 1, matching: 1 });
  });

  it("a repository that builds its own images: sync writes images.yml, check holds it to its render and a hand edit is a finding", () => {
    const repo = loadStandard("repo");
    const dir = tempDir("images-repo-");
    const values = { engineRef: COMMIT, images: true };
    const r = standardSync({ dir, standard: repo, values, write: true });
    assert.ok(r.created.includes(".github/workflows/images.yml"));
    const clean = checkStandard({ dir, standard: repo, values });
    assert.deepEqual(clean.rendered, { total: 2, matching: 2 });
    assert.deepEqual(
      clean.findings.filter(
        (f) => f.rule === "rendered-file" || f.rule.startsWith("workflow-"),
      ),
      [],
    );
    const file = path.join(dir, ".github/workflows/images.yml");
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}# by hand\n`);
    assert.deepEqual(
      checkStandard({ dir, standard: repo, values })
        .findings.filter((f) => f.rule === "rendered-file")
        .map((f) => f.path),
      [".github/workflows/images.yml"],
    );
    // Without the value the file is not the repository's: nothing is expected of it.
    assert.deepEqual(
      checkStandard({ dir, standard: repo, values: { engineRef: COMMIT } })
        .rendered,
      { total: 1, matching: 1 },
    );
  });
});

describe("the engine pin is a commit, checked when the files are rendered", () => {
  const repo = loadStandard("repo");
  const BAD = [
    "main",
    "v1.2.3",
    "",
    "a".repeat(39),
    "a".repeat(41),
    "A".repeat(40),
    "z".repeat(40),
    `${"a".repeat(39)}\n`,
    `${COMMIT}\n- run: echo`,
  ];

  for (const v of BAD)
    it(`refuses engineRef ${JSON.stringify(v)} with a message that says what it must be`, () => {
      const r = resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: v },
      });
      assert.deepEqual(
        r.problems.map((p) => p.message),
        ["`engineRef` must be a commit (40 hex characters)"],
      );
    });

  it("accepts a 40-character commit, and no declared value stands in for an unset one", () => {
    assert.deepEqual(
      resolveValues(repo, { dir: "/x/app", declared: { engineRef: COMMIT } })
        .problems,
      [],
    );
    const got = resolveValues(repo, { dir: "/x/app" }).problems.map(
      (p) => p.message,
    );
    assert.equal(got.length, 1);
    assert.ok(got[0]!.includes("`engineRef` is not set"), got[0]!);
  });

  it("a repository that IS the engine needs no pin: its pipelines check the engine out at the commit they run on", () => {
    const all = { deploy: true, drift: true, previews: true };
    const { values, problems } = resolveValues(repo, {
      dir: "/x/app",
      declared: { engineSelf: true, ...all },
    });
    assert.deepEqual(problems, []);
    const files = activeRendered(repo, values).map(
      (e) => renderEntry(repo, e, values).text,
    );
    assert.equal(files.length, 5);
    for (const text of files) {
      const doc = parseYaml(text) as {
        jobs: Record<
          string,
          { steps?: { with?: { path?: string; ref?: string } }[] }
        >;
      };
      const engine = Object.values(doc.jobs)
        .flatMap((j) => j.steps ?? [])
        .find((s) => s.with?.path === ".factory");
      assert.equal(engine?.with?.ref, "${{ github.sha }}");
    }
    // a pin that is given is still checked, and a repository that is not the engine still needs one
    assert.deepEqual(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineSelf: true, engineRef: "main" },
      }).problems.map((p) => p.message),
      ["`engineRef` must be a commit (40 hex characters)"],
    );
    assert.equal(
      resolveValues(repo, { dir: "/x/app", declared: { engineSelf: false } })
        .problems.length,
      1,
    );
  });

  it("a repository that IS the engine and mints its read token with an app hands the token step the same commit", () => {
    const { values, problems } = resolveValues(repo, {
      dir: "/x/app",
      declared: {
        engineSelf: true,
        deploy: true,
        drift: true,
        previews: true,
        hostApp: "acme-host",
        hostStage: "dev",
        hostAccount: "6".repeat(32),
      },
    });
    assert.deepEqual(problems, []);
    const files = activeRendered(repo, values).map(
      (e) => renderEntry(repo, e, values).text,
    );
    assert.equal(files.length, 5);
    for (const text of files) {
      const doc = parseYaml(text) as {
        jobs: Record<
          string,
          { steps?: { id?: string; with?: { ref?: string } }[] }
        >;
      };
      const mint = Object.values(doc.jobs)
        .flatMap((j) => j.steps ?? [])
        .find((s) => s.id === "engine_app");
      assert.equal(mint?.with?.ref, "${{ github.sha }}");
    }
    assert.doesNotMatch(files.join("\n"), /^\s*ref:\s*$/m);
  });

  it("standard sync refuses a branch before it writes a file, and --ref refuses one too", () => {
    const dir = tempDir("pin-");
    assert.throws(
      () =>
        standardSync({
          dir,
          standard: repo,
          values: { engineRef: "main" },
          write: true,
        }),
      { message: /`engineRef` must be a commit \(40 hex characters\)/ },
    );
    assert.equal(fs.existsSync(path.join(dir, ".github")), false);
    assert.throws(
      () => standardSync({ dir, standard: repo, ref: "v1", write: true }),
      { message: /--ref `v1` is not a commit \(40 hex characters\)/ },
    );
  });

  it("standard check names the value at the config instead of comparing a file", () => {
    const dir = tempDir("pin-check-");
    initStandard({ dir, name: "demo", ref: COMMIT }, "repo");
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    const report = checkStandard({
      dir,
      standard: repo,
      values: { engineRef: "main" },
    });
    const got = report.findings.map((f) => `${f.path}: ${f.message}`);
    assert.equal(got.length, 1);
    assert.ok(
      got[0]!.includes("orchestrator.config.ts: `engineRef` must be a commit"),
      got[0]!,
    );
  });
});
