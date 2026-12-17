import { spawnSync } from "node:child_process";
import { replicaRoot } from "./replica.js";

/** A release of the engine: its tag and the commit the tag names. */
export interface EngineRelease {
  ref: string;
  release: string;
}

/** Runs git in `dir` and returns its trimmed output, or undefined when git fails or is absent. */
export type GitRead = (dir: string, args: string[]) => string | undefined;

const readGit: GitRead = (dir, args) => {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return r.status === 0 ? r.stdout.trim() || undefined : undefined;
};

const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The release the engine checkout at `root` runs: the newest release tag (`v<major>.<minor>.<patch>`) at or
 * under its HEAD, and the commit that tag names. A release is one commit with its tag (docs/releasing.md), so
 * that commit is one the engine's repository holds, which a later commit of the checkout (the `.hq/` files of
 * a copy) need not be. Undefined when `root` is not a git checkout or no release tag is under its HEAD (a
 * shallow clone fetches none): the caller then keeps the placeholder `doctor` refuses.
 */
export function checkoutRelease(
  root: string = replicaRoot(),
  git: GitRead = readGit,
): EngineRelease | undefined {
  const tag = git(root, [
    "describe",
    "--tags",
    "--abbrev=0",
    "--match",
    "v[0-9]*",
    // A pre-release (`v2.0.0-rc.1`) is not a release a pipeline pins.
    "--exclude",
    "*-*",
    "HEAD",
  ]);
  if (tag === undefined || !RELEASE_TAG.test(tag)) return undefined;
  const ref = git(root, ["rev-parse", `${tag}^{commit}`]);
  return ref !== undefined && COMMIT.test(ref)
    ? { ref, release: tag }
    : undefined;
}

export interface EnginePin {
  ref?: string | undefined;
  release?: string | undefined;
  /** Set when the pin was read from the checkout rather than given. */
  fromCheckout?: EngineRelease;
}

/**
 * The engine pin a verb writes: `--ref` (with `--release`) when given; else the release the checkout runs
 * (`--release` still names it, when given); else nothing, and the verb writes its placeholder.
 */
export function enginePin(
  given: { ref?: string | undefined; release?: string | undefined },
  find: () => EngineRelease | undefined = () => checkoutRelease(),
): EnginePin {
  if (given.ref !== undefined) return given;
  const found = find();
  return found
    ? {
        ref: found.ref,
        release: given.release ?? found.release,
        fromCheckout: found,
      }
    : given;
}

/** The one line a verb prints when it pinned the engine from the checkout. */
export function renderPinNote(pin: EnginePin): string | undefined {
  const f = pin.fromCheckout;
  return f
    ? `engine pinned to ${f.release} (${f.ref.slice(0, 12)}), the release this checkout runs; --ref <sha> pins another`
    : undefined;
}
