import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import {
  ENGINE_REPO,
  bumpBranch,
  bumpIncomplete,
  declaredRange,
  openBumpPrs,
  planBump,
  renderBump,
  restGithub,
  rewritePins,
  rewriteValuePin,
  widenRange,
  type BumpGithub,
} from "../src/fleet/bump.ts";
import { parseVersion } from "../src/replica/engine-range.ts";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { withOrgListing } from "./helpers/fake-listing.ts";

/**
 * `orchestrator fleet bump`: one release, every repository's caller pins. The
 * GitHub seam is faked in memory; nothing here can push anywhere, and the test
 * asserts which writes the fake saw.
 */
const OLD = "1".repeat(40);
const NEW = "9".repeat(40);
const TAG = "v1.26.0";

const CALLER = (
  uses: string,
  ref: string,
  comment = "# v1.25.0",
) => `name: Orchestrator
on: workflow_dispatch
jobs:
  deploy:
    uses: clankerlabs/HQ/.github/workflows/orchestrator-deploy.yml@${uses} ${comment}
    with:
      action: infra-deploy
      orchestrator_ref: ${ref} ${comment}
      other: unchanged
`;

interface FakeRepo {
  defaultBranch?: string;
  branches?: Record<string, string>;
  files?: Record<string, string>;
  down?: string;
  openPull?: string;
}

function fakeBump(repos: Record<string, FakeRepo>) {
  const writes: { op: string; repo: string; detail?: unknown }[] = [];
  // Branches this fake's own writes made: a branch outlives the run that created it.
  const created = new Set<string>();
  const exists = (repo: string, branch: string) =>
    repos[repo]?.branches?.[branch] !== undefined ||
    created.has(`${repo}#${branch}`);
  const gh: BumpGithub = {
    async tagCommit(repo, tag) {
      if (repo === ENGINE_REPO && tag === TAG) return NEW;
      throw new Error(`no tag ${tag}`);
    },
    async defaultBranch(repo) {
      return repos[repo]!.defaultBranch ?? "main";
    },
    async branchHead(repo, branch) {
      const r = repos[repo];
      if (!r || r.down) throw new Error(r?.down ?? `${repo} -> HTTP 404`);
      const sha = r.branches?.[branch];
      if (!sha) throw new Error(`${repo} has no branch ${branch}`);
      return sha;
    },
    async listDir(repo, _ref, dir) {
      return Object.keys(repos[repo]!.files ?? {}).filter(
        (f) => path.posix.dirname(f) === dir,
      );
    },
    async readFile(repo, _ref, file) {
      return repos[repo]!.files?.[file];
    },
    async findPull(repo) {
      return repos[repo]!.openPull;
    },
    async branchExists(repo, branch) {
      return exists(repo, branch);
    },
    async createBranch(repo, branch, from) {
      // What GitHub answers for a ref that is already there.
      if (exists(repo, branch))
        throw new Error(`POST /repos/${repo}/git/refs -> HTTP 422`);
      created.add(`${repo}#${branch}`);
      writes.push({ op: "branch", repo, detail: { branch, from } });
    },
    async resetBranch(repo, branch, to) {
      if (!exists(repo, branch))
        throw new Error(
          `PATCH /repos/${repo}/git/refs/heads/${branch} -> HTTP 422`,
        );
      writes.push({ op: "reset", repo, detail: { branch, to } });
    },
    async writeFile(repo, branch, file, content, message) {
      writes.push({
        op: "write",
        repo,
        detail: { branch, file, content, message },
      });
    },
    async openPull(repo, pr) {
      writes.push({ op: "pull", repo, detail: pr });
      return `https://github.com/${repo}/pull/7`;
    },
  };
  return { gh, writes };
}

function fleetFile(lines: string): string {
  const dir = tempDir("bump-");
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, `version: 1\nhost: ./hosts/h.yml\nrepos:\n${lines}`);
  return file;
}
const entry = (slug: string, extra = "") =>
  `  - url: ${slug}\n    ref: main\n    access:\n      github:\n        org: ${slug.split("/")[0]}\n${extra}`;

const FLEET = {
  "acme/api": {
    branches: { main: "a1" + "0".repeat(38) },
    files: {
      ".github/workflows/release.yml": CALLER(OLD, OLD),
      ".github/workflows/ci.yml": "name: ci\non: push\njobs: {}\n",
    },
  },
  "acme/web": {
    branches: { main: "b2" + "0".repeat(38) },
    files: { ".github/workflows/deploy.yml": CALLER(NEW, NEW, "# v1.26.0") },
  },
  "acme/lib": {
    branches: { main: "c3" + "0".repeat(38) },
    files: { ".github/workflows/ci.yml": "name: ci\n" },
  },
};
const FLEET_FILE = () =>
  fleetFile(
    entry("acme/api") +
      entry("acme/web") +
      entry("acme/lib") +
      entry("acme/dark") +
      entry("acme/off", "    enabled: false\n"),
  );

describe("rewriting a caller's pins", () => {
  it("moves every engine uses: and orchestrator_ref: to the release's commit and says which release in the comment", () => {
    const r = rewritePins("w.yml", CALLER(OLD, OLD), NEW, TAG);
    assert.deepEqual(r.changes, [
      { file: "w.yml", line: 5, from: OLD, to: NEW },
      { file: "w.yml", line: 8, from: OLD, to: NEW },
    ]);
    assert.ok(
      r.text.includes(`orchestrator-deploy.yml@${NEW} # v1.26.0`),
      r.text,
    );
    assert.ok(r.text.includes(`orchestrator_ref: ${NEW} # v1.26.0`), r.text);
    assert.ok(r.text.includes("other: unchanged"), r.text);
    assert.ok(!r.text.includes(OLD), r.text);
  });

  it("also moves a float and a step's composite action, and leaves a computed ref and other actions alone", () => {
    const text = [
      "steps:",
      "  - uses: clankerlabs/HQ/.github/actions/static-site@v1",
      `  - uses: actions/checkout@${OLD}`,
      "  with:",
      "    orchestrator_ref: ${{ inputs.orchestrator_ref || github.sha }}",
      '    orchestrator_ref: "v1"',
      "",
    ].join("\n");
    const r = rewritePins("w.yml", text, NEW, TAG);
    assert.deepEqual(
      r.changes.map((c) => [c.line, c.from]),
      [
        [2, "v1"],
        [6, "v1"],
      ],
    );
    assert.ok(r.text.includes(`actions/checkout@${OLD}`), r.text);
    assert.ok(
      r.text.includes("${{ inputs.orchestrator_ref || github.sha }}"),
      r.text,
    );
  });

  it("changes nothing for a repository already on the release", () => {
    assert.deepEqual(
      rewritePins("w.yml", CALLER(NEW, NEW, "# v1.26.0"), NEW, TAG).changes,
      [],
    );
  });
});

describe("the engine range in a bump", () => {
  it("reads the range from either file's text, and raises only an excluded upper bound", () => {
    assert.equal(
      declaredRange(
        ".devcontainer/devcontainer.json",
        '{"engine": ">=1.0.0 <1.26.0"}',
      ),
      ">=1.0.0 <1.26.0",
    );
    assert.equal(
      declaredRange(
        "infra/orchestrator.config.ts",
        'engine: ">=1.0.0 <2.0.0",',
      ),
      ">=1.0.0 <2.0.0",
    );
    const v = parseVersion(TAG)!;
    assert.equal(widenRange(">=1.0.0 <1.26.0", v), ">=1.0.0 <2.0.0");
    assert.equal(widenRange(">=1.27.0 <2.0.0", v), undefined); // the release is BELOW the lower bound
    assert.equal(widenRange("=1.25.0", v), undefined);
  });
});

describe("planning a bump", () => {
  it("lists every entry: the files and pins to write, up-to-date, no callers, unreachable and disabled, and writes nothing", async () => {
    const { gh, writes } = fakeBump({
      ...FLEET,
      "acme/dark": { down: "GET /repos/acme/dark -> HTTP 404" },
      "acme/off": { branches: { main: "d4" + "0".repeat(38) }, files: {} },
    });
    const plan = await planBump({
      fleetFile: FLEET_FILE(),
      to: TAG,
      github: gh,
    });
    assert.equal(plan.sha, NEW);
    assert.deepEqual(
      plan.repos.map((r) => [r.slug, r.status]),
      [
        ["acme/api", "bump"],
        ["acme/web", "up-to-date"],
        ["acme/lib", "no-callers"],
        ["acme/dark", "unreachable"],
        ["acme/off (disabled)", "no-callers"],
      ],
    );
    const api = plan.repos[0]!;
    if (api.status !== "bump") throw new Error("unreachable");
    assert.deepEqual(
      api.files.map((f) => f.file),
      [".github/workflows/release.yml"],
    );
    assert.equal(api.base, "main");
    const text = renderBump(plan, undefined);
    assert.ok(text.includes("dry run, nothing is written"), text);
    assert.ok(
      text.includes(
        ".github/workflows/release.yml:5  111111111111 -> 999999999999",
      ),
      text,
    );
    assert.ok(
      text.includes(
        "acme/dark: UNREACHABLE — GET /repos/acme/dark -> HTTP 404",
      ),
      text,
    );
    assert.ok(
      text.includes("acme/off (disabled): no caller workflow pins the engine"),
      text,
    );
    assert.equal(bumpIncomplete(plan, undefined), true); // an unreachable repository is not a clean bump
    assert.deepEqual(writes, []);
  });

  it("lists a repository --repos leaves out as not selected, not nothing", async () => {
    const { gh } = fakeBump(FLEET);
    const plan = await planBump({
      fleetFile: fleetFile(entry("acme/api") + entry("acme/web")),
      to: TAG,
      github: gh,
      only: ["acme/web"],
    });
    assert.deepEqual(
      plan.repos.map((r) => [r.slug, r.status]),
      [
        ["acme/api", "not-selected"],
        ["acme/web", "up-to-date"],
      ],
    );
  });

  it("blocks a repository whose declared range excludes the release, and raises the bound with --widen-range", async () => {
    const files = {
      ".github/workflows/release.yml": CALLER(OLD, OLD),
      ".devcontainer/devcontainer.json":
        '{ "customizations": { "orchestrator": { "engine": ">=1.20.0 <1.26.0" } } }\n',
    };
    const repos = {
      "acme/api": { branches: { main: "a1" + "0".repeat(38) }, files },
    };
    const file = fleetFile(entry("acme/api"));
    const blocked = await planBump({
      fleetFile: file,
      to: TAG,
      github: fakeBump(repos).gh,
    });
    assertParts(blocked.repos[0], { status: "blocked" });
    assert.ok(
      (blocked.repos[0] as { reason: string }).reason.includes(
        ".devcontainer/devcontainer.json declares engine >=1.20.0 <1.26.0, which excludes v1.26.0",
      ),
    );
    assert.equal(bumpIncomplete(blocked, undefined), true);

    const widened = await planBump({
      fleetFile: file,
      to: TAG,
      github: fakeBump(repos).gh,
      widenRange: true,
    });
    const r = widened.repos[0]!;
    if (r.status !== "bump") throw new Error("expected a bump");
    const dev = r.files.find(
      (f) => f.file === ".devcontainer/devcontainer.json",
    )!;
    assert.deepEqual(dev.range, {
      from: ">=1.20.0 <1.26.0",
      to: ">=1.20.0 <2.0.0",
    });
    assert.ok(dev.text.includes(">=1.20.0 <2.0.0"), dev.text);
  });

  it("leaves a range that already contains the release alone", async () => {
    const files = {
      ".github/workflows/release.yml": CALLER(OLD, OLD),
      "infra/orchestrator.config.ts":
        'export default orchestrator.app({ name: "x", engine: ">=1.0.0 <2.0.0" });\n',
    };
    const plan = await planBump({
      fleetFile: fleetFile(entry("acme/api")),
      to: TAG,
      github: fakeBump({
        "acme/api": { branches: { main: "a1" + "0".repeat(38) }, files },
      }).gh,
    });
    const r = plan.repos[0]!;
    if (r.status !== "bump") throw new Error("expected a bump");
    assert.deepEqual(
      r.files.map((f) => f.file),
      [".github/workflows/release.yml"],
    );
  });

  it("refuses a tag that does not exist, and a --to that is not a release", async () => {
    const { gh } = fakeBump(FLEET);
    await assert.rejects(
      planBump({ fleetFile: FLEET_FILE(), to: "v9.9.9", github: gh }),
      { message: /cannot resolve release v9\.9\.9/ },
    );
    await assert.rejects(
      planBump({ fleetFile: FLEET_FILE(), to: "main", github: gh }),
      { message: /not a release tag/ },
    );
    await assert.rejects(
      planBump({ fleetFile: FLEET_FILE(), to: "v1.2.3+build", github: gh }),
      { message: /not a release tag/ },
    );
  });

  it("branches from the default branch when an entry pins a commit", async () => {
    const { gh } = fakeBump({
      "acme/api": {
        defaultBranch: "trunk",
        branches: { trunk: "a1" + "0".repeat(38) },
        files: FLEET["acme/api"].files,
      },
    });
    const plan = await planBump({
      fleetFile: fleetFile(
        `  - url: acme/api\n    ref: ${"e".repeat(40)}\n    access:\n      github:\n        org: acme\n`,
      ),
      to: TAG,
      github: gh,
    });
    assertParts(plan.repos[0], {
      status: "bump",
      base: "trunk",
    });
  });
});

/** A fleet whose repositories come from a `discover` rule (plus any explicit entries). */
function discoverFleet(autoJoin: "join" | "plan-only", repos = ""): string {
  const dir = tempDir("bump-");
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(
    file,
    `version: 1\nhost: ./hosts/h.yml\n${repos ? `repos:\n${repos}` : ""}discover:\n  - org: acme\n    topic: orchestrator\n    autoJoin: ${autoJoin}\n    access:\n      github:\n        org: acme\n`,
  );
  return file;
}

const ORG = [
  { name: "api", topics: ["orchestrator"] },
  { name: "tagged", topics: ["orchestrator", "other"] },
  { name: "untagged", topics: ["other"] },
];
const DISCOVER_REPOS = {
  ...FLEET,
  "acme/tagged": {
    branches: { main: "e5" + "0".repeat(38) },
    files: { ".github/workflows/release.yml": CALLER(OLD, OLD) },
  },
};

describe("planning a bump over discovered entries", () => {
  it("includes the repositories a faked organisation lists by topic, marked discovered, beside the explicit ones", async () => {
    const { gh, writes } = fakeBump(DISCOVER_REPOS);
    const org = withOrgListing(undefined, "acme", ORG);
    const plan = await planBump({
      fleetFile: discoverFleet("join", entry("acme/web")),
      to: TAG,
      github: gh,
      fetchText: org.fetchText,
      env: {},
    });
    assert.deepEqual(
      plan.repos.map((r) => [r.slug, r.status, r.source]),
      [
        ["acme/web", "up-to-date", "explicit"],
        // the listing also names api (topic orchestrator): a discovered entry like any other
        ["acme/api", "bump", "discovered"],
        ["acme/tagged", "bump", "discovered"],
      ],
    );
    assert.equal(plan.discovery?.length, 1);
    assertParts(plan.discovery![0], {
      status: "ok",
      joined: ["acme/api", "acme/tagged"],
    });
    assert.equal(plan.discovery![0]!.joined.length, 2);
    const text = renderBump(plan, undefined);
    assert.ok(
      text.includes("acme/tagged [discovered]: 1 file(s) on main"),
      text,
    );
    assert.ok(
      text.includes("discover acme topic orchestrator: 2 found, 2 joined"),
      text,
    );
    assert.equal(bumpIncomplete(plan, undefined), false);
    assert.deepEqual(writes, []);
  });

  it("opens a pull request for a discovered repository, and an explicit entry for the same repository wins", async () => {
    const { gh, writes } = fakeBump(DISCOVER_REPOS);
    const plan = await planBump({
      fleetFile: discoverFleet("join", entry("acme/api")),
      to: TAG,
      github: gh,
      fetchText: withOrgListing(undefined, "acme", ORG).fetchText,
      env: {},
    });
    assert.deepEqual(
      plan.repos.map((r) => [r.slug, r.source]),
      [
        ["acme/api", "explicit"],
        ["acme/tagged", "discovered"],
      ],
    );
    const outcomes = await openBumpPrs(plan, gh);
    assert.deepEqual(
      outcomes.map((o) => [o.slug, o.result]),
      [
        ["acme/api", "opened"],
        ["acme/tagged", "opened"],
      ],
    );
    assert.deepEqual(
      writes.filter((w) => w.op === "pull").map((w) => w.repo),
      ["acme/api", "acme/tagged"],
    );
  });

  it("lists what a plan-only rule found as pending: not bumped, not silent", async () => {
    const { gh } = fakeBump(DISCOVER_REPOS);
    const plan = await planBump({
      fleetFile: discoverFleet("plan-only", entry("acme/web")),
      to: TAG,
      github: gh,
      fetchText: withOrgListing(undefined, "acme", ORG).fetchText,
      env: {},
    });
    assert.deepEqual(
      plan.repos.map((r) => [r.slug, r.status, r.source]),
      [
        ["acme/web", "up-to-date", "explicit"],
        ["acme/api", "pending", "discovered"],
        ["acme/tagged", "pending", "discovered"],
      ],
    );
    assert.ok(
      renderBump(plan, undefined).includes(
        "acme/tagged [discovered]: found by a discover rule, not joined",
      ),
    );
    assert.equal(bumpIncomplete(plan, undefined), false);
  });

  it("reports an unreachable listing per rule, still plans the explicit entries, and counts the bump as incomplete", async () => {
    const { gh } = fakeBump(DISCOVER_REPOS);
    const plan = await planBump({
      fleetFile: discoverFleet("join", entry("acme/web")),
      to: TAG,
      github: gh,
      fetchText: withOrgListing(undefined, "acme", ORG, { status: 502 })
        .fetchText,
      env: {},
    });
    assert.deepEqual(
      plan.repos.map((r) => [r.slug, r.status]),
      [["acme/web", "up-to-date"]],
    );
    assertParts(plan.discovery![0], {
      status: "unreachable",
    });
    assert.ok(
      renderBump(plan, undefined).includes(
        "discover acme topic orchestrator: UNREACHABLE",
      ),
    );
    assert.ok(renderBump(plan, undefined).includes("nothing removed"));
    assert.equal(bumpIncomplete(plan, undefined), true);
  });

  it("reports every rule unreachable when the run has no listing seam, instead of reading nothing", async () => {
    const { gh } = fakeBump(DISCOVER_REPOS);
    const plan = await planBump({
      fleetFile: discoverFleet("join"),
      to: TAG,
      github: gh,
    });
    assert.deepEqual(plan.repos, []);
    assertParts(plan.discovery![0], {
      status: "unreachable",
    });
    assert.equal(bumpIncomplete(plan, undefined), true);
  });

  it("the verb lists discovered repositories through the same GitHub seam and exits 1 on an unreachable rule", async () => {
    const org = withOrgListing(undefined, "acme", ORG, { status: 502 });
    const io: Io = {
      out: () => undefined,
      err: () => undefined,
      env: {},
      containerDeps: {
        fetch: async (url: string) => {
          if (/\/orgs\/acme\/repos/.test(url)) {
            try {
              return new Response(await org.fetchText(url, {}));
            } catch (e) {
              const m = /HTTP (\d+)/.exec((e as Error).message);
              return new Response("", { status: Number(m?.[1] ?? 500) });
            }
          }
          if (url.endsWith(`/repos/${ENGINE_REPO}/git/ref/tags/${TAG}`))
            return new Response(
              JSON.stringify({ object: { type: "commit", sha: NEW } }),
            );
          return new Response("{}", { status: 404 });
        },
      } as unknown as Io["containerDeps"],
    };
    const out: string[] = [];
    io.out = (s) => out.push(s);
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--fleet", discoverFleet("join")],
        io,
      ),
      1,
    );
    assert.ok(
      out.join("\n").includes("discover acme topic orchestrator: UNREACHABLE"),
    );
    assert.ok(org.listCalls.length > 0);
  });
});

describe("opening the pull requests", () => {
  it("opens ONE branch and ONE pull request per repository, a commit per file, from the repository's own base", async () => {
    const { gh, writes } = fakeBump({
      "acme/api": {
        ...FLEET["acme/api"],
        files: {
          ...FLEET["acme/api"].files,
          ".github/workflows/second.yml": CALLER(OLD, OLD),
        },
      },
      "acme/web": FLEET["acme/web"],
    });
    const plan = await planBump({
      fleetFile: fleetFile(entry("acme/api") + entry("acme/web")),
      to: TAG,
      github: gh,
    });
    const outcomes = await openBumpPrs(plan, gh);
    assert.deepEqual(outcomes, [
      {
        slug: "acme/api",
        result: "opened",
        url: "https://github.com/acme/api/pull/7",
      },
    ]);
    assert.deepEqual(
      writes.map((w) => `${w.op} ${w.repo}`),
      ["branch acme/api", "write acme/api", "write acme/api", "pull acme/api"],
    );
    assert.deepEqual(writes[0]!.detail, {
      branch: bumpBranch(TAG),
      from: "a1" + "0".repeat(38),
    });
    const pull = writes[3]!.detail as {
      head: string;
      base: string;
      title: string;
      body: string;
    };
    assertParts(pull, {
      head: "orchestrator/bump-v1.26.0",
      base: "main",
      title: "chore(deps): move orchestrator to v1.26.0",
    });
    assert.ok(pull.body.includes(NEW), pull.body);
    assert.ok(pull.body.includes("release.yml"), pull.body);
    const wrote = writes[1]!.detail as { content: string; file: string };
    assert.ok(wrote.content.includes(`@${NEW} # v1.26.0`), wrote.content);
    // nothing for the repository that was already current
    assert.equal(
      writes.some((w) => w.repo === "acme/web"),
      false,
    );
    const text = renderBump(plan, outcomes);
    assert.ok(
      text.includes(
        "acme/api: pull request opened https://github.com/acme/api/pull/7",
      ),
      text,
    );
    assert.ok(!text.includes("dry run"), text);
  });

  it("does not open a second pull request when the branch's is still open, and reports a failure per repository", async () => {
    const repos = {
      "acme/api": {
        ...FLEET["acme/api"],
        openPull: "https://github.com/acme/api/pull/3",
      },
      "acme/lib": {
        branches: { main: "c3" + "0".repeat(38) },
        files: { ".github/workflows/x.yml": CALLER(OLD, OLD) },
      },
    };
    const { gh, writes } = fakeBump(repos);
    const failing: BumpGithub = {
      ...gh,
      async createBranch(repo, ...rest) {
        if (repo === "acme/lib") throw new Error("POST /git/refs -> HTTP 403");
        return gh.createBranch(repo, ...rest);
      },
    };
    const plan = await planBump({
      fleetFile: fleetFile(entry("acme/api") + entry("acme/lib")),
      to: TAG,
      github: failing,
    });
    const outcomes = await openBumpPrs(plan, failing);
    assert.deepEqual(outcomes, [
      {
        slug: "acme/api",
        result: "exists",
        url: "https://github.com/acme/api/pull/3",
      },
      {
        slug: "acme/lib",
        result: "failed",
        reason: "POST /git/refs -> HTTP 403",
      },
    ]);
    assert.deepEqual(writes, []);
    assert.equal(bumpIncomplete(plan, outcomes), true);
  });

  describe("a branch left without a pull request (bump-pr-lifecycle.ts)", () => {
    const BASE = "a1" + "0".repeat(38);
    const api = () => fleetFile(entry("acme/api")).toString();

    it("a run that died after it created the branch is resumed by the next one: the branch is reset to the base and the pull request is opened", async () => {
      const { gh, writes } = fakeBump({ "acme/api": FLEET["acme/api"] });
      // The first run: the branch is created, then the write is refused (or the runner is killed).
      let dead = true;
      const dying: BumpGithub = {
        ...gh,
        async writeFile(...args) {
          if (dead) throw new Error("PUT /contents -> HTTP 502");
          return gh.writeFile(...args);
        },
      };
      const plan = await planBump({ fleetFile: api(), to: TAG, github: dying });
      assert.deepEqual(await openBumpPrs(plan, dying), [
        {
          slug: "acme/api",
          result: "failed",
          reason: "PUT /contents -> HTTP 502",
        },
      ]);
      assert.deepEqual(
        writes.map((w) => w.op),
        ["branch"],
      );

      // The next run finds the branch and no pull request.
      dead = false;
      const again = await planBump({
        fleetFile: api(),
        to: TAG,
        github: dying,
      });
      const outcomes = await openBumpPrs(again, dying);
      assert.deepEqual(outcomes, [
        {
          slug: "acme/api",
          result: "opened",
          url: "https://github.com/acme/api/pull/7",
        },
      ]);
      assert.deepEqual(
        writes.map((w) => w.op),
        ["branch", "reset", "write", "pull"],
      );
      assert.deepEqual(writes[1]!.detail, {
        branch: bumpBranch(TAG),
        to: BASE,
      });
      assert.equal(bumpIncomplete(again, outcomes), false);
    });

    it("a run that died after the files and before the pull request is resumed the same way", async () => {
      const { gh, writes } = fakeBump({ "acme/api": FLEET["acme/api"] });
      let dead = true;
      const dying: BumpGithub = {
        ...gh,
        async openPull(...args) {
          if (dead) throw new Error("POST /pulls -> HTTP 500");
          return gh.openPull(...args);
        },
      };
      const plan = await planBump({ fleetFile: api(), to: TAG, github: dying });
      assert.equal((await openBumpPrs(plan, dying))[0]!.result, "failed");
      dead = false;
      assert.equal((await openBumpPrs(plan, dying))[0]!.result, "opened");
      assert.deepEqual(
        writes.map((w) => w.op),
        ["branch", "write", "reset", "write", "pull"],
      );
    });

    it("a pull request closed unmerged leaves the branch: the next bump resets it and opens a new one", async () => {
      const { gh, writes } = fakeBump({
        "acme/api": {
          ...FLEET["acme/api"],
          // the branch of the closed pull request, on an older base
          branches: { main: BASE, [bumpBranch(TAG)]: "0d" + "0".repeat(38) },
        },
      });
      const plan = await planBump({ fleetFile: api(), to: TAG, github: gh });
      assert.deepEqual(await openBumpPrs(plan, gh), [
        {
          slug: "acme/api",
          result: "opened",
          url: "https://github.com/acme/api/pull/7",
        },
      ]);
      assert.deepEqual(
        writes.map((w) => w.op),
        ["reset", "write", "pull"],
      );
      assert.deepEqual(writes[0]!.detail, {
        branch: bumpBranch(TAG),
        to: BASE,
      });
    });

    it("an open pull request wins over the branch: nothing is reset or written", async () => {
      const { gh, writes } = fakeBump({
        "acme/api": {
          ...FLEET["acme/api"],
          branches: { main: BASE, [bumpBranch(TAG)]: "0d" + "0".repeat(38) },
          openPull: "https://github.com/acme/api/pull/3",
        },
      });
      const plan = await planBump({ fleetFile: api(), to: TAG, github: gh });
      assert.deepEqual(await openBumpPrs(plan, gh), [
        {
          slug: "acme/api",
          result: "exists",
          url: "https://github.com/acme/api/pull/3",
        },
      ]);
      assert.deepEqual(writes, []);
    });

    it("a branch that cannot be reset is a failure with GitHub's answer, and nothing is written on it", async () => {
      const { gh, writes } = fakeBump({
        "acme/api": {
          ...FLEET["acme/api"],
          branches: { main: BASE, [bumpBranch(TAG)]: "0d" + "0".repeat(38) },
        },
      });
      const refusing: BumpGithub = {
        ...gh,
        async resetBranch() {
          throw new Error("PATCH /git/refs -> HTTP 403");
        },
      };
      const plan = await planBump({
        fleetFile: api(),
        to: TAG,
        github: refusing,
      });
      assert.deepEqual(await openBumpPrs(plan, refusing), [
        {
          slug: "acme/api",
          result: "failed",
          reason: "PATCH /git/refs -> HTTP 403",
        },
      ]);
      assert.deepEqual(writes, []);
    });
  });
});

describe("GitHub's REST API behind the seam", () => {
  const A = "a".repeat(40);
  it("resolves an annotated tag to its commit, sends the caller's token, and writes only to the paths a bump needs", async () => {
    const ff = fakeFetch([
      (c) =>
        c.url.endsWith("/git/ref/tags/v1.26.0")
          ? { body: { object: { type: "tag", sha: "t".repeat(40) } } }
          : undefined,
      (c) =>
        c.url.endsWith(`/git/tags/${"t".repeat(40)}`)
          ? { body: { object: { sha: A } } }
          : undefined,
      (c) =>
        c.url.includes("/contents/.github/workflows?ref=")
          ? {
              body: [
                { type: "file", path: ".github/workflows/a.yml" },
                { type: "dir", path: ".github/workflows/sub" },
              ],
            }
          : undefined,
      (c) =>
        c.url.includes("/contents/missing?ref=")
          ? { status: 404, body: {} }
          : undefined,
      (c) =>
        c.method === "GET" && c.url.includes("/contents/f.yml?ref=bump")
          ? { body: { sha: "blob1" } }
          : undefined,
      (c) => (c.method === "PUT" ? { status: 200, body: {} } : undefined),
      (c) =>
        c.method === "POST" && c.url.endsWith("/git/refs")
          ? { status: 201, body: {} }
          : undefined,
      (c) =>
        c.method === "POST" && c.url.endsWith("/pulls")
          ? {
              status: 201,
              body: { html_url: "https://github.com/acme/api/pull/1" },
            }
          : undefined,
      (c) => (c.url.includes("/pulls?state=open") ? { body: [] } : undefined),
    ]);
    const gh = restGithub(ff.fetch, "tok");
    assert.equal(await gh.tagCommit(ENGINE_REPO, "v1.26.0"), A);
    assert.deepEqual(await gh.listDir("acme/api", A, ".github/workflows"), [
      ".github/workflows/a.yml",
    ]);
    assert.equal(await gh.readFile("acme/api", A, "missing"), undefined);
    assert.equal(
      await gh.findPull("acme/api", "orchestrator/bump-v1.26.0"),
      undefined,
    );
    await gh.createBranch("acme/api", "bump", A);
    await gh.writeFile("acme/api", "bump", "f.yml", "text\n", "msg");
    assert.equal(
      await gh.openPull("acme/api", {
        head: "bump",
        base: "main",
        title: "t",
        body: "b",
      }),
      "https://github.com/acme/api/pull/1",
    );
    assert.equal(
      ff.calls.every((c) => c.headers.Authorization === "Bearer tok"),
      true,
    );
    const put = ff.calls.find((c) => c.method === "PUT")!;
    assert.deepEqual(JSON.parse(put.body!), {
      message: "msg",
      content: Buffer.from("text\n").toString("base64"),
      branch: "bump",
      sha: "blob1",
    });
    assert.deepEqual(
      ff.calls.filter((c) => c.method !== "GET").map((c) => c.method),
      ["POST", "PUT", "POST"],
    );
    assert.ok(
      ff.calls
        .find((c) => c.url.includes("pulls?state=open"))!
        .url.includes("head=acme%3Aorchestrator%2Fbump-v1.26.0"),
    );
  });

  it("reads whether a branch exists (a 404 is `no`, any other failure is raised) and resets one with a forced update", async () => {
    const ff = fakeFetch([
      (c) =>
        c.method === "GET" && c.url.endsWith("/git/ref/heads/orchestrator/bump")
          ? { body: { object: { sha: A } } }
          : undefined,
      (c) =>
        c.method === "GET" && c.url.endsWith("/git/ref/heads/gone")
          ? { status: 404, body: {} }
          : undefined,
      (c) =>
        c.method === "GET" && c.url.endsWith("/git/ref/heads/denied")
          ? { status: 403, body: {} }
          : undefined,
      (c) => (c.method === "PATCH" ? { body: {} } : undefined),
    ]);
    const gh = restGithub(ff.fetch, "tok");
    assert.equal(await gh.branchExists("acme/api", "orchestrator/bump"), true);
    assert.equal(await gh.branchExists("acme/api", "gone"), false);
    await assert.rejects(gh.branchExists("acme/api", "denied"), {
      message: /GET \/repos\/acme\/api\/git\/ref\/heads\/denied -> HTTP 403/,
    });
    await gh.resetBranch("acme/api", "orchestrator/bump", A);
    const patch = ff.calls.find((c) => c.method === "PATCH")!;
    assert.equal(
      patch.url,
      "https://api.github.com/repos/acme/api/git/refs/heads/orchestrator/bump",
    );
    assert.deepEqual(JSON.parse(patch.body!), { sha: A, force: true });
  });

  it("raises a failure with the method, path and status", async () => {
    const gh = restGithub(
      fakeFetch([() => ({ status: 403, body: {} })]).fetch,
      undefined,
    );
    await assert.rejects(gh.defaultBranch("acme/api"), {
      message: /GET \/repos\/acme\/api -> HTTP 403/,
    });
  });
});

describe("orchestrator fleet bump (the verb)", () => {
  function verb(env: NodeJS.ProcessEnv, github: Record<string, FakeRepo>) {
    const ff = fakeFetch([
      (c) =>
        c.url.endsWith(`/repos/${ENGINE_REPO}/git/ref/tags/${TAG}`)
          ? { body: { object: { type: "commit", sha: NEW } } }
          : undefined,
      (c) => {
        const m = /\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/(.+)$/.exec(c.url);
        const sha = m && github[m[1]!]?.branches?.[m[2]!];
        return sha
          ? { body: { object: { sha } } }
          : m
            ? { status: 404, body: {} }
            : undefined;
      },
      (c) => {
        const m = /\/repos\/([^/]+\/[^/]+)\/contents\/([^?]+)\?ref=/.exec(
          c.url,
        );
        if (!m) return undefined;
        const repo = github[m[1]!];
        const p = decodeURIComponent(m[2]!);
        if (p === ".github/workflows")
          return {
            body: Object.keys(repo?.files ?? {}).map((f) => ({
              type: "file",
              path: f,
            })),
          };
        const text =
          repo?.files?.[p] ?? (p.startsWith(".github/") ? "" : undefined);
        if (text === undefined) return { status: 404, body: {} };
        // the raw media type answers the text; the JSON one (a write's lookup) the blob
        return c.headers.Accept === "application/vnd.github.raw+json"
          ? { body: text }
          : { body: { sha: "blob" } };
      },
      (c) =>
        c.method === "GET" && c.url.includes("/pulls?state=open")
          ? { body: [] }
          : undefined,
      (c) =>
        c.method === "POST"
          ? {
              status: 201,
              body: { html_url: "https://github.com/acme/api/pull/9" },
            }
          : undefined,
      (c) => (c.method === "PUT" ? { body: {} } : undefined),
      (c) =>
        c.method === "GET" && c.url.includes("/contents/")
          ? { body: { sha: "blob" } }
          : undefined,
    ]);
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env,
      containerDeps: { fetch: ff.fetch } as unknown as Io["containerDeps"],
    };
    return { io, out, err, calls: ff.calls };
  }
  const one = {
    "acme/api": {
      branches: { main: "a1" + "0".repeat(38) },
      files: FLEET["acme/api"].files,
    },
  };

  it("is a dry run by default: it lists the files and pins and makes no write call", async () => {
    const v = verb({}, one);
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--fleet", fleetFile(entry("acme/api"))],
        v.io,
      ),
      0,
    );
    assert.ok(v.out.join("\n").includes("dry run"));
    assert.ok(v.out.join("\n").includes("acme/api: 1 file(s) on main"));
    assert.deepEqual(
      v.calls.filter((c) => c.method !== "GET"),
      [],
    );
  });

  it("opens the pull requests only with --open-prs and a token, and refuses --open-prs without one or with --dry-run", async () => {
    const file = fleetFile(entry("acme/api"));
    const none = verb({}, one);
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--fleet", file, "--open-prs"],
        none.io,
      ),
      2,
    );
    assert.ok(none.err.join("\n").includes("FACTORY_GITHUB_TOKEN"));
    const both = verb({ FACTORY_GITHUB_TOKEN: "t" }, one);
    assert.equal(
      await run(
        [
          "fleet",
          "bump",
          "--to",
          TAG,
          "--fleet",
          file,
          "--open-prs",
          "--dry-run",
        ],
        both.io,
      ),
      2,
    );
    const v = verb({ FACTORY_GITHUB_TOKEN: "tok" }, one);
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--fleet", file, "--open-prs"],
        v.io,
      ),
      0,
    );
    assert.ok(
      v.out
        .join("\n")
        .includes("pull request opened https://github.com/acme/api/pull/9"),
    );
    assert.deepEqual(
      v.calls.filter((c) => c.method !== "GET").map((c) => c.method),
      ["POST", "PUT", "POST"],
    );
    assert.equal(
      await run(["fleet", "bump", "--fleet", file], verb({}, one).io),
      2,
    );
  });

  it("exits 1 when a repository could not be read, and says so", async () => {
    const v = verb({}, one);
    assert.equal(
      await run(
        [
          "fleet",
          "bump",
          "--to",
          TAG,
          "--fleet",
          fleetFile(entry("acme/api") + entry("acme/gone")),
        ],
        v.io,
      ),
      1,
    );
    assert.ok(v.out.join("\n").includes("acme/gone: UNREACHABLE"));
  });
});

describe("the pins a repository keeps outside its `uses:` lines", () => {
  const PKG = (pin: string) =>
    `{\n  "name": "api",\n  "dependencies": {\n    "@acme/common": "github:clankerlabs/HQ#${pin}&path:packages/common",\n    "express": "^5.0.0"\n  }\n}\n`;
  const ENV_CALLER = (pin: string) => `name: Deploy
on: push
env:
  ENGINE_REF: ${pin} # v1.25.0
  TOOLKIT_REF: "${pin}"
jobs:
  runtime:
    uses: ./.github/workflows/runtime-deploy.yml
    with:
      engine_ref: ${pin}
  other:
    runs-on: ubuntu-latest
    env:
      SOME_REF: main
    steps:
      - uses: ./.github/actions/checkout-toolkit
        with:
          ref: \${{ env.ENGINE_REF }}
`;

  it("rewrites an ENGINE_REF/TOOLKIT_REF env value and an engine_ref input that are commits, and nothing else", () => {
    const r = rewritePins("deploy.yml", ENV_CALLER(OLD), NEW, TAG);
    assert.deepEqual(
      r.changes.map((c) => c.line),
      [4, 5, 10],
    );
    assert.ok(r.text.includes(`  ENGINE_REF: ${NEW} # ${TAG}`), r.text);
    assert.ok(r.text.includes(`  TOOLKIT_REF: ${NEW} # ${TAG}`), r.text);
    assert.ok(r.text.includes(`      engine_ref: ${NEW} # ${TAG}`), r.text);
    assert.ok(r.text.includes("SOME_REF: main"), r.text);
    assert.ok(r.text.includes("ref: ${{ env.ENGINE_REF }}"), r.text);
    // a second pass over the rewritten text (the pin AND the comment in place) changes nothing
    assert.deepEqual(rewritePins("deploy.yml", r.text, NEW, TAG).changes, []);
  });

  it("moves the root package.json's dependency on the engine repository in both forms pnpm writes, and names the lockfile", async () => {
    const { dependencyPins, rewriteDependencyPins, lockedDependencyCommit } =
      await import("../src/fleet/dependency-pin.ts");
    assert.deepEqual(dependencyPins(PKG(OLD)), [
      { name: "@acme/common", pin: OLD, path: "packages/common" },
    ]);
    const plus = PKG(OLD).replace(
      `"express"`,
      `"@acme/ui": "git+https://github.com/clankerlabs/HQ.git#main&path:packages/ui",\n    "express"`,
    );
    assert.deepEqual(
      dependencyPins(plus).map((d) => d.pin),
      [OLD, "main"],
    );
    const r = rewriteDependencyPins("package.json", plus, NEW);
    assert.deepEqual(
      r.changes.map((c) => `${c.name}:${c.from.slice(0, 4)}`),
      ["@acme/common:1111", "@acme/ui:main"],
    );
    assert.ok(
      r.text.includes(
        `"@acme/common": "github:clankerlabs/HQ#${NEW}&path:packages/common"`,
      ),
      r.text,
    );
    assert.ok(
      r.text.includes(
        `"@acme/ui": "git+https://github.com/clankerlabs/HQ.git#${NEW}&path:packages/ui"`,
      ),
      r.text,
    );
    assert.ok(r.text.includes(`"express": "^5.0.0"`), r.text);
    // a repository that is not the engine's is nobody's business
    assert.deepEqual(
      dependencyPins(`{"dependencies":{"x":"github:someone/else#${OLD}"}}`),
      [],
    );
    const lock = `packages:\n\n  '@acme/common@git+https://git@github.com:clankerlabs/HQ.git#${OLD}&path:packages/common':\n    resolution: {commit: ${OLD}, path: packages/common, repo: git@github.com:clankerlabs/HQ.git, type: git}\n    version: 0.0.0\n`;
    assert.equal(lockedDependencyCommit(lock, "packages/common"), OLD);
    assert.equal(lockedDependencyCommit(lock, "packages/ui"), undefined);
  });

  it("plans the package.json beside the workflows, tells the lockfile apart, and counts a repository pinned by its dependency alone", async () => {
    const { gh } = fakeBump({
      "acme/api": {
        branches: { main: "a1" + "0".repeat(38) },
        files: {
          ".github/workflows/deploy.yml": ENV_CALLER(OLD),
          "package.json": PKG(OLD),
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        },
      },
      "acme/pkg": {
        branches: { main: "b2" + "0".repeat(38) },
        files: { "package.json": PKG(OLD) },
      },
    });
    const plan = await planBump({
      fleetFile: fleetFile(entry("acme/api") + entry("acme/pkg")),
      to: TAG,
      github: gh,
    });
    const api = plan.repos[0]!;
    assert.equal(api.status, "bump");
    if (api.status !== "bump") return;
    assert.deepEqual(
      api.files.map((f) => f.file),
      [".github/workflows/deploy.yml", "package.json"],
    );
    const pkg = api.files[1]!;
    assert.deepEqual(pkg.dependencies, [
      { file: "package.json", name: "@acme/common", from: OLD, to: NEW },
    ]);
    assert.equal(pkg.lockfile, "pnpm-lock.yaml");
    const text = renderBump(plan, undefined);
    assert.ok(
      text.includes("package.json  @acme/common  111111111111 -> 999999999999"),
      text,
    );
    assert.ok(
      text.includes("then: pnpm install (refreshes pnpm-lock.yaml)"),
      text,
    );
    // no lockfile beside it: nothing to refresh
    const pkgOnly = plan.repos[1]!;
    assert.equal(pkgOnly.status, "bump");
    if (pkgOnly.status === "bump")
      assert.deepEqual(
        pkgOnly.files.map((f) => [f.file, f.lockfile]),
        [["package.json", undefined]],
      );
  });

  it("bumps ONE checkout in place with --dir: a dry run first, the files written with --write, the tag resolved or given as --sha", async () => {
    const dir = tempDir("bump-local-");
    fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".github", "workflows", "deploy.yml"),
      ENV_CALLER(OLD),
    );
    fs.writeFileSync(path.join(dir, "package.json"), PKG(OLD));
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    const io = (env: NodeJS.ProcessEnv = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const ff = fakeFetch([
        (c) =>
          c.url.endsWith(`/repos/${ENGINE_REPO}/git/ref/tags/${TAG}`)
            ? { body: { object: { type: "commit", sha: NEW } } }
            : undefined,
      ]);
      return {
        out,
        err,
        calls: ff.calls,
        io: {
          out: (s: string) => out.push(s),
          err: (s: string) => err.push(s),
          env,
          containerDeps: { fetch: ff.fetch } as unknown as Io["containerDeps"],
        } as Io,
      };
    };
    // dry run: the plan, nothing on disk
    const dry = io();
    assert.equal(
      await run(["fleet", "bump", "--to", TAG, "--dir", dir], dry.io),
      0,
    );
    assert.ok(
      dry.out.join("\n").includes("dry run, nothing is written (--write"),
    );
    assert.ok(
      dry.out
        .join("\n")
        .includes(`${path.basename(dir)}: 2 file(s) on the working tree`),
    );
    assert.equal(dry.calls.length, 1); // the tag lookup
    assert.equal(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
      PKG(OLD),
    );
    // --sha: no GitHub at all; --write: the files
    const wet = io();
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--dir", dir, "--write", "--sha", NEW],
        wet.io,
      ),
      0,
    );
    assert.deepEqual(wet.calls, []);
    assert.ok(wet.out.join("\n").includes("2 file(s) written in"));
    assert.ok(
      wet.out
        .join("\n")
        .includes("then: pnpm install (refreshes pnpm-lock.yaml)"),
    );
    assert.equal(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
      PKG(NEW),
    );
    assert.ok(
      fs
        .readFileSync(
          path.join(dir, ".github", "workflows", "deploy.yml"),
          "utf8",
        )
        .includes(`ENGINE_REF: ${NEW} # ${TAG}`),
    );
    // again: nothing to do
    const again = io();
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--dir", dir, "--sha", NEW],
        again.io,
      ),
      0,
    );
    assert.ok(again.out.join("\n").includes(`already on ${TAG}`));
    // the fleet form's flags are refused with --dir, and a bad --sha too
    const bad = io();
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--dir", dir, "--open-prs"],
        bad.io,
      ),
      2,
    );
    assert.equal(
      await run(
        ["fleet", "bump", "--to", TAG, "--dir", dir, "--sha", "abc"],
        bad.io,
      ),
      1,
    );
    assert.ok(bad.err.join("\n").includes("not a 40-character commit"));
  });
});

describe("the release a set renders its pipelines from", () => {
  const CONFIG = (sha: string, comment = " // v1.25.0") =>
    `export default orchestrator.app({\n  standard: {\n    profile: "repo",\n    values: {\n      engineRef: "${sha}",${comment}\n      stage: "staging",\n    },\n  },\n});\n`;

  it("moves standard.values.engineRef and says which release beside it", () => {
    const r = rewriteValuePin("orchestrator.config.ts", CONFIG(OLD), NEW, TAG);
    assert.equal(r.found, true);
    assert.deepEqual(r.changes, [
      { file: "orchestrator.config.ts", line: 5, from: OLD, to: NEW },
    ]);
    assert.ok(r.text.includes(`engineRef: "${NEW}", // ${TAG}`), r.text);
    assert.ok(r.text.includes('stage: "staging"'), r.text);
  });

  it("changes nothing for a config already on the release, and finds nothing in one without the value", () => {
    const again = rewriteValuePin("c.ts", CONFIG(NEW, " // v1.26.0"), NEW, TAG);
    assert.equal(again.found, true);
    assert.deepEqual(again.changes, []);
    assert.equal(
      rewriteValuePin("c.ts", "export default {};\n", NEW, TAG).found,
      false,
    );
  });

  it("a plan moves the config's pin and tells the person to render again", async () => {
    const { gh, writes } = fakeBump({
      "acme/api": {
        branches: { main: "a1" + "0".repeat(38) },
        files: { "orchestrator.config.ts": CONFIG(OLD) },
      },
    });
    const plan = await planBump({
      fleetFile: fleetFile(entry("acme/api")),
      to: TAG,
      github: gh,
    });
    const api = plan.repos[0]!;
    if (api.status !== "bump") throw new Error("unreachable");
    assert.deepEqual(
      api.files.map((f) => [f.file, f.render]),
      [["orchestrator.config.ts", true]],
    );
    assert.ok(
      renderBump(plan, undefined).includes("then: hq standard sync --write"),
    );
    assert.deepEqual(writes, []);
  });
});
