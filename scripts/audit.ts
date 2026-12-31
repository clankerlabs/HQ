#!/usr/bin/env node
// Dependency advisories: `pnpm audit` over the root workspace and the three standalone
// units (apps/gateway, apps/client, apps/site), and the container images the engine pins
// (scripts/audit-images.ts), with an allow-list that must explain every advisory it lets through.
//
//   node scripts/audit.ts                       # fails on any unexplained advisory of high or worse
//   node scripts/audit.ts --audit-level moderate
//   node scripts/audit.ts --verbose              # also print each explained advisory and its reason
//   node scripts/audit.ts --allow-offline       # a registry that cannot be reached is a warning, not a failure
//   node scripts/audit.ts --fixture .=audit.json --fixture apps/site=site.json   # tests: read captured `pnpm audit --json`
//   node scripts/audit.ts --allow-file other.json   # tests: another allow-list than scripts/audit-allow.json
//
// WHY: a public repository whose lockfile carries a flagged pin gets reported, and a
// pin that is flagged but does not apply must say so in writing. scripts/audit-allow.json
// is that writing: each entry names the advisory (GHSA id), the package, why it does not
// apply or when it is fixed, and the date it was written. An entry that matches nothing
// any more is reported (the advisory was fixed: delete the line). Exit codes: 0 clean,
// 1 an advisory nobody explained (or an allow-list entry without a reason or date),
// 2 the registry could not be asked (0 with --allow-offline).
//
// Dependency-free (node:), so it runs before anything is installed.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { auditImages, pinnedImages } from "./audit-images.ts";

const HERE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(HERE), "..");
export const UNITS = [".", "apps/gateway", "apps/client", "apps/site"];
/** The unit an allow-list entry names for a container image's advisory. */
const IMAGES = "images";
const LEVELS = ["info", "low", "moderate", "high", "critical"];
const ALLOW_FILE = path.join(path.dirname(HERE), "audit-allow.json");

/** One advisory, as `pnpm audit` or the Go database tells it. */
export type Advisory = {
  id: string;
  severity: string;
  package: string;
  vulnerable: string;
  patched: string;
  path: string;
};
type RawAdvisory = {
  github_advisory_id?: string;
  id: number;
  severity: string;
  module_name: string;
  vulnerable_versions: string;
  patched_versions: string;
  findings?: { paths?: string[] }[];
};
type AllowEntry = {
  id: string;
  package: string;
  reason: string;
  date: string;
  unit?: string;
};
type Explained = Advisory & { unit: string; reason: string; date: string };
/** What one unit's check found, or why it found nothing. */
type UnitAudit = {
  rows?: Advisory[];
  skip?: boolean;
  invalid?: string[];
  error?: string;
  read?: { name: string }[];
  unread?: { name: string }[];
};

/** The advisories of one `pnpm audit --json` document, as plain rows. */
export function parseAudit(text: string): Advisory[] | null {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || !doc.advisories) return null;
  return Object.values<RawAdvisory>(doc.advisories).map((a) => ({
    id: a.github_advisory_id ?? String(a.id),
    severity: a.severity,
    package: a.module_name,
    vulnerable: a.vulnerable_versions,
    patched: a.patched_versions,
    path: a.findings?.[0]?.paths?.[0] ?? "",
  }));
}

/** The allow-list, or the list of what is wrong with it. */
export function loadAllow(text: string): {
  entries: AllowEntry[];
  errors: string[];
} {
  let doc: { entries?: Partial<AllowEntry>[] } | null;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { entries: [], errors: [`not JSON: ${(e as Error).message}`] };
  }
  const entries = Array.isArray(doc?.entries) ? doc.entries : null;
  if (!entries) return { entries: [], errors: ['no "entries" array'] };
  const errors: string[] = [];
  entries.forEach((e, i) => {
    const at = `entry ${i + 1}${e?.id ? ` (${e.id})` : ""}`;
    if (!/^GHSA-[\w-]+$/.test(e?.id ?? ""))
      errors.push(`${at}: "id" must be a GHSA id`);
    if (typeof e?.package !== "string" || !e.package)
      errors.push(`${at}: "package" is required`);
    if (typeof e?.reason !== "string" || e.reason.trim().length < 20)
      errors.push(`${at}: "reason" is required (a sentence, not a word)`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e?.date ?? ""))
      errors.push(`${at}: "date" must be YYYY-MM-DD`);
    if (e?.unit !== undefined && ![...UNITS, IMAGES].includes(e.unit))
      errors.push(
        `${at}: "unit" must be one of ${[...UNITS, IMAGES].join(", ")}`,
      );
  });
  return { entries: entries as AllowEntry[], errors };
}

const atLeast = (severity: string, level: string) =>
  LEVELS.indexOf(severity) >= LEVELS.indexOf(level);

/** Split one unit's advisories into blocked and explained; note which entries were used. */
export function evaluate(
  rows: Advisory[],
  unit: string,
  allow: AllowEntry[],
  level: string,
  used = new Set<AllowEntry>(),
) {
  const blocked: (Advisory & { unit: string })[] = [];
  const allowed: Explained[] = [];
  for (const r of rows) {
    if (!atLeast(r.severity, level)) continue;
    const hit = allow.find(
      (e) =>
        e.id === r.id &&
        e.package === r.package &&
        (e.unit === undefined || e.unit === unit),
    );
    if (hit) {
      used.add(hit);
      allowed.push({ ...r, unit, reason: hit.reason, date: hit.date });
    } else blocked.push({ ...r, unit });
  }
  return { blocked, allowed };
}

/** Whether this tree holds the unit: a unit it does not carry (the published copy lacks the site app) has nothing to audit. */
export function unitPresent(unit: string, root = ROOT) {
  return (
    unit === IMAGES || fs.existsSync(path.join(root, unit, "pnpm-lock.yaml"))
  );
}

/**
 * The entries no audit used, that are worth reporting: an entry for a unit this tree does not carry is not
 * stale, it simply has nothing to match here.
 */
export function staleEntries(
  entries: AllowEntry[],
  used: Set<AllowEntry>,
  present: (unit: string) => boolean = unitPresent,
) {
  return entries.filter(
    (e) => !used.has(e) && (e.unit === undefined || present(e.unit)),
  );
}

function runAudit(unit: string): UnitAudit {
  const cwd = path.join(ROOT, unit);
  if (!fs.existsSync(path.join(cwd, "pnpm-lock.yaml"))) return { skip: true };
  const r = spawnSync("pnpm", ["audit", "--json"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const rows = parseAudit(r.stdout ?? "");
  return rows
    ? { rows }
    : { error: (r.stderr || r.stdout || "no answer").trim().split("\n")[0] };
}

async function main(argv: string[]) {
  const flag = (n: string) => argv.includes(n);
  const values = (n: string) =>
    argv.flatMap((a, i) => {
      const next = argv[i + 1];
      return a === n && next ? [next] : [];
    });
  const level = values("--audit-level")[0] ?? "high";
  if (!LEVELS.includes(level)) {
    console.error(`audit: --audit-level must be one of ${LEVELS.join(", ")}`);
    return 1;
  }
  const fixtures = new Map<string, string>(
    values("--fixture").map((v) => {
      const i = v.indexOf("=");
      return [v.slice(0, i), v.slice(i + 1)];
    }),
  );
  const allowFile = values("--allow-file")[0] ?? ALLOW_FILE;
  const { entries, errors } = loadAllow(fs.readFileSync(allowFile, "utf8"));
  if (errors.length) {
    console.error(
      `audit: scripts/audit-allow.json is not valid:\n  ${errors.join("\n  ")}`,
    );
    return 1;
  }
  const used = new Set<AllowEntry>();
  const blocked: (Advisory & { unit: string })[] = [];
  const allowed: Explained[] = [];
  const unavailable: string[] = [];
  const units = fixtures.size ? [...fixtures.keys()] : [...UNITS, IMAGES];
  for (const unit of units) {
    const res: UnitAudit = fixtures.has(unit)
      ? {
          rows: parseAudit(fs.readFileSync(fixtures.get(unit)!, "utf8")) ?? [],
        }
      : unit === IMAGES
        ? await auditImages(pinnedImages(ROOT))
        : runAudit(unit);
    if (res.skip) continue;
    if (res.invalid) {
      console.error(`audit images:\n  ${res.invalid.join("\n  ")}`);
      return 1;
    }
    if (res.error) {
      unavailable.push(`${unit}: ${res.error}`);
      continue;
    }
    const rows = res.rows ?? [];
    const e = evaluate(rows, unit, entries, level, used);
    blocked.push(...e.blocked);
    allowed.push(...e.allowed);
    console.log(
      `audit ${unit}: ${rows.length} advisories, ${e.blocked.length} unexplained at ${level} or worse, ${e.allowed.length} explained${res.read && res.unread ? ` (${res.read.length} images read, ${res.unread.length} not: ${res.unread.map((i) => i.name).join(", ")})` : ""}`,
    );
  }
  if (flag("--verbose"))
    for (const a of allowed)
      console.log(
        `  allowed ${a.id} ${a.package} (${a.severity}, ${a.unit}, ${a.date}): ${a.reason}`,
      );
  for (const e of staleEntries(entries, used))
    if (!unavailable.length && !fixtures.size)
      console.log(
        `  stale allow-list entry ${e.id} ${e.package}: no unit reports it any more; delete it`,
      );
  if (blocked.length) {
    console.error(`\naudit: ${blocked.length} unexplained advisory(ies):`);
    for (const b of blocked)
      console.error(
        `  ${b.severity.padEnd(8)} ${b.id} ${b.package} ${b.vulnerable} (fixed in ${b.patched}) in ${b.unit}: ${b.path}`,
      );
    console.error(
      "Fix them (an override in pnpm-workspace.yaml, a newer release, or the image's pin) or explain them in scripts/audit-allow.json.",
    );
    return 1;
  }
  if (unavailable.length) {
    console.error(
      `\naudit: the registry could not be asked:\n  ${unavailable.join("\n  ")}`,
    );
    return flag("--allow-offline") ? 0 : 2;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === HERE)
  process.exit(await main(process.argv.slice(2)));
