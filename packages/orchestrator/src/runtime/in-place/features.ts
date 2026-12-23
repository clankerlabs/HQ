import { FEATURE_NAMES, type FeatureName } from "../../features/catalog.js";

/**
 * WHAT EACH ENGINE FEATURE IS WHEN THERE IS NO CONTAINER (`runtime: in-place`). A Feature is one
 * install script that runs as root; in a container image it runs at build, here it runs on the
 * sandbox itself, once. A sandbox is somebody else's machine, so a Feature that needs the machine to
 * be ours is skipped with its reason, and the reason is printed at render time, at the top of the
 * script and in the limits. `satisfies Record<FeatureName, …>`: a Feature added to the catalog stops
 * compiling here until somebody decides what it is in place.
 *
 *   - `install`: run its `install.sh` (`images/features/install-feature.sh`), with the options asked.
 *     `node`: it installs with pnpm, so Node and pnpm have to be there (the script says so, and
 *     activates the pinned pnpm through corepack, when the sandbox has neither). `apt`: packages the
 *     tool needs at run time, which its own script does not install.
 *   - `postgres`: not the Feature's script (it names Debian's PostgreSQL 15 and a sandbox is whatever
 *     system the platform chose) but the system's own `postgresql`, started natively.
 *   - `skip`: why this one is not done here.
 */
export type InPlaceHow =
  | {
      readonly how: "install";
      readonly node?: true;
      readonly apt?: readonly string[];
    }
  | { readonly how: "postgres" }
  | { readonly how: "skip"; readonly why: string };

export const IN_PLACE_FEATURES = {
  antigravity: { how: "install" },
  "board-cli": { how: "install", node: true },
  "claude-code": { how: "install", node: true },
  codex: { how: "install", node: true },
  "inner-docker": {
    how: "skip",
    why: "it installs a container engine inside a pod; a sandbox that has its own Docker keeps it, and the script starts its daemon for the services",
  },
  "local-ci": { how: "install", node: true },
  mosh: {
    how: "skip",
    why: "mosh needs a range of UDP ports that a sandbox does not publish",
  },
  overmind: { how: "install", apt: ["tmux"] },
  postgres: { how: "postgres" },
  "preview-browser": {
    how: "skip",
    why: "a browser and the preview filter belong to a pod's own preview, and this sandbox has no pod",
  },
  python: { how: "install" },
  tailscale: {
    how: "skip",
    why: "the way into a pod is Tailscale, and a sandbox has its own network and its own way in",
  },
  tsx: { how: "install", node: true },
} as const satisfies Record<FeatureName, InPlaceHow>;

/** The classification of a Feature, from the table. */
export function inPlaceHow(name: FeatureName): InPlaceHow {
  return IN_PLACE_FEATURES[name];
}

/** The names the table decides (every Feature of the catalog, no more). */
export const IN_PLACE_FEATURE_NAMES: readonly FeatureName[] = FEATURE_NAMES;
