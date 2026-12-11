import * as fs from "node:fs";
import * as path from "node:path";
import { normaliseRepoUrl } from "../schema/fleet.js";
import type { FleetStatus, FleetStatusRow } from "./fleet-status.js";

/**
 * The last drift result per repository and stage, for `orchestrator fleet status
 * --drift-dir <dir>` (docs/environments.md, "Drift"). A scheduled drift run
 * (the `drift` action of the rendered pipelines) keeps the markdown summary `orchestrator infra drift
 * --summary-out` writes, as `<owner>__<repo>__<stage>.md`, with the time it
 * checked in a trailing `<!-- checked: <ISO time> -->` line. A directory of
 * those, however it was collected (downloaded artifacts, a checkout of a
 * results branch), is all this reads: read-only, no network, optional. A
 * file whose name or header is not understood is reported as `unreadable`,
 * never skipped and never guessed.
 */

type DriftState = "drift" | "no drift" | "unreadable";

export interface FleetStatusDrift {
  stage: string;
  state: DriftState;
  /** ISO time of the check: the file's own line, else its modification time. */
  checked?: string;
}

export interface DriftFile {
  /** `owner/repo`, lowercase. */
  slug: string;
  stage: string;
  state: DriftState;
  checked?: string;
  file: string;
}

const NAME = /^([A-Za-z0-9-]+)__(.+)__([A-Za-z0-9_-]+)\.md$/;
const HEADER = /^###\s.*?:\s(no drift|drift)\b/m;
const CHECKED = /<!--\s*checked:\s*([0-9T:.\-+Z]+)\s*-->/;

export function readDriftDir(dir: string): DriftFile[] {
  const out: DriftFile[] = [];
  for (const file of fs.readdirSync(dir).sort()) {
    const m = NAME.exec(file);
    if (!m) continue;
    const full = path.join(dir, file);
    const text = fs.readFileSync(full, "utf8");
    const head = HEADER.exec(text);
    const at = CHECKED.exec(text)?.[1] ?? fs.statSync(full).mtime.toISOString();
    const checked = Number.isNaN(Date.parse(at))
      ? undefined
      : new Date(at).toISOString();
    out.push({
      slug: `${m[1]}/${m[2]}`.toLowerCase(),
      stage: m[3]!,
      state: head ? (head[1] as "drift" | "no drift") : "unreadable",
      ...(checked ? { checked } : {}),
      file,
    });
  }
  return out;
}

/** Hangs each repository's drift results on its row; a result for a repository the fleet does not list is a warning. Pure. */
export function applyDrift(
  status: FleetStatus,
  files: readonly DriftFile[],
): FleetStatus {
  const by = new Map<string, DriftFile[]>();
  for (const f of files) by.set(f.slug, [...(by.get(f.slug) ?? []), f]);
  const known = new Set<string>();
  const entries = status.entries.map((e): FleetStatusRow => {
    const id = normaliseRepoUrl(e.url);
    const key = (id?.slug ?? e.slug).toLowerCase();
    known.add(key);
    const mine = by.get(key);
    if (!mine) return e;
    return {
      ...e,
      drift: mine
        .map((f) => ({
          stage: f.stage,
          state: f.state,
          ...(f.checked ? { checked: f.checked } : {}),
        }))
        .sort((a, b) => a.stage.localeCompare(b.stage)),
    };
  });
  const warnings = [...status.warnings];
  for (const slug of [...by.keys()].sort())
    if (!known.has(slug))
      warnings.push(
        `drift results for ${slug}, which the fleet does not list (ignored)`,
      );
  return { ...status, entries, warnings };
}

/** `staging ok · production DRIFT (checked …)`, the fragment a status row carries. */
export function renderDrift(drift: readonly FleetStatusDrift[]): string {
  const part = (d: FleetStatusDrift) =>
    `${d.stage} ${d.state === "drift" ? "DRIFT" : d.state === "no drift" ? "clean" : "unreadable"}${d.checked ? ` (${d.checked})` : ""}`;
  return `drift: ${drift.map(part).join(", ")}`;
}
