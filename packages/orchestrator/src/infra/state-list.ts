import type { StateObjects } from "../providers/state/objects.js";
import { OUTPUTS_KIND } from "./outputs-store.js";

/**
 * Listing what an app holds in the state bucket, with when each object was last
 * written (docs/environments.md, "Preview expiry"). Read-only; the
 * bucket's layout is the program's own (`.pulumi/stacks/<app>/<stage>.json`), plus the
 * `orchestrator-outputs/<app>/<stage>` object every deploy rewrites
 * (outputs-store.ts). A stage's last write is the newer of the two.
 */

/** Where the infrastructure program keeps the stages' states; the outputs are under `OUTPUTS_KIND`. */
const STATE_KIND = ".pulumi/stacks";

/** The stage a key names under `<kind>/<app>/`, or undefined (not a stage object). */
export function stageOfKey(
  kind: string,
  app: string,
  key: string,
): string | undefined {
  const prefix = `${kind}/${app}/`;
  if (!key.startsWith(prefix)) return undefined;
  const first = key.slice(prefix.length).split("/")[0] ?? "";
  const stage = first.replace(/\.json$/, "");
  return /^[a-z][a-z0-9-]*$/.test(stage) ? stage : undefined;
}

export interface StageStamp {
  stage: string;
  lastModified: Date;
}

/** The app's stages in the bucket and when each was last written (the newer of its state and its published outputs), sorted by name. */
export async function listStages(
  objects: Pick<StateObjects, "list">,
  app: string,
): Promise<StageStamp[]> {
  const found = new Map<string, Date>();
  for (const kind of [STATE_KIND, OUTPUTS_KIND])
    for (const o of await objects.list(`${kind}/${app}/`)) {
      const stage = stageOfKey(kind, app, o.key);
      if (!stage) continue;
      const had = found.get(stage);
      if (!had || had < o.lastModified) found.set(stage, o.lastModified);
    }
  return [...found.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([stage, lastModified]) => ({ stage, lastModified }));
}
