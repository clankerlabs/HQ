import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normaliseRepoUrl } from "../schema/fleet.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { repoFileAt } from "./cache.ts";
import type { ContainerDeps } from "./deps.ts";
import type { FleetOrigin } from "./container-input.ts";

/**
 * Fleet mode: `env.computed[].script` paths are repo-relative and the repo is
 * not checked out on the runner. Fetch each at the entry's sha (the contents
 * API, raw, FACTORY_GITHUB_TOKEN for a private repo) into a scratch tree
 * that mirrors the repo's layout, so a script's relative `source`s work.
 */
export async function fetchComputedScripts(
  manifest: ResolvedManifest,
  fleet: FleetOrigin,
  deps: Pick<ContainerDeps, "fetch" | "env" | "log">,
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-computed-"));
  if (!normaliseRepoUrl(fleet.url))
    throw new Error(`fleet entry ${fleet.slug}: not a GitHub URL`);
  for (const entry of manifest.env.computed) {
    const rel = path.posix.normalize(entry.script);
    if (rel.startsWith("..") || path.posix.isAbsolute(rel))
      throw new Error(
        `env.computed script \`${entry.script}\` must be a path inside the repository`,
      );
    const file = await repoFileAt(fleet.url, fleet.sha, rel, deps);
    if (file.text === undefined)
      throw new Error(
        `env.computed script \`${entry.script}\` at ${fleet.slug}@${fleet.sha.slice(0, 12)}: HTTP ${file.status}${file.status === 404 ? " (private repo? FACTORY_GITHUB_TOKEN)" : ""}`,
      );
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.text, { mode: 0o755 });
    deps.log(`computed: fetched ${rel} at ${fleet.sha.slice(0, 12)}`);
  }
  return dir;
}
