import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { run, type Io } from "../src/cli.js";
import {
  checkoutRelease,
  enginePin,
  renderPinNote,
} from "../src/engine-pin.js";
import { UNPINNED } from "../src/init.js";

/**
 * The verbs that write a pipeline's engine pin (`init --profile <standard>`, `repo new`, `standard sync`,
 * `standard new`) pin, without `--ref`, the release the engine checkout runs: the newest release tag under its
 * HEAD and that tag's commit, which the engine's repository holds even when the checkout has commits of its own
 * after it. With no release tag (a shallow clone) they keep the placeholder `doctor` refuses, as before.
 */

const SHA = "c".repeat(40);
let tmp: string;

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      // The machine's own git settings (a signing key, a hook) are not the test's.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();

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
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "engine-pin-")));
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
    expect(checkoutRelease(dir)).toEqual({ ref: second, release: "v1.1.0" });
    expect(first).not.toBe(second);
  });

  it("skips a pre-release and a tag that is not a release", () => {
    const dir = checkout();
    const release = commit(dir, "a");
    git(dir, "tag", "v2.0.0");
    commit(dir, "b");
    git(dir, "tag", "v2.1.0-rc.1");
    commit(dir, "c");
    git(dir, "tag", "nightly");
    expect(checkoutRelease(dir)).toEqual({ ref: release, release: "v2.0.0" });
  });

  it("is undefined with no release tag, and outside a git checkout", () => {
    const dir = checkout();
    commit(dir, "a");
    expect(checkoutRelease(dir)).toBeUndefined();
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    expect(checkoutRelease(plain)).toBeUndefined();
  });
});

describe("enginePin", () => {
  const found = { ref: "d".repeat(40), release: "v3.2.1" };

  it("keeps a given --ref and never reads the checkout", () => {
    const pin = enginePin({ ref: SHA, release: "v9.9.9" }, () => {
      throw new Error("read");
    });
    expect(pin).toEqual({ ref: SHA, release: "v9.9.9" });
    expect(renderPinNote(pin)).toBeUndefined();
  });

  it("fills the pin from the checkout, and says so in one line", () => {
    const pin = enginePin({}, () => found);
    expect(pin).toEqual({ ...found, fromCheckout: found });
    expect(renderPinNote(pin)).toBe(
      "engine pinned to v3.2.1 (dddddddddddd), the release this checkout runs; --ref <sha> pins another",
    );
    // `--release` alone still names it.
    expect(enginePin({ release: "later" }, () => found).release).toBe("later");
  });

  it("leaves the pin unset when the checkout has no release", () => {
    expect(enginePin({}, () => undefined)).toEqual({});
  });
});

it("`init --profile repo` without --ref writes the checkout's release, or the placeholder when it has none", async () => {
  const dir = path.join(tmp, "repo");
  fs.mkdirSync(dir);
  const out: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: () => {}, env: {} };
  expect(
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
  ).toBe(0);
  const config = fs.readFileSync(
    path.join(dir, "orchestrator.config.ts"),
    "utf8",
  );
  const release = checkoutRelease();
  if (release) {
    expect(config).toContain(
      `engineRef: "${release.ref}", // ${release.release}`,
    );
    expect(out.join("\n")).toContain(`engine pinned to ${release.release}`);
  } else {
    expect(config).toContain(UNPINNED);
    expect(out.join("\n")).not.toContain("engine pinned to");
  }
});
