import type { AppDefinition } from "../index.js";
import { isPreviewStage, previewTtlMs } from "../index.js";
import type { StateObjects } from "../providers/state/objects.js";
import { listStages } from "./state-list.js";

/**
 * Preview expiry (docs/environments.md, "Preview expiry"). A preview stage is
 * removed when its pull request closes; one whose close event was missed is
 * removed once it is older than the `ttl` its app declares. This module only
 * DECIDES: it lists the app's stages in the state bucket, keeps those the
 * preview pattern makes, and says which are past their ttl. Removing is the
 * `infra remove` path (`removeStage`), one stage at a time.
 *
 * A stage the pattern does not make (a listed stage, a protected one, a name
 * nobody declared) is never in `previews` and is never removed: it is only
 * named under `kept`.
 */

interface PreviewRow {
  stage: string;
  /** When the stage was last written (its newest state or outputs object). */
  lastModified: string;
  ageMs: number;
  ttlMs: number;
  expired: boolean;
}

export interface PreviewReport {
  app: string;
  accountId: string;
  pattern: string;
  ttl: string;
  /** The instant the ages were taken at. */
  now: string;
  previews: PreviewRow[];
  /** Stages in the bucket that are not previews: never listed as removable, never touched. */
  kept: string[];
}

export async function listPreviews(
  def: AppDefinition,
  objects: Pick<StateObjects, "list">,
  accountId: string,
  now: Date,
): Promise<PreviewReport> {
  if (!def.preview)
    throw new Error(
      `${def.name} declares no preview stages (\`preview:\` in its infra config): there is nothing to expire`,
    );
  const ttlMs = previewTtlMs(def);
  const previews: PreviewRow[] = [];
  const kept: string[] = [];
  for (const { stage, lastModified } of await listStages(objects, def.name)) {
    // `isPreviewStage` is the one definition of "a preview": the pattern makes
    // it and the app does not list it as a stage of its own. A protected stage
    // is a listed one, so it can never be here.
    if (!isPreviewStage(def, stage)) {
      kept.push(stage);
      continue;
    }
    const ageMs = Math.max(0, now.getTime() - lastModified.getTime());
    previews.push({
      stage,
      lastModified: lastModified.toISOString(),
      ageMs,
      ttlMs,
      expired: ageMs > ttlMs,
    });
  }
  return {
    app: def.name,
    accountId,
    pattern: def.preview.pattern,
    ttl: def.preview.ttl ?? "7d",
    now: now.toISOString(),
    previews,
    kept,
  };
}

/** `3d 4h`, `5h`, `20m`: an age for people. */
export function humanAge(ms: number): string {
  const m = Math.floor(ms / 60_000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

export function renderPreviews(
  r: PreviewReport,
  o: { expiredOnly?: boolean } = {},
): string[] {
  const rows = o.expiredOnly ? r.previews.filter((p) => p.expired) : r.previews;
  const lines = rows.map(
    (p) =>
      `${p.stage}  age ${humanAge(p.ageMs)} of ${r.ttl}  ${p.expired ? "EXPIRED" : "live"}  (last written ${p.lastModified})`,
  );
  const expired = r.previews.filter((p) => p.expired).length;
  lines.push(
    `${r.app}: ${r.previews.length} preview(s) matching ${r.pattern}, ${expired} past ${r.ttl}${r.kept.length ? `; left alone: ${r.kept.join(", ")}` : ""}`,
  );
  return lines;
}
