import { shellQuote } from "../host/shell.js";
import { USERNS_BASE_PROBE } from "../host/layout.js";

/**
 * Pods on a host whose engine remaps user ids (`security.userns: remap`).
 *
 * Root inside a container is the first id of the remapped range on the host (`dockremap` in
 * `/etc/subuid`), not host root. A file the engine writes on the host as root and then
 * bind-mounts into a container (a member's env file and manifest, the pod record, the egress
 * proxy's CA key and secrets, the lock file, the switch's route directory) would be unreadable
 * to that root. So each script that writes them hands them to the remapped root, through
 * ONE function defined here and called after the files are in place.
 *
 * `paths.userns` is set by `podPaths` / `containerPaths` from the host spec; on any other host
 * every function here returns the empty string, so the scripts of such a host are unchanged.
 */

/** What a script hands over: whole trees (recursively) and single entries (the directory itself, a lock file). */
export interface UsernsOwn {
  tree: readonly string[];
  entries?: readonly string[];
}

/** The shell function `userns_own`, and the id it hands files to. Defined once near the top of a script. */
export function usernsHelper(
  paths: { userns?: "remap" | undefined },
  own: UsernsOwn,
): string {
  if (paths.userns !== "remap") return "";
  const owner = '"$USERNS_BASE:$USERNS_BASE"';
  const lines = [
    ...own.tree.map((p) => `  chown -R ${owner} ${shellQuote(p)}`),
    ...(own.entries?.length
      ? [`  chown ${owner} ${own.entries.map(shellQuote).join(" ")}`]
      : []),
  ];
  return `# The engine remaps user ids: what its containers read or write on this host belongs to the remapped root.
USERNS_BASE=$(${USERNS_BASE_PROBE})
[ -n "$USERNS_BASE" ] || { echo "::error::user-id remapping is on but /etc/subuid has no dockremap range" >&2; exit 1; }
userns_own() {
${lines.join("\n")}
}
`;
}

/** The call, after the files a container reads are in place. */
export function usernsOwnCall(paths: { userns?: "remap" | undefined }): string {
  return paths.userns === "remap" ? "userns_own\n" : "";
}
