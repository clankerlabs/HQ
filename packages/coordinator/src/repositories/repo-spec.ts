// What a workspace's repository list may say about WHERE a repository is. The list is data an
// admitted person writes and every syncing agent acts on (`git clone <url>`, `git fetch origin
// <branch>`), so a value that git would read as an option (`--upload-pack=...`, a `-o` flag, a
// refspec) or a transport it can run a program through (`ext::`, `file:`, a bare path) is refused
// where it is written (apps/gateway/src/workspace/repositories.ts) and again where it is used (src/client/client.ts).
//
// No import: shared by the Worker's bundle and the pod's CLI.

const URL_MAX = 2048;
const BRANCH_MAX = 200;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
// scp-like ssh: user@host:path (the path may not start with `-`).
const SCP_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):([A-Za-z0-9._~/][A-Za-z0-9._~/@+-]*)$/;

/**
 * Is this the address of a repository an agent may clone: `https://host/path`, `ssh://[user@]host[:port]/path`
 * or the scp form `user@host:path`. Returns `null` when it is, else the reason. `local` also takes a folder
 * of the machine (`/srv/git/x.git`, `file:///srv/git/x.git`): for a server on this machine (open mode, a
 * loopback address) and the pod's client talking to one, where nobody is a stranger.
 */
export function repoUrlProblem(
  value: unknown,
  { local = false }: { local?: boolean } = {},
): string | null {
  if (typeof value !== "string" || !value)
    return "`url` is the repository's address";
  if (value.length > URL_MAX) return `\`url\` is at most ${URL_MAX} characters`;
  if (value.startsWith("-")) return "`url` may not start with a dash";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f\\]/.test(value))
    return "`url` holds a space, control character or backslash";
  if (local && (/^\/[^/]/.test(value) || /^file:\/\/\/[^/]/.test(value)))
    return value.includes("..") ? "`url` may not contain .." : null;
  const scp = SCP_RE.exec(value);
  if (scp && !value.includes("://")) {
    return value.includes("..") ? "`url` may not contain .." : null;
  }
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return "`url` is https://host/path, ssh://host/path or user@host:path";
  }
  if (u.protocol !== "https:" && u.protocol !== "ssh:")
    return "`url` is https://host/path, ssh://host/path or user@host:path";
  if (!HOST_RE.test(u.hostname) && !/^\[[0-9a-f:.]+\]$/i.test(u.hostname))
    return "`url` names no valid host";
  if (u.protocol === "https:" && (u.username || u.password))
    return "`url` carries no credentials: the pod's broker supplies them";
  if (value.includes("..")) return "`url` may not contain ..";
  // Round trip: what git would read is what was written (no `//` host tricks, no encoded dots).
  if (/%2e|%2f|%5c|%00/i.test(value))
    return "`url` holds an encoded dot, slash or NUL";
  return null;
}

/**
 * Is this a repository's name in a workspace: the name of the folder it is checked out in, so never a
 * path (`../x`, `a/b`), a hidden folder or an option. The server's rule (WORKSPACE_NAME, apps/gateway/src/shared/names.ts), and the
 * client's before it builds a path from a name the server sent. `null` when it is, else the reason.
 */
export function repoNameProblem(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    return "`name` is a folder name: letters, digits and . _ -, starting with a letter or digit, at most 128";
  }
  return null;
}

/** Is this a branch name git accepts as a ref and can never be an option or a refspec? `null` when it is. */
export function branchProblem(value: unknown): string | null {
  if (typeof value !== "string" || !value)
    return "`branch` is the branch's name";
  if (value.length > BRANCH_MAX)
    return `\`branch\` is at most ${BRANCH_MAX} characters`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/+-]*$/.test(value))
    return "`branch` is a git branch name: letters, digits and . _ / + -, starting with a letter or digit";
  if (
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    /\/\./.test(value) ||
    /\.lock\//.test(value)
  )
    return "`branch` is not a valid git ref name";
  return null;
}
