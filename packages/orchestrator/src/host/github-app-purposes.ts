/**
 * The GitHub Apps a host keeps for its release workflows, one per purpose, and
 * the stored names each is kept under. Pure data: `inbox.ts` reads the names
 * for its allowlist and `github-app-setup.ts` builds the Apps.
 */

/** How much of a permission: GitHub's two levels that a repository permission takes. */
export type PermissionAccess = "read" | "write";

/** What one purpose's App holds: a name for a person, its permissions and the reason for each. */
export interface PurposeSpec {
  /** What the App does, in one phrase (the manifest's description reads it). */
  what: string;
  /**
   * Every repository permission the App asks for, with its access, and nothing else. The App's
   * manifest asks for exactly these, and the install check mints a token that must carry exactly
   * these. `metadata: read` is listed because GitHub always grants it to an App on a repository and
   * always returns it in a token.
   */
  permissions: Readonly<Record<string, PermissionAccess>>;
  /** Why the App needs each permission (the docs page and the refusal read it). */
  why: Readonly<Record<string, string>>;
}

/**
 * What an App of each purpose may do: its permissions, all on one repository.
 *
 * `replicator` pushes a published copy, and the copy holds `.github/workflows/*`: GitHub refuses a
 * push that adds or changes a workflow file unless the token has Workflows. `release` only moves
 * tags (an API call on refs), so it keeps Contents and Metadata and nothing more: no Workflows (it
 * never writes a file) and no Actions (it never starts a run).
 */
export const GITHUB_APP_PURPOSES = {
  replicator: {
    what: "pushes a replica (a published copy) to its one repository",
    permissions: {
      contents: "write",
      metadata: "read",
      workflows: "write",
      actions: "write",
    },
    why: {
      contents: "pushes the copy and its release tag",
      metadata: "reads the repository (GitHub always grants it)",
      workflows:
        "the copy holds .github/workflows files, and GitHub refuses a push that adds or changes one without it",
      actions:
        "dispatches and re-runs the replica's own workflows after the push",
    },
  },
  release: {
    what: "moves release tags in its one repository",
    permissions: { contents: "write", metadata: "read" },
    why: {
      contents: "creates and moves the release tags",
      metadata: "reads the repository (GitHub always grants it)",
    },
  },
} as const satisfies Record<string, PurposeSpec>;

export type AppPurpose = keyof typeof GITHUB_APP_PURPOSES;

/**
 * Names a purpose went by, accepted for ONE release and resolved to the current one
 * (`distribution` is the replicator's earlier name). They are never listed in a usage line.
 */
const APP_PURPOSE_ALIASES: Readonly<Record<string, AppPurpose>> = {
  distribution: "replicator",
};

/** The purposes, for a usage line and for the refusal. */
export const APP_PURPOSE_NAMES = Object.keys(
  GITHUB_APP_PURPOSES,
) as AppPurpose[];

function isAppPurpose(x: string): x is AppPurpose {
  return Object.hasOwn(GITHUB_APP_PURPOSES, x);
}

/** The current purpose a name stands for: a purpose itself, or one of its one-release aliases. */
export function resolveAppPurpose(x: string): AppPurpose | undefined {
  if (isAppPurpose(x)) return x;
  return Object.hasOwn(APP_PURPOSE_ALIASES, x)
    ? APP_PURPOSE_ALIASES[x]
    : undefined;
}

/** The stored names an App of this purpose is kept under (what the release workflows read). */
export function githubAppNames(purpose: AppPurpose): {
  appId: string;
  privateKey: string;
} {
  return { appId: `${purpose}AppId`, privateKey: `${purpose}AppPrivateKey` };
}

/**
 * The names an App of this purpose was kept under before the rename, read for ONE release when
 * the current names are not stored (`doctor` warns). Absent for a purpose that was never renamed.
 */
export function legacyGithubAppNames(
  purpose: AppPurpose,
): { appId: string; privateKey: string } | undefined {
  const old = Object.entries(APP_PURPOSE_ALIASES).find(
    ([, current]) => current === purpose,
  )?.[0];
  return old
    ? { appId: `${old}AppId`, privateKey: `${old}AppPrivateKey` }
    : undefined;
}

/** Every purpose's two names: the inbox's allowlist takes them. */
export function githubAppSecretNames(): string[] {
  return APP_PURPOSE_NAMES.flatMap((p) => {
    const n = githubAppNames(p);
    return [n.appId, n.privateKey];
  });
}

/** The permissions of a purpose, as one list: `contents: write, metadata: read, ...`. */
export function describePermissions(
  permissions: Readonly<Record<string, PermissionAccess>>,
): string {
  return Object.entries(permissions)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
}

/** The permissions an App of this purpose holds, as a plain map (a copy, so a caller cannot change the table). */
export function purposePermissions(
  purpose: AppPurpose,
): Record<string, PermissionAccess> {
  return { ...GITHUB_APP_PURPOSES[purpose].permissions };
}
