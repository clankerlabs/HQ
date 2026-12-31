import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, tempDir } from "@clankerlabs/common/testing";

// The installer (`curl … | sh`), run by a real sh against a repository on this disk and a package manager that only
// records how it was asked. What it does with the real release is the release's own check.

const SCRIPT = readFileSync(
  fileURLToPath(new URL("../install.sh", import.meta.url)),
  "utf8",
);
const tmp = tempDir("hq-install-");
after(() => rmSync(tmp, { recursive: true, force: true }));
const file = (dir: string, name: string, text: string, mode = 0o644) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
  chmodSync(path.join(dir, name), mode);
};

const origin = path.join(tmp, "origin");
mkdirSync(origin);
git(origin, "init", "-q", "-b", "main");
file(origin, "package.json", '{"packageManager":"pnpm@10.0.0+sha512.0"}');
const commits: Record<string, string> = {};
for (const tag of ["v3.9.0", "v3.10.0", "v4.0.0-rc.1"]) {
  file(
    origin,
    "packages/hq/bin/hq.mjs",
    `console.log(${JSON.stringify(tag)}, process.env.HQ_INSTALLED, ...process.argv.slice(2));\n`,
  );
  git(origin, "add", ".");
  git(origin, "commit", "-qm", tag);
  git(origin, "tag", tag);
  commits[tag] = git(origin, "rev-parse", "HEAD");
}
const tools = path.join(tmp, "tools");
file(
  tools,
  "corepack",
  '#!/bin/sh\necho "$@" >> "$HOME/asked"\n[ -z "${FAIL_PACKAGES:-}" ]\n',
  0o755,
);

let homes = 0;
/** `curl … | sh` in a home of its own. */
function install({
  env = {},
  script = SCRIPT,
  home = path.join(tmp, `home ${(homes += 1)}`),
} = {}) {
  mkdirSync(home, { recursive: true });
  const r = spawnSync("sh", [], {
    input: script,
    encoding: "utf8",
    env: {
      PATH: `${tools}:${process.env.PATH}`,
      HOME: home,
      HQ_INSTALL_FROM: `file://${origin}`,
      ...env,
    },
  });
  const bin = path.join(home, ".local/bin/hq");
  const kept = path.join(home, ".local/share/hq");
  return {
    ...r,
    home,
    bin,
    releases: () => (existsSync(kept) ? readdirSync(kept) : []),
  };
}
const run = (bin: string, ...args: string[]) =>
  spawnSync(bin, args, { encoding: "utf8" }).stdout.trim();
const released = (tag: string, commit?: string) =>
  SCRIPT.replace('RELEASE_TAG=""', `RELEASE_TAG="${tag}"`).replace(
    'RELEASE_COMMIT=""',
    `RELEASE_COMMIT="${commit}"`,
  );

test("it installs the newest release, writes one command, and says the next one", () => {
  const r = install();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.releases(), ["v3.10.0"], "by number, and no pre-release");
  assert.equal(run(r.bin, "setup", "a b"), "v3.10.0 1 setup a b");
  assert.match(
    r.stdout,
    /^next: in the folder of a repository, \S.*\/hq setup repo\n$/,
  );
  assert.match(r.stderr, /is not on your PATH/);
  // From the lockfile, with no lifecycle script of a package run.
  assert.match(
    readFileSync(path.join(r.home, "asked"), "utf8"),
    /^pnpm install --frozen-lockfile --prod --ignore-scripts /,
  );
  // Again: nothing is downloaded, and the command is the same.
  const again = install({
    home: r.home,
    env: { PATH: `${tools}:${process.env.PATH}:${path.dirname(r.bin)}` },
  });
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stderr, /getting|not on your PATH/);
  assert.equal(
    again.stdout,
    "next: in the folder of a repository, hq setup repo\n",
  );
});

test("a release's installer installs that release, and only at its own commit", () => {
  const good = install({ script: released("v3.9.0", commits["v3.9.0"]) });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(run(good.bin), "v3.9.0 1");
  const moved = install({ script: released("v3.9.0", commits["v3.10.0"]) });
  assert.equal(moved.status, 1);
  assert.match(
    moved.stderr,
    /is not the commit this installer was published with/,
  );
  assert.deepEqual(moved.releases(), []);
  assert.equal(existsSync(moved.bin), false);
  // Another version is the person's own choice.
  assert.equal(
    run(
      install({
        script: released("v3.9.0", commits["v3.9.0"]),
        env: { HQ_VERSION: "v3.10.0" },
      }).bin,
    ),
    "v3.10.0 1",
  );
});

test("it stops before it changes anything: a bad version, an old Node, another program called hq", () => {
  for (const bad of ["main", "v1;touch x", "v1/../..", "latest"]) {
    const r = install({ env: { HQ_VERSION: bad } });
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /is not a release: write vX\.Y\.Z/);
    assert.deepEqual(r.releases(), []);
  }
  const old = path.join(tmp, "old");
  file(
    old,
    "node",
    '#!/bin/sh\n[ "$1" = -v ] && echo v20.1.0 && exit 0\nexit 1\n',
    0o755,
  );
  assert.match(
    install({ env: { PATH: `${old}:${tools}:${process.env.PATH}` } }).stderr,
    /Node\.js v20\.1\.0 is too old: hq needs 22\.18 or newer/,
  );
  const home = path.join(tmp, "taken");
  file(home, ".local/bin/hq", "#!/bin/sh\n# mine\n", 0o755);
  const taken = install({ home });
  assert.equal(taken.status, 1);
  assert.match(taken.stderr, /is another program: set HQ_BIN_DIR/);
  assert.deepEqual(taken.releases(), []);
  assert.match(
    readFileSync(path.join(home, ".local/bin/hq"), "utf8"),
    /# mine/,
  );
});

test("packages that do not install leave nothing behind, and a download that is cut off runs nothing", () => {
  const r = install({ env: { FAIL_PACKAGES: "1" } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.releases(), []);
  assert.equal(existsSync(r.bin), false);
  const cut = install({ script: SCRIPT.slice(0, SCRIPT.lastIndexOf("main")) });
  assert.deepEqual(cut.releases(), []);
  assert.equal(cut.stdout, "");
});

test("the build writes the repository, the tag and the commit into it, and the release stamp names it", async () => {
  const config = readFileSync(
    fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    "utf8",
  );
  const { RELEASE_FILES } = await import("../scripts/smoke.ts");
  assert.ok(RELEASE_FILES.includes("install.sh"));
  const stamped = config.match(
    /const RELEASE_FILES = (\[[^\]]*\]) as const;/,
  )?.[1];
  assert.deepEqual(
    [...(stamped ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    [...RELEASE_FILES],
    "the build stamps the files the publish checks",
  );
  for (const name of ["REPOSITORY", "RELEASE_TAG", "RELEASE_COMMIT"])
    assert.equal(
      [...SCRIPT.matchAll(new RegExp(`^${name}="[^"]*"$`, "gm"))].length,
      1,
      name,
    );
});
