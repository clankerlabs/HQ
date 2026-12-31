import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { git, tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import {
  checkoutRelease,
  enginePin,
  renderPinNote,
} from "../src/replica/engine-pin.ts";
import { UNPINNED } from "../src/init/init.ts";

/**
 * The verbs that write a pipeline's engine pin (`init --profile <standard>`, `repo new`, `standard sync`,
 * `standard new`) pin, without `--ref`, the release the engine checkout runs: the newest release tag under its
 * HEAD and that tag's commit, which the engine's repository holds even when the checkout has commits of its own
 * after it. With no release tag (a shallow clone) they keep the placeholder `doctor` refuses, as before.
 */

const SHA = "c".repeat(40);
let tmp: string;

function checkout(): string {
  const dir = path.join(tmp, "engine");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function commit(dir: string, name: string): string {
  fs.writeFileSync(path.join(dir, name), name);
  git(dir, "add", name);
  git(dir, "commit", "-qm", name);
  return git(dir, "rev-parse", "HEAD");
}

beforeEach(() => {
  tmp = fs.realpathSync(tempDir("engine-pin-"));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("checkoutRelease", () => {
  it("is the newest release tag under HEAD and its commit, even with commits of the checkout's own after it", () => {
    const dir = checkout();
    const first = commit(dir, "a");
    git(dir, "tag", "v1.0.0");
    const second = commit(dir, "b");
    git(dir, "tag", "-a", "v1.1.0", "-m", "release v1.1.0");
    commit(dir, "own-hq-file");
    assert.deepEqual(checkoutRelease(dir), { ref: second, release: "v1.1.0" });
    assert.notEqual(first, second);
  });

  it("skips a pre-release and a tag that is not a release", () => {
    const dir = checkout();
    const release = commit(dir, "a");
    git(dir, "tag", "v2.0.0");
    commit(dir, "b");
    git(dir, "tag", "v2.1.0-rc.1");
    commit(dir, "c");
    git(dir, "tag", "nightly");
    assert.deepEqual(checkoutRelease(dir), { ref: release, release: "v2.0.0" });
  });

  it("is undefined with no release tag, and outside a git checkout", () => {
    const dir = checkout();
    commit(dir, "a");
    assert.equal(checkoutRelease(dir), undefined);
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    assert.equal(checkoutRelease(plain), undefined);
  });
});

describe("enginePin", () => {
  const found = { ref: "d".repeat(40), release: "v3.2.1" };

  it("keeps a given --ref and never reads the checkout", () => {
    const pin = enginePin({ ref: SHA, release: "v9.9.9" }, () => {
      throw new Error("read");
    });
    assert.deepEqual(pin, { ref: SHA, release: "v9.9.9" });
    assert.equal(renderPinNote(pin), undefined);
  });

  it("fills the pin from the checkout, and says so in one line", () => {
    const pin = enginePin({}, () => found);
    assert.deepEqual(pin, { ...found, fromCheckout: found });
    assert.equal(
      renderPinNote(pin),
      "engine pinned to v3.2.1 (dddddddddddd), the release this checkout runs; --ref <sha> pins another",
    );
    // `--release` alone still names it.
    assert.equal(enginePin({ release: "later" }, () => found).release, "later");
  });

  it("leaves the pin unset when the checkout has no release", () => {
    assert.deepEqual(
      enginePin({}, () => undefined),
      {},
    );
  });
});

it("`init --profile repo` without --ref writes the checkout's release, or the placeholder when it has none", async () => {
  const dir = path.join(tmp, "repo");
  fs.mkdirSync(dir);
  const out: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: () => {}, env: {} };
  assert.equal(
    await run(
      [
        "init",
        "--dir",
        dir,
        "--profile",
        "repo",
        "--zone",
        "acme.dev",
        "--account",
        "0123456789abcdef0123456789abcdef",
      ],
      io,
    ),
    0,
  );
  const config = fs.readFileSync(
    path.join(dir, "orchestrator.config.ts"),
    "utf8",
  );
  const release = checkoutRelease();
  if (release) {
    assert.ok(
      config.includes(`engineRef: "${release.ref}", // ${release.release}`),
      config,
    );
    assert.ok(out.join("\n").includes(`engine pinned to ${release.release}`));
  } else {
    assert.ok(config.includes(UNPINNED), config);
    assert.ok(!out.join("\n").includes("engine pinned to"));
  }
});
