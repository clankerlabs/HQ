import * as path from "node:path";

/**
 * Where a repository keeps what the orchestrator reads: ONE file at its root,
 * `orchestrator.config.ts` — its environments, the secrets they read and how its
 * static sites are published. The standard dev-container file stays in
 * `.devcontainer/` and the workflows in `.github/`: their places belong to other
 * tools. The host owner's files (`factory.yml`, `hosts/`) are the host owner's,
 * not a repository's.
 *
 * There is no other place and no fallback: a repository keeps the file here.
 */
export const CONFIG_FILE = "orchestrator.config.ts";

/** The absolute path of a repository's config. */
export function configPath(dir: string): string {
  return path.join(dir, CONFIG_FILE);
}
