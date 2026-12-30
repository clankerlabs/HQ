import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { app as defineApp } from "../src/app.js";
import { REPLICA } from "../src/replica.js";
import { checkStandard } from "../src/standard/check.js";
import { loadStandard, standardSearchDirs } from "../src/standard/load.js";
import { parse as parseYaml } from "yaml";
import { checkWorkflows } from "../src/standard/workflow-rules.js";
import {
  activeRendered,
  renderEntry,
  resolveValues,
  templateDigest,
} from "../src/standard/render.js";
import { initStandard } from "../src/standard/init.js";
import {
  checkStandardRemote,
  extractStandardDeclaration,
  parseTree,
} from "../src/standard/remote.js";
import { standardSync } from "../src/standard/sync.js";

/**
 * The `rendered` tier: a set's templates filled with the repository's values, checked byte for
 * byte, with a path the repository can take over. Real folders in a temp dir.
 */
const COMMIT = "a".repeat(40);

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function put(dir: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

/** A set that extends the engine's `repo` and renders three files. */
function house(extra: Record<string, unknown> = {}): string {
  const dir = tmp("standard-set-");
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
    expect(std.rendered.map((r) => r.path)).toEqual([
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
    ]);
    // The base's values (the pipelines') stay; the set's own are laid over the same names.
    expect(Object.keys(std.values)).toEqual(
      expect.arrayContaining(["engineRef", "stage", "buildCommand", "deploy"]),
    );
    // A set's names join the base's (the engine's own secrets), never replace them.
    expect(std.secretsAllowed).toEqual(
      expect.arrayContaining([
        "REPLICATOR_STATE_TOKEN",
        "FACTORY_GITHUB_TOKEN",
      ]),
    );
    // A key the set states replaces the base's; the others keep the engine's defaults.
    expect(std.conventions.productionBranch).toBe("trunk");
    expect(std.conventions.protectedTypes.length).toBeGreaterThan(0);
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
    expect(std.rendered).toHaveLength(10);
    expect(std.rendered.find((r) => r.path === "conf.json")?.why).toBe(
      "mine instead",
    );
    expect(std.values.stage?.default).toBe("preview");
    const out = renderEntry(
      std,
      std.rendered.find((r) => r.path === "conf.json")!,
      { stage: "x" },
    );
    expect(out.text).toBe('{ "mine": "x" }\n');
  });

  it.each([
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
  ])("refuses %s", (_name, values) => {
    expect(() => load(house({ values }))).toThrow(/invalid/);
  });
});

describe("resolving the values", () => {
  const std = load(house());

  it("takes the set's defaults, then what the repository declares", () => {
    const r = resolveValues(std, {
      dir: "/x/My_App",
      declared: { stage: "production", engineRef: COMMIT },
    });
    expect(r.problems).toEqual([]);
    expect(r.values).toMatchObject({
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
    expect(text).toContain("`standard.values.nope` is not a value");
    expect(text).toContain("`stage` must be one of staging, production");
    expect(text).toContain("`buildCommand` must be a string");
    expect(text).toContain("`engineRef` is not set");
  });

  it("renders a commit nobody set as the placeholder only when asked to", () => {
    const strict = resolveValues(std, { dir: "/x/app" });
    expect(strict.problems.map((p) => p.name)).toEqual(["engineRef"]);
    const lenient = resolveValues(std, { dir: "/x/app", lenient: true });
    expect(lenient.problems).toEqual([]);
    expect(lenient.values.engineRef).toBe("REPLACE_WITH_RELEASE_SHA");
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
    expect(out.text.split("\n")[0]).toBe(
      `# orchestrator standard house@3, template ci.yml.tpl ${templateDigest(source)}`,
    );
    expect(out.text).toContain("- run: make");
    expect(out.text).toContain(`echo staging ${COMMIT} app`);
  });

  it("keeps a script's shebang first and gives a format with no comments no header", () => {
    const sh = renderEntry(std, entry("scripts/run.sh"), values).text;
    expect(sh.split("\n")[0]).toBe("#!/usr/bin/env bash");
    expect(sh.split("\n")[1]).toMatch(/^# orchestrator standard house@3/);
    expect(renderEntry(std, entry("conf.json"), values).text).toBe(
      '{ "stage": "staging" }\n',
    );
  });

  it("is the same bytes for the same input, and a changed template changes the header", () => {
    const a = renderEntry(std, entry("scripts/run.sh"), values).text;
    expect(renderEntry(std, entry("scripts/run.sh"), values).text).toBe(a);
    expect(templateDigest("a")).not.toBe(templateDigest("b"));
  });
});

describe("standard sync renders the tier", () => {
  const declared = { engineRef: COMMIT };

  it("creates the files, does nothing the second time, and renders again when a value changes", () => {
    const set = house();
    const std = load(set);
    const dir = tmp("repo-");
    const first = standardSync({
      dir,
      standard: std,
      values: declared,
      write: true,
    });
    expect(first.created).toEqual(
      expect.arrayContaining([
        ".github/workflows/ci.yml",
        "scripts/run.sh",
        "conf.json",
      ]),
    );
    expect(fs.readFileSync(path.join(dir, "conf.json"), "utf8")).toBe(
      '{ "stage": "staging" }\n',
    );
    const again = standardSync({
      dir,
      standard: std,
      values: declared,
      write: true,
    });
    expect(again.created).not.toContain("conf.json");
    expect(again.refreshed).toEqual([]);
    const moved = standardSync({
      dir,
      standard: std,
      values: { ...declared, stage: "production" },
      write: true,
    });
    expect(moved.refreshed).toEqual(
      expect.arrayContaining(["conf.json", ".github/workflows/ci.yml"]),
    );
    expect(fs.readFileSync(path.join(dir, "conf.json"), "utf8")).toContain(
      "production",
    );
  });

  it("without `write` says what it would do and writes nothing", () => {
    const dir = tmp("repo-");
    const r = standardSync({
      dir,
      standard: load(house()),
      values: declared,
      write: false,
    });
    expect(r.created).toContain("conf.json");
    expect(fs.existsSync(path.join(dir, "conf.json"))).toBe(false);
  });

  it("never writes a path the repository owns, and says what is left to pin when the commit is unset", () => {
    const dir = tmp("repo-");
    put(dir, { "conf.json": '{ "mine": true }\n' });
    const r = standardSync({
      dir,
      standard: load(house()),
      own: [{ path: "conf.json", reason: "ours" }],
      write: true,
    });
    expect(r.kept).toContain("conf.json");
    expect(fs.readFileSync(path.join(dir, "conf.json"), "utf8")).toBe(
      '{ "mine": true }\n',
    );
    expect(r.next.join("\n")).toContain("standard.values.engineRef");
  });

  it("refuses a value the set does not declare", () => {
    expect(() =>
      standardSync({
        dir: tmp("repo-"),
        standard: load(house()),
        values: { ...declared, nope: "x" },
        write: true,
      }),
    ).toThrow(/not a value of the house standard/);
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
    const dir = tmp("repo-");
    standardSync({ dir, standard: std, values: declared, write: true });
    return dir;
  }

  it("passes a tree that was just rendered", () => {
    expect(
      rendered({ dir: synced(), standard: std, values: declared }),
    ).toEqual([]);
  });

  it("says where a hand edit differs, and how to fix it", () => {
    const dir = synced();
    const file = path.join(dir, "conf.json");
    fs.writeFileSync(file, '{ "stage": "hand" }\n');
    const [f] = rendered({ dir, standard: std, values: declared });
    expect(f).toMatchObject({
      rule: "rendered-file",
      path: "conf.json",
      severity: "error",
    });
    expect(f!.message).toContain('line 1: expected `{ "stage": "staging" }`');
    expect(f!.fix).toContain("standard.own");
  });

  it("flags a missing file and a value change that was not rendered", () => {
    const dir = synced();
    fs.rmSync(path.join(dir, "scripts/run.sh"));
    expect(
      rendered({ dir, standard: std, values: declared }).map((f) => f.path),
    ).toEqual(["scripts/run.sh"]);
    const dir2 = synced();
    const moved = rendered({
      dir: dir2,
      standard: std,
      values: { ...declared, stage: "production" },
    });
    expect(moved.map((f) => f.path).sort()).toEqual([
      ".github/workflows/ci.yml",
      "conf.json",
      "scripts/run.sh",
    ]);
  });

  it("reports a value that is not set once, at the config, and compares no file", () => {
    const dir = synced();
    fs.writeFileSync(path.join(dir, "conf.json"), "hand\n");
    const found = rendered({ dir, standard: std });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: "orchestrator.config.ts" });
    expect(found[0]!.message).toContain("`engineRef` is not set");
  });

  it("a path the repository owns is not compared, and the finding goes quiet", () => {
    const dir = synced();
    fs.writeFileSync(path.join(dir, "conf.json"), "hand\n");
    expect(
      rendered({
        dir,
        standard: std,
        values: declared,
        own: [{ path: "conf.json", reason: "ours" }],
      }),
    ).toEqual([]);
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
    expect(found.map((f) => `${f.rule}:${f.path}`).sort()).toEqual([
      "stale-own:conf.json",
      "stale-own:nothing.txt",
    ]);
    expect(found.every((f) => f.severity === "warn")).toBe(true);
  });

  it("a standard that renders nothing checks nothing here", () => {
    const dir = tmp("repo-");
    expect(
      rendered({ dir, standard: { ...loadStandard("repo"), rendered: [] } }),
    ).toEqual([]);
  });
});

describe("the declaration", () => {
  const base = { name: "app", stages: { production: {} } };

  it("accepts values and an own list with reasons", () => {
    expect(() =>
      defineApp({
        ...base,
        standard: {
          profile: "house",
          values: { stage: "production", flag: true },
          own: [{ path: "conf.json", reason: "ours" }],
        },
        run() {},
      }),
    ).not.toThrow();
  });

  it("refuses an own entry without a reason and a value that is neither a string nor a flag", () => {
    expect(() =>
      defineApp({
        ...base,
        standard: {
          profile: "house",
          own: [{ path: "conf.json", reason: " " }],
        },
        run() {},
      }),
    ).toThrow(/needs a reason/);
    expect(() =>
      defineApp({
        ...base,
        standard: {
          profile: "house",
          values: { stage: 3 as unknown as string },
        },
        run() {},
      }),
    ).toThrow(/must be a string or a boolean/);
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
    const dir = tmp("init-house-");
    const r = initStandard({ dir, name: "demo", ref: COMMIT }, load(set));
    expect(r.ok).toBe(true);
    const config = fs.readFileSync(
      path.join(dir, "orchestrator.config.ts"),
      "utf8",
    );
    expect(config).toContain("// house skeleton for demo");
    expect(config).toContain('standard: "house"');
    // The engine's own skeleton of another name is still in use.
    expect(
      fs.readFileSync(
        path.join(dir, ".devcontainer/devcontainer.json"),
        "utf8",
      ),
    ).toContain("orchestrator");
  });

  it("the engine's set carries the five skeletons init starts from", () => {
    const std = loadStandard("repo");
    expect(Object.keys(std.init).sort()).toEqual([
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
    expect(extractStandardDeclaration(CONFIG)).toEqual({
      profile: "house",
      values: { stage: "production", engineRef: COMMIT, flag: true },
      own: [
        { path: "scripts/run.sh", reason: "this one runs on the build host" },
      ],
    });
    expect(
      extractStandardDeclaration(
        'x({ standard: { profile: "h", own: [{ path: "a" }] } })',
      ),
    ).toEqual({ error: "an `own` entry's `path` or `reason` is not a string" });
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
    expect(clean.rendered).toEqual({ total: 3, matching: 3 });
    expect(clean.findings.filter((f) => f.rule === "rendered-file")).toEqual(
      [],
    );

    const edited = new Map(have).set("conf.json", '{ "stage": "other" }\n');
    const stale = await check(edited);
    expect(stale.rendered).toEqual({ total: 3, matching: 2 });
    expect(
      stale.findings
        .filter((f) => f.rule === "rendered-file")
        .map((f) => f.path),
    ).toEqual(["conf.json"]);

    const own = await check(edited, {
      own: [{ path: "conf.json", reason: "kept by hand" }],
    });
    expect(own.own).toEqual([{ path: "conf.json", reason: "kept by hand" }]);
    expect(own.findings.filter((f) => f.rule === "rendered-file")).toEqual([]);

    // A file the host would not give is neither missing nor stale.
    const unread = await check(have, {
      read: async (p: string) => (p === "conf.json" ? undefined : have.get(p)),
    });
    expect(unread.findings.filter((f) => f.rule === "rendered-file")).toEqual(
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
    const dir = tmp("pipelines-");
    const { values, problems } = resolveValues(repo, { dir, declared });
    expect(problems).toEqual([]);
    const paths: string[] = [];
    for (const e of activeRendered(repo, values)) {
      put(dir, { [e.path]: renderEntry(repo, e, values).text });
      paths.push(e.path);
    }
    return { dir, paths };
  }

  it("a repository that only checks renders ci.yml alone; one that deploys renders three files", () => {
    expect(renderAll({ engineRef: COMMIT }).paths).toEqual([
      ".github/workflows/ci.yml",
    ]);
    expect(renderAll({ engineRef: COMMIT, deploy: true }).paths).toEqual([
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
    expect(Object.keys(on({ engineRef: COMMIT }))).toEqual([
      "push",
      "pull_request",
      "workflow_dispatch",
      "workflow_call",
    ]);
    const withRelease = on({ engineRef: COMMIT, deploy: true });
    expect(Object.keys(withRelease)).toEqual([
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
    expect(Object.keys(release.on)).toContain("push");
    expect(
      Object.values(release.jobs).some(
        (j) => j.uses === "./.github/workflows/ci.yml",
      ),
    ).toBe(true);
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
      expect(doc.on.push).toEqual({ branches: ["main"] });
      expect(doc.on.schedule).toBeUndefined();
      expect(Object.keys(doc.jobs)).toEqual(["ci", "release"]);
      expect(doc.jobs.ci!.needs).toBeUndefined();
    });

    it("replaces the push, and the CI (so the release) waits for the verdict", () => {
      const doc = deploy({ deployCron: "23 */2 * * *" });
      expect(doc.on.push).toBeUndefined();
      expect(doc.on.schedule).toEqual([{ cron: "23 */2 * * *" }]);
      expect(doc.on).toHaveProperty("workflow_dispatch");
      expect(doc.jobs.ci).toMatchObject({
        needs: "due",
        if: "needs.due.outputs.due == 'true'",
      });
      expect(doc.jobs.release).toMatchObject({
        needs: "ci",
        if: "needs.ci.result == 'success'",
      });
    });

    /** The rendered step itself, run with a `gh` that prints what the API would (or fails). */
    function verdict(event: string, ref: string, gh: string) {
      const script = deploy({
        deployCron: "23 */2 * * *",
      }).jobs.due!.steps.find((x) => x.id === "due")!.run!;
      const dir = tmp("due-");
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

    it.each([
      ["a new commit", "schedule", "echo 0", "due=true"],
      ["a commit a timed run took", "schedule", "echo 1", "due=false"],
      ["an API that does not answer", "schedule", "exit 1", "due=true"],
      ["a dispatch, always", "workflow_dispatch", "echo 1", "due=true"],
    ])("%s", (_, event, gh, out) => {
      expect(verdict(event, "refs/heads/main", gh)).toMatchObject({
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
      expect(r.out).toBe("due=false");
    });

    it("fails, and says why, where the default branch is not the production branch", () => {
      const r = verdict("schedule", "refs/heads/develop", "echo 0");
      expect(r).toMatchObject({ status: 1, out: "" });
      expect(r.stdout).toContain("default branch");
    });
  });

  it.each([
    ["the defaults", { engineRef: COMMIT, deploy: true }],
    [
      "a timer",
      { engineRef: COMMIT, deploy: true, deployCron: "23 */2 * * *" },
    ],
    ["every optional value set", FULL],
  ])("%s: each file is YAML and passes every workflow rule", (_, declared) => {
    const { dir, paths } = renderAll(declared);
    for (const p of paths) {
      const doc = parseYaml(fs.readFileSync(path.join(dir, p), "utf8")) as {
        jobs: Record<string, unknown>;
      };
      expect(Object.keys(doc.jobs).length).toBeGreaterThan(0);
    }
    expect(checkWorkflows(dir, repo.secretsAllowed)).toEqual([]);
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
      expect(bare).not.toContain(`name: ${step}`);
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
      expect(text).toContain(`name: ${step}`);
    expect(text).toContain("host-app: acme-host");
    for (const p of full.paths)
      expect(
        fs
          .readFileSync(path.join(full.dir, p), "utf8")
          .match(/ref: [0-9a-f]{40}/g),
      ).toContain(`ref: ${COMMIT}`);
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
      expect(none.map((j) => j.environment)).toEqual(none.map(() => undefined));
      const jobs = read({ ...all, environment: "release" }, file).jobs;
      const holders = Object.entries(jobs).filter(([, j]) => j.environment);
      expect(holders.map(([n]) => n)).toEqual(
        file.endsWith("deploy.yml") ? ["release"] : [Object.keys(jobs)[0]],
      );
      expect(holders[0]![1].environment).toBe("release");
    }
    // The CI of a pull request never enters an environment.
    const ci = read(
      { ...all, environment: "release" },
      ".github/workflows/ci.yml",
    );
    expect(Object.values(ci.jobs).map((j) => j.environment)).toEqual([
      undefined,
    ]);
  });

  it("an environment name is one GitHub accepts and YAML takes as a word", () => {
    for (const bad of ["a: b", "x\ny", "-lead", "'q'", "a".repeat(256)])
      expect(
        resolveValues(repo, {
          dir: "/x/app",
          declared: { engineRef: COMMIT, environment: bad },
        }).problems.map((p) => p.name),
      ).toEqual(["environment"]);
    expect(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: COMMIT, environment: "production release" },
      }).problems,
    ).toEqual([]);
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
    expect(mint?.if).toBe("github.event_name != 'pull_request'");
    expect(
      steps({ ...FULL, environment: "release" }).some(
        (x) => x.id === "engine_app",
      ),
    ).toBe(false);
    // The release still mints it: its job is in the environment that holds the token.
    expect(
      fs.readFileSync(
        path.join(
          renderAll({ ...FULL, environment: "release" }).dir,
          ".github/workflows/deploy.yml",
        ),
        "utf8",
      ),
    ).toContain("id: engine_app");
  });

  it("a repository that is the engine checks out the repository the workflow runs in, never the upstream", () => {
    const { dir, paths } = renderAll({
      engineSelf: true,
      deploy: true,
      drift: true,
      previews: true,
    });
    expect(paths).toHaveLength(5);
    for (const p of paths) {
      const text = fs.readFileSync(path.join(dir, p), "utf8");
      expect(text).toContain("repository: ${{ github.repository }}");
      expect(text).toContain("ref: ${{ github.sha }}");
      expect(text).not.toContain(REPLICA.engineRepository);
    }
  });

  it("a repository that pins the engine checks out the engine's repository at the pin", () => {
    const { dir, paths } = renderAll({ engineRef: COMMIT, deploy: true });
    for (const p of paths)
      expect(fs.readFileSync(path.join(dir, p), "utf8")).toContain(
        `repository: ${REPLICA.engineRepository}\n          ref: ${COMMIT}`,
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
      expect(text).not.toContain("engine_app");
      // Where the host app's step would have been: one blank line between the two checkouts.
      const between = text.slice(
        text.indexOf("Check out the caller"),
        text.indexOf("Check out the engine at the pinned commit"),
      );
      expect(between).not.toMatch(/\n\n\n/);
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
      expect(text).toContain("id: engine_app");
      expect(text).toContain(
        "token: ${{ secrets.FACTORY_GITHUB_TOKEN || steps.engine_app.outputs.token || github.token }}",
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
    expect(renderEntry(set, set.rendered[0]!, values).text).toContain(
      "branches: [trunk]",
    );
  });

  it("the scheduled checks are opt-in: drift.yml and previews.yml render only when their switch is on", () => {
    const paths = (declared: Record<string, string | boolean>) =>
      renderAll({ engineRef: COMMIT, ...declared }).paths;
    expect(paths({ drift: true })).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/drift.yml",
    ]);
    expect(paths({ previews: true })).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/previews.yml",
    ]);
    expect(paths({ deploy: true, drift: true, previews: true })).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/infra.yml",
      ".github/workflows/drift.yml",
      ".github/workflows/previews.yml",
    ]);
  });

  it.each([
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
  ])(
    "%s: drift.yml and previews.yml are YAML, run only the engine's actions and pass every workflow rule",
    (_, declared) => {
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
        expect(job.if).toBe(
          "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
        );
        expect(job.steps.every((s) => s.run === undefined)).toBe(true);
        expect(job.steps.at(-1)!.uses).toBe(
          `./.factory/.github/actions/${action}`,
        );
        expect(Object.keys(doc.on)).not.toContain("pull_request");
      }
      expect(checkWorkflows(dir, repo.secretsAllowed)).toEqual([]);
    },
  );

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
    expect(on({ drift: true }, "drift.yml").doc.on.schedule).toEqual([
      { cron: "27 5 * * 1" },
    ]);
    expect(
      on({ drift: true, driftStages: "staging,production" }, "drift.yml").doc.on
        .workflow_dispatch.inputs.stages!.default,
    ).toBe("staging,production");
    expect(
      on({ drift: true, driftCron: "" }, "drift.yml").doc.on.schedule,
    ).toBeUndefined();
    // previews: by hand by default, and only a listing
    const bare = on({ previews: true }, "previews.yml");
    expect(bare.doc.on.schedule).toBeUndefined();
    expect(bare.doc.on.workflow_dispatch.inputs.remove!.default).toBe("false");
    expect(bare.text).toContain("remove: ${{ inputs.remove || 'false' }}");
    const timed = on(
      { previews: true, previewsCron: "17 4 * * *", previewsRemove: true },
      "previews.yml",
    );
    expect(timed.doc.on.schedule).toEqual([{ cron: "17 4 * * *" }]);
    expect(timed.text).toContain("remove: ${{ inputs.remove || 'true' }}");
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
      expect(renderAll({ engineRef: COMMIT }).paths).not.toContain(
        ".github/workflows/npm.yml",
      );
      expect(renderAll(published).paths).toEqual([
        ".github/workflows/ci.yml",
        ".github/workflows/npm.yml",
      ]);
    });

    it("a package of this tree is built by the root scripts named and published as the manifest says: no tag, no copy", () => {
      const { doc, dir, text } = read({
        ...published,
        publishCommands: "cli:check",
      });
      expect(Object.keys(doc.on.workflow_dispatch.inputs)).toEqual([
        "dry_run",
        "run_key",
      ]);
      expect(doc.concurrency.group).toBe("npm-${{ github.repository }}");
      const job = doc.jobs.publish!;
      expect(job.steps.map((x) => x.uses ?? "")).toEqual([
        expect.stringContaining("actions/checkout@"),
        expect.stringContaining("actions/checkout@"),
        "./.factory/.github/actions/setup-orchestrator",
        "./.factory/.github/actions/ci",
        "./.factory/.github/actions/npm-publish",
      ]);
      expect(job.steps[3]!.with).toMatchObject({
        standard: "false",
        commands: "cli:check",
      });
      expect(job.steps.at(-1)!.with).toEqual({
        dir: "packages/cli",
        "dry-run": "${{ inputs.dry_run }}",
      });
      expect(text).not.toContain("path: copy");
      expect(checkWorkflows(dir, repo.secretsAllowed)).toEqual([]);
    });

    it("a package released from the public copy takes a tag, checks the copy out and publishes from it", () => {
      const { doc, dir } = read({
        ...published,
        publishCopy: "HQ",
        publishCommands: "cli:check",
      });
      // the commit is the replicator's: the copy's tag must be exactly it
      expect(Object.keys(doc.on.workflow_dispatch.inputs)).toEqual([
        "tag",
        "commit",
        "dry_run",
        "run_key",
      ]);
      expect(doc.concurrency.group).toBe(
        "npm-${{ github.repository }}-${{ inputs.tag }}",
      );
      const job = doc.jobs.publish!;
      // the first step checks the shapes before anything is checked out; the copy is a TAG's full name
      expect(job.steps[0]!.run).toContain('[[ "$TAG" =~ $shape ]]');
      expect(job.steps[0]!.run).toContain("[0-9a-f]{40}");
      const copy = job.steps.find((x) => x.with?.path === "copy")!;
      expect(copy.with).toMatchObject({
        repository: "${{ github.repository_owner }}/HQ",
        ref: "refs/tags/${{ inputs.tag }}",
        path: "copy",
      });
      expect(
        job.steps.find((x) => /replicator published/.test(x.name ?? ""))!.run,
      ).toContain('[ "$head" = "$COMMIT" ]');
      // the copy is not built here: no install step, whatever commands are named
      expect(job.steps.map((x) => x.uses)).not.toContain(
        "./.factory/.github/actions/ci",
      );
      expect(job.steps.at(-1)!.with).toMatchObject({
        dir: "copy/packages/cli",
        tag: "${{ inputs.tag }}",
        repository: "${{ github.repository_owner }}/HQ",
      });
      expect(checkWorkflows(dir, repo.secretsAllowed)).toEqual([]);
    });

    it("trusts the workflow: one job from the default branch, the `npm` environment and an OIDC token, and no state token unless a first publish reads one", () => {
      const bare = read(published);
      const job = bare.doc.jobs.publish!;
      expect(Object.keys(bare.doc.jobs)).toEqual(["publish"]);
      expect(job.if).toBe(
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
      );
      expect(job.environment).toBe("npm");
      expect(job.permissions).toEqual({
        contents: "read",
        "id-token": "write",
      });
      expect(bare.text).not.toContain("secrets.REPLICATOR_STATE_TOKEN");
      const stored = read({
        ...published,
        publishTokenApp: "acme-host",
        publishTokenStage: "prod",
      });
      expect(stored.doc.jobs.publish!.steps.at(-1)!.with).toMatchObject({
        "token-app": "acme-host",
        "token-stage": "prod",
        "state-token": "${{ secrets.REPLICATOR_STATE_TOKEN }}",
      });
      expect(checkWorkflows(stored.dir, repo.secretsAllowed)).toEqual([]);
      expect(checkWorkflows(bare.dir, repo.secretsAllowed)).toEqual([]);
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
    expect(asks({})).toEqual([]);
    expect(asks({ idToken: true }).sort()).toEqual(
      ["deploy", "drift", "infra", "previews"].map(
        (f) => `.github/workflows/${f}.yml`,
      ),
    );
  });

  it("images.yml renders only when `images` is on, and beside any other file the repository asks for", () => {
    const paths = (declared: Record<string, string | boolean>) =>
      renderAll({ engineRef: COMMIT, ...declared }).paths;
    expect(paths({})).not.toContain(".github/workflows/images.yml");
    expect(paths({ images: true })).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/images.yml",
    ]);
    expect(paths({ deploy: true, drift: true, images: true })).toEqual([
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
    expect(Object.keys(doc.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(doc.on.push).toEqual({
      branches: ["main"],
      paths: ["orchestrator.config.ts"],
    });
    expect(doc.on.workflow_dispatch.inputs.push!.default).toBe("true");
    expect(doc.on.workflow_dispatch.inputs.rebuild!.default).toBe("false");
    // the top level reads; the one job that pushes packages says so by name, and nothing else
    expect(doc.permissions).toEqual({ contents: "read" });
    // a registry push queues and is never cancelled halfway
    expect(doc.concurrency["cancel-in-progress"]).toBe(false);
    // one build per platform on its own native runner, then ONE job that joins, signs and floats
    expect(Object.keys(doc.jobs)).toEqual(["amd64", "arm64", "publish"]);
    const onDefault =
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
    for (const [arch, runner] of [
      ["amd64", "ubuntu-24.04"],
      ["arm64", "ubuntu-24.04-arm"],
    ] as const) {
      const job = doc.jobs[arch]!;
      expect(job["runs-on"]).toBe(runner);
      expect(job.permissions).toEqual({ contents: "read", packages: "write" });
      expect(job.if).toBe(onDefault);
      expect(job.steps.every((x) => x.run === undefined)).toBe(true);
      const last = job.steps.at(-1)!;
      expect(last.uses).toBe("./.factory/.github/actions/build-images");
      // the namespace is empty by default: the action names ghcr.io and the owner
      expect(last.with).toMatchObject({
        engine: ".factory",
        namespace: "",
        platform: `linux/${arch}`,
      });
    }
    const publish = doc.jobs.publish!;
    expect(publish.needs).toEqual(["amd64", "arm64"]);
    // a dry run (push false) builds both platforms and publishes nothing
    expect(publish.if).toBe(
      `${onDefault} && (inputs.push || 'true') == 'true'`,
    );
    // the signature's identity is the run's own OIDC token: the one job that signs asks for it, and no other
    expect(publish.permissions).toEqual({
      contents: "read",
      packages: "write",
      "id-token": "write",
    });
    expect(
      Object.entries(doc.jobs)
        .filter(([, job]) => job.permissions["id-token"] !== undefined)
        .map(([name]) => name),
    ).toEqual(["publish"]);
    expect(publish.steps.every((x) => x.run === undefined)).toBe(true);
    const join = publish.steps.at(-1)!;
    expect(join.uses).toBe("./.factory/.github/actions/publish-images");
    expect(join.with).toMatchObject({
      "base-digests":
        "${{ needs.amd64.outputs.base-digest }} ${{ needs.arm64.outputs.base-digest }}",
      "gateway-digests":
        "${{ needs.amd64.outputs.gateway-digest }} ${{ needs.arm64.outputs.gateway-digest }}",
    });
    expect(text).toContain(
      `repository: ${REPLICA.engineRepository}\n          ref: ${COMMIT}`,
    );
    // the only secret it reads (in each job's engine checkout) is the one that reads a private engine: the actions push with the workflow's own token
    expect(
      new Set([...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])),
    ).toEqual(new Set(["FACTORY_GITHUB_TOKEN"]));
    expect(checkWorkflows(dir, repo.secretsAllowed)).toEqual([]);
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
    expect(
      render({ engineRef: COMMIT, imagesNamespace: "ghcr.io/acme/team" }),
    ).toContain('namespace: "ghcr.io/acme/team"');
    const self = render({ engineSelf: true });
    expect(self).toContain("repository: ${{ github.repository }}");
    expect(self).toContain("ref: ${{ github.sha }}");
    expect(self).not.toContain("engine_app");
    const app = render({ ...FULL, images: true });
    expect(app).toContain("id: engine_app");
    expect(app).toContain("host-app: acme-host");
    // an environment holds every job that mints a token from the state token
    const jobs = (declared: Record<string, string | boolean>) =>
      Object.values(
        parseYaml(render(declared)).jobs as Record<
          string,
          { environment?: string }
        >,
      ).map((job) => job.environment);
    expect(jobs({ ...FULL, environment: "release" })).toEqual([
      "release",
      "release",
      "release",
    ]);
    expect(jobs({ ...FULL })).toEqual([undefined, undefined, undefined]);
  });

  it("images.yml refuses what it cannot hold: a value that is not a string", () => {
    expect(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: COMMIT, images: "yes" },
      }).problems.map((p) => p.name),
    ).toEqual(["images"]);
    expect(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: COMMIT, imagesNamespace: true },
      }).problems.map((p) => p.name),
    ).toEqual(["imagesNamespace"]);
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
    expect(doc.on.workflow_dispatch.inputs.action.options).toEqual([
      "diff",
      "remove",
      "unlock",
    ]);
    expect(doc.on.workflow_dispatch.inputs.confirm.description).toContain(
      "unlock <stage>",
    );
    // the verb is the chosen action itself, after the validation that checks the typed text
    const names = doc.jobs.infra.steps.map((s) => s.name ?? "");
    expect(names.findIndex((n) => n.startsWith("Validate"))).toBeLessThan(
      names.findIndex((n) => n.startsWith("orchestrator infra")),
    );
    expect(doc.jobs.infra.steps.at(-1)!.with!.verb).toBe(
      "${{ inputs.action }}",
    );
  });

  it("init --profile repo writes a tree that passes `standard check --strict` untouched", () => {
    const dir = tmp("init-pipelines-");
    const r = initStandard({ dir, name: "demo", ref: COMMIT }, "repo");
    expect(r.ok).toBe(true);
    expect(r.written).toContain(".github/workflows/ci.yml");
    expect(r.written).not.toContain(".github/workflows/deploy.yml");
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    const report = checkStandard({
      dir,
      standard: repo,
      values: { engineRef: COMMIT },
    });
    expect(report.findings).toEqual([]);
    expect(report.rendered).toEqual({ total: 1, matching: 1 });
  });

  it("a repository that builds its own images: sync writes images.yml, check holds it to its render and a hand edit is a finding", () => {
    const repo = loadStandard("repo");
    const dir = tmp("images-repo-");
    const values = { engineRef: COMMIT, images: true };
    const r = standardSync({ dir, standard: repo, values, write: true });
    expect(r.created).toContain(".github/workflows/images.yml");
    const clean = checkStandard({ dir, standard: repo, values });
    expect(clean.rendered).toEqual({ total: 2, matching: 2 });
    expect(
      clean.findings.filter(
        (f) => f.rule === "rendered-file" || f.rule.startsWith("workflow-"),
      ),
    ).toEqual([]);
    const file = path.join(dir, ".github/workflows/images.yml");
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}# by hand\n`);
    expect(
      checkStandard({ dir, standard: repo, values })
        .findings.filter((f) => f.rule === "rendered-file")
        .map((f) => f.path),
    ).toEqual([".github/workflows/images.yml"]);
    // Without the value the file is not the repository's: nothing is expected of it.
    expect(
      checkStandard({ dir, standard: repo, values: { engineRef: COMMIT } })
        .rendered,
    ).toEqual({ total: 1, matching: 1 });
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

  it.each(BAD)(
    "refuses engineRef %j with a message that says what it must be",
    (v) => {
      const r = resolveValues(repo, {
        dir: "/x/app",
        declared: { engineRef: v },
      });
      expect(r.problems.map((p) => p.message)).toEqual([
        "`engineRef` must be a commit (40 hex characters)",
      ]);
    },
  );

  it("accepts a 40-character commit, and no declared value stands in for an unset one", () => {
    expect(
      resolveValues(repo, { dir: "/x/app", declared: { engineRef: COMMIT } })
        .problems,
    ).toEqual([]);
    expect(
      resolveValues(repo, { dir: "/x/app" }).problems.map((p) => p.message),
    ).toEqual([expect.stringContaining("`engineRef` is not set")]);
  });

  it("a repository that IS the engine needs no pin: its pipelines check the engine out at the commit they run on", () => {
    const all = { deploy: true, drift: true, previews: true };
    const { values, problems } = resolveValues(repo, {
      dir: "/x/app",
      declared: { engineSelf: true, ...all },
    });
    expect(problems).toEqual([]);
    const files = activeRendered(repo, values).map(
      (e) => renderEntry(repo, e, values).text,
    );
    expect(files).toHaveLength(5);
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
      expect(engine?.with?.ref).toBe("${{ github.sha }}");
    }
    // a pin that is given is still checked, and a repository that is not the engine still needs one
    expect(
      resolveValues(repo, {
        dir: "/x/app",
        declared: { engineSelf: true, engineRef: "main" },
      }).problems.map((p) => p.message),
    ).toEqual(["`engineRef` must be a commit (40 hex characters)"]);
    expect(
      resolveValues(repo, { dir: "/x/app", declared: { engineSelf: false } })
        .problems.length,
    ).toBe(1);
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
    expect(problems).toEqual([]);
    const files = activeRendered(repo, values).map(
      (e) => renderEntry(repo, e, values).text,
    );
    expect(files).toHaveLength(5);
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
      expect(mint?.with?.ref).toBe("${{ github.sha }}");
    }
    expect(files.join("\n")).not.toMatch(/^\s*ref:\s*$/m);
  });

  it("standard sync refuses a branch before it writes a file, and --ref refuses one too", () => {
    const dir = tmp("pin-");
    expect(() =>
      standardSync({
        dir,
        standard: repo,
        values: { engineRef: "main" },
        write: true,
      }),
    ).toThrow("`engineRef` must be a commit (40 hex characters)");
    expect(fs.existsSync(path.join(dir, ".github"))).toBe(false);
    expect(() =>
      standardSync({ dir, standard: repo, ref: "v1", write: true }),
    ).toThrow(/--ref `v1` is not a commit \(40 hex characters\)/);
  });

  it("standard check names the value at the config instead of comparing a file", () => {
    const dir = tmp("pin-check-");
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
    expect(report.findings.map((f) => `${f.path}: ${f.message}`)).toEqual([
      expect.stringContaining(
        "orchestrator.config.ts: `engineRef` must be a commit",
      ),
    ]);
  });
});
