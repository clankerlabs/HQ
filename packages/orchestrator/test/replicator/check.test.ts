// The gate refuses each planted violation, naming its rule, and accepts a clean copy (break-then-fix).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import * as check from "../../src/replicator/lib/check.ts";
import * as verify from "../../../../scripts/verify.ts";
import { fixtureSource } from "./fixture-source.ts";

const { checkCopy, runSteps } = check;
const { plan } = verify;

const SHA = "a".repeat(40);
function copy(files = {}) {
  const dir = tempDir("cn-check-");
  const all = {
    ".replica/source.json": JSON.stringify({
      source: { tag: "v1.0.0" },
    }),
    "replica.json": JSON.stringify({
      engineRepository: "acme/clanker",
    }),
    "README.md": "# clanker\n",
    ".github/workflows/orchestrator-deploy.yml": `jobs:\n  x:\n    uses: acme/clanker/.github/actions/static-site@${SHA}\n`,
    ...files,
  };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  return dir;
}
// The names the gate refuses are derived from the source's files: a made-up source stands in for it.
const SOURCE = fixtureSource();
// The sister project's name, which the gate knows without any file of the source naming it.
const SISTER = ["clanker", "engineer"].join(".");
const rules = (dir: string) =>
  checkCopy(dir, { source: SOURCE })
    .filter((f) => f.severity === "error")
    .map((f) => f.rule);

test("a clean copy passes the static gate", () => {
  const dir = copy();
  try {
    assert.deepEqual(checkCopy(dir, { source: SOURCE }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CASES: [string, Record<string, string>][] = [
  ["the source repository", { "README.md": "see initech/CoreKit\n" }],
  [
    "the source organisation",
    { "README.md": "image ghcr.io/initech/factory-base\n" },
  ],
  ["the source brand domain", { "docs/x.md": "https://initech.io/docs\n" }],
  ["the sister project", { "docs/x.md": `a ${SISTER} tool\n` }],
  ["the maintainer's login", { NOTICE: "by peterg\n" }],
  [
    "the operator's account id",
    { "apps/a.yml": "account: fedcba9876543210fedcba9876543210\n" },
  ],
  [
    "a private key",
    {
      "keys/k.pem":
        "-----BEGIN PRIVATE KEY-----\n" +
        "A".repeat(64) +
        "\n" +
        "B".repeat(64) +
        "\n" +
        "C".repeat(64) +
        "\n",
    },
  ],
  [
    "remote uses: is not a 40-character SHA",
    {
      ".github/workflows/x.yml":
        "jobs:\n  y:\n    uses: acme/other/.github/actions/x@v4\n",
    },
  ],
  [
    "a file of this deployment is carried into the copy",
    { ".hq/factory.yml": "version: 1\n" },
  ],
  [
    "a file of this deployment is carried into the copy",
    { ".hq/hosts/dev-host.yml": "id: dev-host\n" },
  ],
  [
    "a file of this deployment is carried into the copy",
    {
      "orchestrator.config.ts":
        'export default orchestrator.app({ standard: { profile: "another-repo" } });\n',
    },
  ],
  [
    "a file of this deployment is carried into the copy",
    {
      ".github/workflows/ci.yml":
        "# orchestrator standard another-repo@1\nname: CI\n",
    },
  ],
  ["the source marker does not name a tag", { ".replica/source.json": "{}" }],
];

for (const [rule, extra] of CASES) {
  test(`refuses: ${rule} (${Object.keys(extra)[0]})`, () => {
    const dir = copy(extra);
    try {
      assert.ok(
        rules(dir).includes(rule),
        `expected ${rule}; got ${rules(dir).join(" | ")}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("the marker is required", () => {
  const dir = copy();
  try {
    rmSync(path.join(dir, ".replica"), { recursive: true, force: true });
    assert.ok(rules(dir).includes("the source marker is missing"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a remote action pinned to a full SHA is accepted, and a local reference is not checked", () => {
  const dir = copy({
    ".github/workflows/ok.yml": `jobs:\n  z:\n    uses: ./.github/workflows/orchestrator-deploy.yml\n    with:\n      orchestrator_ref: ${SHA}\n`,
  });
  try {
    assert.deepEqual(checkCopy(dir, { source: SOURCE }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A copy published into the source organisation itself: only the names that are the target owner's own are
// lifted, and the source repository is still refused by its full path.
test("a target owner lifts only its own name, and the default stays strict", () => {
  const ORG = { "docs/x.md": "image ghcr.io/initech/factory-base\n" };
  const dir = copy(ORG);
  try {
    assert.deepEqual(rules(dir), ["the source organisation"]);
    assert.deepEqual(
      checkCopy(dir, { source: SOURCE, targetOwner: "initech" }),
      [],
    );
    // the same name in another case is the same name
    assert.deepEqual(
      checkCopy(dir, { source: SOURCE, targetOwner: "Initech" }),
      [],
    );
    // another account does not lift it
    assert.deepEqual(
      checkCopy(dir, { source: SOURCE, targetOwner: "acme" }).map(
        (f) => f.rule,
      ),
      ["the source organisation"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with the source organisation as the target, every other rule still refuses", () => {
  const dir = copy({
    "a.md": "see initech/CoreKit\n",
    "b.md": "https://initech.io/docs\n",
    "c.md": "by peterg\n",
  });
  try {
    const got = checkCopy(dir, { source: SOURCE, targetOwner: "initech" }).map(
      (f) => f.rule,
    );
    assert.deepEqual(got.sort(), [
      "the maintainer's login",
      "the source brand domain",
      "the source repository",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a link is carried when it stays inside the copy; one that leaves it, or dangles, is refused", () => {
  const dir = copy({
    ".agents/skills/setup/SKILL.md": "# setup\n",
    ".claude/placeholder": "",
  });
  try {
    rmSync(path.join(dir, ".claude/placeholder"));
    symlinkSync("../.agents/skills", path.join(dir, ".claude/skills"));
    assert.deepEqual(
      checkCopy(dir),
      [],
      "the skills link is not a file of this deployment",
    );
    const outside = tempDir("cn-check-out-");
    symlinkSync(outside, path.join(dir, "elsewhere"));
    symlinkSync("../nothing", path.join(dir, ".claude/dangling"));
    assert.deepEqual(
      checkCopy(dir).map((f) => [f.rule, f.path]),
      [
        [
          "a link that leaves the copy, or points at nothing",
          ".claude/dangling",
        ],
        ["a link that leaves the copy, or points at nothing", "elsewhere"],
      ],
    );
    rmSync(outside, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a link is never followed: a file is read once, under its own path", () => {
  const dir = copy({
    ".agents/skills/setup/SKILL.md": "see https://initech.io/x\n",
  });
  try {
    mkdirSync(path.join(dir, ".claude"));
    symlinkSync("../.agents/skills", path.join(dir, ".claude/skills"));
    assert.deepEqual(
      checkCopy(dir, { source: SOURCE }).map((f) => f.path),
      [".agents/skills/setup/SKILL.md"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the copy's own environment file and CI (the hq-repo standard and its render) are carried", () => {
  const dir = copy({
    "orchestrator.config.ts":
      'export default orchestrator.app({\n  standard: {\n    profile: "hq-repo",\n  },\n});\n',
    ".github/workflows/ci.yml":
      "# orchestrator standard hq-repo@1, template ci.yml.tpl 907eadf9adaa\nname: CI\n",
  });
  try {
    assert.deepEqual(checkCopy(dir, { source: SOURCE }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the copy's own release (the standard's render) is carried, and the source's own deploy.yml is refused", () => {
  const own = copy({
    ".github/workflows/deploy.yml":
      "# orchestrator standard hq-repo@1, template deploy.yml.tpl 0bc4164767df\nname: Deploy\n",
  });
  const theirs = copy({
    ".github/workflows/deploy.yml":
      "name: Deploy\n\n# A thin caller of the standard release pipeline\n",
  });
  try {
    assert.deepEqual(rules(own), []);
    assert.deepEqual(rules(theirs), [
      "a file of this deployment is carried into the copy",
    ]);
  } finally {
    rmSync(own, { recursive: true, force: true });
    rmSync(theirs, { recursive: true, force: true });
  }
});

test("the settings and hooks of this deployment's agent folder stay out; the folder itself may exist", () => {
  for (const p of [".claude/settings.json", ".claude/hooks/x.mjs"]) {
    const dir = copy({ [p]: "{}\n" });
    try {
      assert.deepEqual(rules(dir), [
        "a file of this deployment is carried into the copy",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** A tree with the folders of a copy (no site; the landing page app is there) and their installs in place. */
function copyTree() {
  const dir = tempDir("cn-run-");
  for (const d of [
    "apps/gateway",
    "apps/client",
    "apps/hqrepo",
    "packages/coordinator",
    "packages/orchestrator",
  ]) {
    mkdirSync(path.join(dir, d, "node_modules"), { recursive: true });
  }
  return dir;
}

test("--run runs what the copy's own `pnpm run verify` runs, beside the installs", () => {
  const dir = copyTree();
  try {
    const line = (dirName: string, cmd: string, args: string[]) =>
      `${dirName === "." ? "" : dirName + ": "}${cmd} ${args.join(" ")}`;
    const isInstall = (args: string[]) => args[0] === "install";
    const verifies = plan(null, true, dir)
      .filter((s) => s.run)
      .flatMap((s) => s.cmds)
      .filter(([, args]) => args[0] !== "scripts/audit.ts")
      .map(([cmd, args, d]) => line(d ?? ".", cmd, args));
    const runs = runSteps(dir)
      .filter(([, , args]) => !isInstall(args))
      .map(([, cmd, args, d]) => line(d, cmd, args));
    // Everything verify runs for these folders, `--run` runs.
    assert.deepEqual(
      verifies.filter((v) => !runs.includes(v)),
      [],
    );
    for (const want of [
      "pnpm run lint",
      "pnpm run knip",
      "pnpm run check:format",
      "pnpm run check:schema",
      "apps/gateway: pnpm test",
      "apps/client: pnpm test",
      "apps/hqrepo: pnpm run knip",
      "apps/hqrepo: pnpm run verify",
      "packages/coordinator: node --test --test-concurrency=4 test/**/*.test.ts",
    ])
      assert.ok(runs.includes(want), `--run lacks: ${want}`);
    // Each unit that has its own lockfile is installed before it is checked.
    const installs = runSteps(dir)
      .filter(([, , args]) => isInstall(args))
      .map(([, , , d]) => d);
    assert.deepEqual(installs, [
      ".",
      "apps/gateway",
      "apps/client",
      "apps/hqrepo",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--run refuses a copy that lacks a part it is meant to check", () => {
  const dir = copyTree();
  try {
    rmSync(path.join(dir, "apps/gateway"), { recursive: true });
    assert.throws(() => runSteps(dir), /the copy has no apps\/gateway/);
    rmSync(path.join(dir, "apps/hqrepo"), { recursive: true });
    mkdirSync(path.join(dir, "apps/gateway"), { recursive: true });
    assert.throws(() => runSteps(dir), /the copy has no apps\/hqrepo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--checked-tree leaves the copy's own checks out for that very tree and no other, never the gate", () => {
  const dir = copy({ ".gitignore": "ignored\n", ignored: "still counted\n" });
  const out = path.join(tempDir("cn-tree-"), "id");
  const cli = (...args: string[]) => {
    const r = spawnSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, "../../src/replicator/check.ts"),
        dir,
        "--source",
        SOURCE,
        ...args,
      ],
      { encoding: "utf8" },
    );
    return { status: r.status, text: r.stdout + r.stderr };
  };
  try {
    assert.equal(cli("--write-tree", out).status, 0);
    const tree = readFileSync(out, "utf8").trim();
    assert.match(tree, /^[0-9a-f]{40}$/);

    const same = cli("--run", "--checked-tree", tree);
    assertParts(same, { status: 0 });
    assert.ok(same.text.includes("static gate passed"), same.text);
    assert.ok(same.text.includes("already passed its own checks"), same.text);

    // Any other tree is checked: this small copy has none of the parts the checks need, and that is an error.
    for (const change of [
      () => writeFileSync(path.join(dir, "ignored"), "changed\n"),
      () => {
        writeFileSync(path.join(dir, "ignored"), "still counted\n");
        chmodSync(path.join(dir, "README.md"), 0o755);
      },
    ]) {
      change();
      const other = cli("--run", "--checked-tree", tree);
      assert.notEqual(other.status, 0);
      assert.match(other.text, /the copy has no /);
    }
    chmodSync(path.join(dir, "README.md"), 0o644);
    writeFileSync(path.join(dir, "leak.md"), "see initech/CoreKit\n");
    assert.ok(
      cli("--run", "--checked-tree", tree).text.includes(
        "nothing is published",
      ),
    );
    assert.notEqual(cli("--run", "--checked-tree", "main").status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.dirname(out), { recursive: true, force: true });
  }
});
