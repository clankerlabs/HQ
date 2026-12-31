import { ENGINE_REPOSITORY_PATTERN } from "../replica/replica.ts";

/**
 * The shared package pin: a `package.json` dependency on a folder of the engine
 * repository, pinned by commit, in the two forms pnpm writes and reads:
 *
 *   "@scope/common": "github:<owner>/<engine>#<sha>&path:packages/common"
 *   "@scope/common": "git+https://github.com/<owner>/<engine>.git#<sha>&path:packages/common"
 *
 * It is one more place a repository names the engine's commit, beside its caller
 * workflows, and `fleet bump` moves it with them; `doctor` holds the two equal and
 * checks the lockfile recorded the same commit (`pnpm install` refreshes it).
 */
export const DEPENDENCY_FILE = "package.json";
export const LOCKFILE = "pnpm-lock.yaml";

const DEP = new RegExp(
  `("(@?[a-z0-9][a-z0-9._-]*(?:\\/[a-z0-9][a-z0-9._-]*)?)"\\s*:\\s*"(?:github:|git\\+https:\\/\\/github\\.com\\/)${ENGINE_REPOSITORY_PATTERN}(?:\\.git)?#)([^&"]+)(&path:([^"]+))?"`,
  "gi",
);

export interface DependencyPin {
  /** The dependency's name (`@scope/common`). */
  name: string;
  /** What follows `#`: a commit, or a branch or tag that moves. */
  pin: string;
  /** The folder of the engine repository (`packages/common`), when given. */
  path: string | undefined;
}

/** Every dependency of a `package.json` text that pins the engine repository. */
export function dependencyPins(text: string): DependencyPin[] {
  return [...text.matchAll(DEP)].map((m) => ({
    name: m[2]!,
    pin: m[3]!,
    path: m[5],
  }));
}

export interface DependencyPinChange {
  file: string;
  name: string;
  from: string;
  to: string;
}

/** The text with every engine dependency pinned to `sha`, and what changed. */
export function rewriteDependencyPins(
  file: string,
  text: string,
  sha: string,
): { text: string; changes: DependencyPinChange[] } {
  const changes: DependencyPinChange[] = [];
  const out = text.replace(
    DEP,
    (
      whole,
      head: string,
      name: string,
      pin: string,
      tail: string | undefined,
    ) => {
      if (pin === sha) return whole;
      changes.push({ file, name, from: pin, to: sha });
      return `${head}${sha}${tail ?? ""}"`;
    },
  );
  return { text: out, changes };
}

/**
 * The commit the lockfile recorded for an engine dependency at `path` (pnpm writes
 * `resolution: {commit: <sha>, path: <folder>, repo: <url>, type: git}`), or
 * undefined when the lockfile does not record one.
 */
export function lockedDependencyCommit(
  lockfile: string,
  pkgPath: string | undefined,
): string | undefined {
  const entries = lockfile.matchAll(
    /resolution:\s*\{([^}]*\btype:\s*git\b[^}]*)\}/g,
  );
  for (const m of entries) {
    const fields = Object.fromEntries(
      m[1]!.split(",").map((kv) => {
        const i = kv.indexOf(":");
        return [
          kv.slice(0, i).trim(),
          kv
            .slice(i + 1)
            .trim()
            .replace(/^['"]|['"]$/g, ""),
        ];
      }),
    ) as Record<string, string>;
    if (
      !new RegExp(`${ENGINE_REPOSITORY_PATTERN}(?:\\.git)?$`, "i").test(
        fields.repo ?? "",
      )
    )
      continue;
    if ((fields.path ?? undefined) !== pkgPath) continue;
    return fields.commit;
  }
  return undefined;
}
