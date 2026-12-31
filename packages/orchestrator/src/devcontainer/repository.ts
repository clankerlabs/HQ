import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { slugOf } from "../init/init.ts";
import { repositoryFromRemote } from "../replicator/targets.ts";
import { pickCustomizations } from "../schema/customizations.ts";
import { memberName, normaliseRepoUrl } from "../schema/fleet.ts";
import { SLUG_PATTERN } from "../schema/refs.ts";
import { workspaceOf } from "./build.ts";
import { parseJsonc } from "./jsonc.ts";
import type { RepoIdentity } from "./read.ts";

/**
 * The repository of a dev-container file read from this machine, with no fleet file to name it: what the file says of
 * itself, else the clone's own address and default branch, else the folder's name. `devcontainer build` and `container provision` both
 * ask here, so the image that one makes is the image the other runs.
 */
export function repositoryOf(file: string, text: string): RepoIdentity {
  const workspace = workspaceOf(path.resolve(file));
  const said = declared(text);
  const url = said.url ?? originOf(workspace);
  const name = url ? memberName(url) : path.basename(workspace);
  return {
    name: said.name ?? (SLUG_PATTERN.test(name) ? name : slugOf(name)),
    ...(url ? { url } : {}),
    defaultBranch: said.defaultBranch ?? defaultBranchOf(workspace),
  };
}

/** What the file says of its repository. A file that does not parse is the reader's to refuse. */
function declared(text: string): Partial<RepoIdentity> {
  try {
    const raw = parseJsonc(text) as Record<string, unknown> | undefined;
    const { repo } = (pickCustomizations(
      raw?.customizations as Record<string, unknown> | undefined,
    )?.value ?? {}) as { repo?: Record<string, unknown> };
    return {
      ...(typeof repo?.name === "string" ? { name: repo.name } : {}),
      ...(typeof repo?.url === "string" ? { url: repo.url } : {}),
      ...(typeof repo?.defaultBranch === "string"
        ? { defaultBranch: repo.defaultBranch }
        : {}),
    };
  } catch {
    return {};
  }
}

/** The address of the clone a folder is in, on GitHub. */
function originOf(dir: string): string | undefined {
  const url = git(dir, "remote", "get-url", "origin");
  return normaliseRepoUrl(repositoryFromRemote(url ?? "") ?? "")?.url;
}

/** The branch the clone's origin starts people on, as `git clone` wrote it down. */
const defaultBranchOf = (dir: string): string | undefined =>
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD")?.replace(
    /^refs\/remotes\/origin\//,
    "",
  );

function git(dir: string, ...args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}
