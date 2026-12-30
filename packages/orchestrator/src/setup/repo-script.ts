import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import { shellQuote as q } from "../host/shell.js";
import type { EngineRelease } from "../engine-pin.js";
import { DEFAULT_DEVCONTAINER_PATH } from "../schema/fleet.js";
import { STARTER_SCRIPT } from "../runtime/in-place/render.js";

/**
 * The script `setup repo` puts in a repository, in the form a maintainer can read before merging it: it names one
 * release of HQ by its commit, gets exactly that commit, and has it make the whole setup script
 * (`runtime/in-place`) from the repository's own dev-container file. The other form is that whole script itself.
 *
 * Both carry what HQ made in the repository (`hq-made:` lines), which is all `setup repo --remove` goes by.
 */

/** This file, as a path in the engine's repository: a release that holds it can print the whole script. */
const SINCE = "packages/orchestrator/src/setup/repo-script.ts";

/** Whether `release` is new enough for a short script to call it. */
export function servesShortScript(
  root: string,
  release: EngineRelease,
): boolean {
  return (
    spawnSync("git", ["-C", root, "cat-file", "-e", `${release.ref}:${SINCE}`])
      .status === 0
  );
}

/** What HQ made here that is not HQ's by its own text. */
export interface Made {
  /** The sha256 of the dev-container file as HQ wrote it: another sum means a person changed it. */
  devcontainer?: string;
  /** The line HQ added to `.gitignore`. */
  ignored?: string;
  /** HQ made the Claude Code settings file. */
  settings?: true;
}

export const sha256 = (text: string): string =>
  crypto.createHash("sha256").update(text).digest("hex");

function madeLines(made: Made): string[] {
  return [
    ...(made.devcontainer
      ? [`# hq-made: devcontainer ${made.devcontainer}`]
      : []),
    ...(made.settings ? ["# hq-made: settings"] : []),
    ...(made.ignored ? [`# hq-made: ignored ${made.ignored}`] : []),
  ];
}

export function readMade(script: string | undefined): Made {
  const made: Made = {};
  for (const [, what, value] of (script ?? "").matchAll(
    /^# hq-made: (devcontainer|settings|ignored)(?: (.+))?$/gm,
  )) {
    if (what === "settings") made.settings = true;
    else if (what === "devcontainer" && value) made.devcontainer = value;
    else if (what === "ignored" && value) made.ignored = value;
  }
  return made;
}

/** The first words of either form: how HQ knows a script as its own. */
const FIRST = "# Sets a cloud agent's sandbox up for this repository";
export const isOurScript = (text: string): boolean =>
  text.split("\n")[1]?.startsWith(FIRST) ?? false;

/** Whether a script is the short form. */
export const isShort = (text: string): boolean => /^HQ_COMMIT=/m.test(text);

/** The whole script with what HQ made said under its first line. */
export function withMade(script: string, made: Made): string {
  const lines = script.split("\n");
  const head = lines.findIndex((l) => l === "set -euo pipefail");
  lines.splice(head, 0, ...madeLines(made));
  return lines.join("\n");
}

export function renderShortScript(o: {
  name: string;
  release: EngineRelease;
  /** `owner/name` on GitHub. */
  repository: string;
  /** The dev-container file the setup is made from. */
  devcontainer: string;
  made: Made;
}): string {
  const named =
    o.devcontainer === DEFAULT_DEVCONTAINER_PATH
      ? ""
      : ` --devcontainer ${o.devcontainer}`;
  return `#!/usr/bin/env bash
${FIRST}, from ${o.devcontainer}.
# Written by \`hq setup repo\`. It needs git, Node.js 22.18 or newer and root (or sudo), and is for a sandbox or
# a CI runner, not for your own computer: it installs services on the machine.
#
#   bash ${STARTER_SCRIPT}                        set the sandbox up; a second run changes nothing
#   bash ${STARTER_SCRIPT} --start                start the services again
#   bash ${STARTER_SCRIPT} --in ${o.name} <command>   run a command with the services and the environment
#
# It gets the ONE commit of HQ named below, installs its packages from its lockfile with install scripts off, and
# runs the setup script that commit makes from the dev-container file. To read that script: hq setup repo --print
# To move to another release: hq setup repo --write, with that release. To take HQ out: hq setup repo --remove
${madeLines(o.made)
  .map((l) => `${l}\n`)
  .join("")}set -euo pipefail

HQ_RELEASE=${o.release.release}
HQ_COMMIT=${o.release.ref}
HQ_REPOSITORY=https://github.com/${o.repository}.git

if [ "$(id -u)" != 0 ]; then exec sudo -E env "PATH=$PATH" bash "$0" "$@"; fi
die() { printf 'error: %s\\n' "$*" >&2; exit 1; }
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null ||
  die "Node.js 22.18 or newer is needed (without it: hq setup repo --script whole --write)"

state="\${HQ_SANDBOX_STATE:-/var/lib/hq-sandbox}"
engine="$state/hq-$HQ_COMMIT"
if [ ! -d "$engine" ]; then
  mkdir -p "$state"
  new="$(mktemp -d "$state/.new.XXXXXX")"
  trap 'rm -rf "$new"' EXIT
  printf '==> HQ %s (%s)\\n' "$HQ_RELEASE" "$HQ_COMMIT"
  git init -q "$new"
  git -C "$new" fetch -q --depth 1 "$HQ_REPOSITORY" "$HQ_COMMIT" || die "HQ $HQ_RELEASE could not be fetched from $HQ_REPOSITORY"
  git -C "$new" -c advice.detachedHead=false checkout -q "$HQ_COMMIT"
  (
    cd "$new"
    export HUSKY=0 CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    pnpm=(corepack pnpm)
    command -v corepack >/dev/null 2>&1 || pnpm=(npm exec --yes -- "$(node -p 'require("./package.json").packageManager.split("+")[0]')")
    "\${pnpm[@]}" install --frozen-lockfile --prod --ignore-scripts --reporter=silent --filter './packages/orchestrator...'
  ) || die "the packages of HQ $HQ_RELEASE could not be installed"
  # Another run may have put the same commit there in the meantime: then that one is used.
  mv -T "$new" "$engine" 2>/dev/null || [ -d "$engine" ] || die "$engine could not be written"
  rm -rf "$new"
  trap - EXIT
fi

repo="$(cd "$(dirname "$0")/.." && pwd -P)"
script="$state/setup-$HQ_COMMIT-$(sha256sum < "$repo/${o.devcontainer}" | cut -c1-16).sh"
if [ ! -s "$script" ]; then
  node "$engine/packages/orchestrator/bin/orchestrator.js" setup repo "$repo" --name ${q(o.name)}${named} --print > "$script.$$" ||
    { rm -f "$script.$$"; die "HQ $HQ_RELEASE does not read ${o.devcontainer} (the reason is above)"; }
  mv "$script.$$" "$script"
fi
# Read into this shell, so that it finds the repository from this file's place, as the whole script does.
# shellcheck disable=SC1090
. "$script"
`;
}
