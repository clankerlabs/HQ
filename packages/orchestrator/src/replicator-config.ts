import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DoctorFinding } from "./doctor.js";

/**
 * The `replicas` block of `orchestrator.config.ts`: the targets a repository's release is
 * published to (the replicator design page, D2). This file holds the whole of its logic: the shape,
 * the refusals and what `orchestrator doctor --dir` reports about each target. The config's
 * `app()` runs the shape checks when the file loads; the doctor adds the ones that need the
 * repository on disk (the manifest is there, the entry does not name this repository itself).
 *
 * Nothing here reads a stored value or opens a network connection. The doctor is handed the set of
 * stored NAMES (never values) by its caller, and reads a target's last published tag only from a
 * checkout that already exists next to this repository.
 */

const REPLICA_MODES = ["push", "branch"] as const;
export type ReplicaMode = (typeof REPLICA_MODES)[number];

/**
 * The deployment values a target may declare (D3): owner-specific data the copy's own files are
 * rendered with at export. The list is closed; a key that is not here is refused.
 */
const REPLICA_VALUE_KEYS = [
  "siteDomain",
  "pagesProject",
  "appDomain",
  "appPagesProject",
  "stateAccountId",
] as const;
export type ReplicaValueKey = (typeof REPLICA_VALUE_KEYS)[number];

export interface ReplicaDeclaration {
  /** Lowercase letters, digits and dashes: the job name of the rendered workflow and the name of `replicas/<name>/` and `replicas/<name>.json`. */
  name: string;
  /** The target repository, `owner/name`. */
  repository: string;
  /** The export manifest, a path inside this repository (`replicas/<name>.json`). */
  manifest: string;
  /** `push`: the commit and tag go to the target's main. `branch`: only to `upgrade/<tag>`. */
  mode: ReplicaMode;
  /** The display name the copy's README title carries. */
  ownerName?: string;
  /**
   * Declared deployment values of the target: `siteDomain` and `pagesProject` for its landing page,
   * `appDomain` and `appPagesProject` for its web app (a pair is both or neither), and `stateAccountId`, the
   * account that holds its state, with either. None: the copy deploys nothing.
   */
  values?: Partial<Record<ReplicaValueKey, string>>;
}

const ENTRY_KEYS = [
  "name",
  "repository",
  "manifest",
  "mode",
  "ownerName",
  "values",
] as const;

const REPLICA_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const REPOSITORY =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[\w.-]{1,100}$/;
const hasControl = (s: string) =>
  [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

const VALUE_RULES: Record<ReplicaValueKey, { test: RegExp; shape: string }> = {
  siteDomain: {
    test: /^(?=.{1,52}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    shape:
      "a lowercase host name of at most 52 characters, such as `docs.example.org`",
  },
  pagesProject: {
    test: /^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/,
    shape:
      "lowercase letters, digits and dashes, at most 56, not ending in a dash",
  },
  appDomain: {
    test: /^(?=.{1,52}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    shape:
      "a lowercase host name of at most 52 characters, such as `app.example.org`",
  },
  appPagesProject: {
    test: /^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/,
    shape:
      "lowercase letters, digits and dashes, at most 56, not ending in a dash",
  },
  stateAccountId: {
    test: /^[0-9a-f]{32}$/,
    shape: "a 32-character lowercase hex account id",
  },
};

/** What a target can publish, each as the pair of values that declares it. */
const VALUE_GROUPS: readonly (readonly ReplicaValueKey[])[] = [
  ["siteDomain", "pagesProject"],
  ["appDomain", "appPagesProject"],
];

/**
 * What the values of one entry say as a whole, beyond the shape of each: a pair is both or neither, the
 * account of the state comes with a pair and with nothing else, and the landing page and the app are two
 * projects on two domains. Mirrors the exporter's own check (`replicator/lib/export.mjs`), so a mistake is
 * refused when the config loads and not at the first release.
 */
function valueGroupProblems(values: Record<string, unknown>): string[] {
  const out: string[] = [];
  const has = (k: string) => values[k] !== undefined;
  for (const group of VALUE_GROUPS) {
    const missing = group.filter((k) => !has(k));
    if (missing.length && missing.length < group.length)
      out.push(
        `values: declare ${group.join(" and ")} together or neither (${missing.join(", ")} is missing)`,
      );
  }
  const declares = VALUE_GROUPS.some((g) => g.every(has));
  if (has("stateAccountId") && !declares)
    out.push(
      `values.stateAccountId declares nothing alone: add ${VALUE_GROUPS.map((g) => g.join(" and ")).join(", or ")}`,
    );
  if (declares && !has("stateAccountId"))
    out.push(
      "values: declare stateAccountId, the account that holds the copy's state, with the domains",
    );
  for (const [a, b] of [
    ["siteDomain", "appDomain"],
    ["pagesProject", "appPagesProject"],
  ] as const)
    if (has(a) && has(b) && values[a] === values[b])
      out.push(
        `values.${a} and values.${b} are both ${String(values[a])}: the landing page and the app are two projects on two domains`,
      );
  return out;
}

/** What the doctor and the checks need that the entries alone do not say. */
export interface ReplicaContext {
  /** This repository, `owner/name`: an entry naming it is refused. */
  self?: string | undefined;
  /** This repository's root. Present: every manifest must be a file inside it. */
  dir?: string | undefined;
  /**
   * The seam for the manifest classification check (a manifest must classify every tracked file).
   * It gets the manifest's absolute path and the repository root and returns one message per
   * problem. The export manifest's own reader owns the rule, so this module does not repeat it;
   * absent, the check is not made.
   */
  classifyManifest?:
    | ((manifestFile: string, dir: string) => string[])
    | undefined;
}

const sameRepository = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

/** `owner/name` of a GitHub remote URL (`https://github.com/o/n.git`, `git@github.com:o/n`), else undefined. */
export function repositoryFromRemote(url: string): string | undefined {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    url.trim(),
  );
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** This repository's `owner/name`: `GITHUB_REPOSITORY` when set, else the `origin` remote of the checkout. */
function selfRepository(
  dir: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const fromEnv = env.GITHUB_REPOSITORY?.trim();
  if (fromEnv && REPOSITORY.test(fromEnv)) return fromEnv;
  try {
    const url = execFileSync(
      "git",
      ["-C", dir, "remote", "get-url", "origin"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return repositoryFromRemote(url);
  } catch {
    return undefined;
  }
}

/** Why a manifest path is not a path inside the repository, or undefined. Pure: it reads nothing. */
function manifestPathProblem(manifest: unknown): string | undefined {
  if (typeof manifest !== "string" || !manifest.trim())
    return "manifest must be a path inside this repository (`replicas/<name>.json`)";
  if (
    manifest.includes("\\") ||
    manifest.includes("\0") ||
    manifest.startsWith("/") ||
    /^[A-Za-z]:/.test(manifest)
  )
    return `manifest \`${manifest}\` must be a relative path written with forward slashes`;
  if (
    manifest.split("/").some((s) => s === ".." || s === "." || s === "") ||
    path.posix.normalize(manifest) !== manifest
  )
    return `manifest \`${manifest}\` must stay inside this repository: no \`..\`, \`.\` or empty segment`;
  if (!manifest.endsWith(".json"))
    return `manifest \`${manifest}\` must be a .json file`;
  return undefined;
}

/** Why the manifest is not a readable file inside `dir` (a link out of it counts), or undefined. */
function manifestFileProblem(
  manifest: string,
  dir: string,
): string | undefined {
  const file = path.join(dir, manifest);
  let real: string;
  let root: string;
  try {
    root = fs.realpathSync(dir);
    real = fs.realpathSync(file);
  } catch {
    return `manifest \`${manifest}\` is not in this repository`;
  }
  if (real !== root && !real.startsWith(root + path.sep))
    return `manifest \`${manifest}\` resolves outside this repository`;
  if (!fs.statSync(real).isFile())
    return `manifest \`${manifest}\` is not a file`;
  return undefined;
}

/**
 * Every problem with a `replicas` block, one message each. Shape only without a context; with
 * one, also the entry that names this repository itself and the manifests on disk. Never throws.
 */
export function replicaProblems(
  replicas: unknown,
  ctx: ReplicaContext = {},
): string[] {
  if (replicas === undefined) return [];
  if (!Array.isArray(replicas)) return ["replicas must be a list of entries"];
  const problems: string[] = [];
  const names = new Map<string, number>();
  const repositories = new Map<string, number>();
  for (const [i, e] of replicas.entries()) {
    const at = (m: string) =>
      `replicas[${i}]${typeof e?.name === "string" ? ` (${e.name})` : ""}: ${m}`;
    if (e === null || typeof e !== "object" || Array.isArray(e)) {
      problems.push(
        `replicas[${i}] must be an entry with a name, repository, manifest and mode`,
      );
      continue;
    }
    for (const k of Object.keys(e))
      if (!(ENTRY_KEYS as readonly string[]).includes(k))
        problems.push(
          at(`unknown key \`${k}\` (known: ${ENTRY_KEYS.join(", ")})`),
        );
    if (typeof e.name !== "string" || !REPLICA_NAME.test(e.name))
      problems.push(
        at(
          `name \`${String(e.name)}\` must be lowercase letters, digits and dashes (at most 40), starting with a letter`,
        ),
      );
    else if (names.has(e.name))
      problems.push(
        at(
          `name is also the name of replicas[${names.get(e.name)}]: a name is a job and a folder`,
        ),
      );
    else names.set(e.name, i);
    if (typeof e.repository !== "string" || !REPOSITORY.test(e.repository))
      problems.push(
        at(`repository \`${String(e.repository)}\` must be \`owner/name\``),
      );
    else {
      const key = e.repository.toLowerCase();
      if (repositories.has(key))
        problems.push(
          at(
            `repository ${e.repository} is also the target of replicas[${repositories.get(key)}]: one repository, one replica`,
          ),
        );
      else repositories.set(key, i);
      if (ctx.self !== undefined && sameRepository(e.repository, ctx.self))
        problems.push(
          at(
            `repository ${e.repository} is this repository: a replica is never published to its own source`,
          ),
        );
    }
    if (!(REPLICA_MODES as readonly unknown[]).includes(e.mode))
      problems.push(
        at(
          `mode \`${String(e.mode)}\` must be one of ${REPLICA_MODES.join(", ")}`,
        ),
      );
    const pathProblem = manifestPathProblem(e.manifest);
    if (pathProblem) problems.push(at(pathProblem));
    else if (ctx.dir !== undefined) {
      const fileProblem = manifestFileProblem(e.manifest, ctx.dir);
      if (fileProblem) problems.push(at(fileProblem));
      else if (ctx.classifyManifest)
        for (const p of ctx.classifyManifest(
          path.join(ctx.dir, e.manifest),
          ctx.dir,
        ))
          problems.push(at(`manifest \`${e.manifest}\`: ${p}`));
    }
    if (e.ownerName !== undefined)
      if (
        typeof e.ownerName !== "string" ||
        !e.ownerName.trim() ||
        e.ownerName !== e.ownerName.trim() ||
        e.ownerName.length > 80 ||
        hasControl(e.ownerName)
      )
        problems.push(
          at(
            "ownerName must be a name of at most 80 characters, on one line, with no space at either end",
          ),
        );
    if (e.values !== undefined) {
      if (
        e.values === null ||
        typeof e.values !== "object" ||
        Array.isArray(e.values)
      )
        problems.push(at("values must be an object of declared keys"));
      else
        for (const [k, v] of Object.entries(e.values)) {
          const rule = (
            VALUE_RULES as Record<string, (typeof VALUE_RULES)[ReplicaValueKey]>
          )[k];
          if (!rule)
            problems.push(
              at(
                `values.${k} is not a declared value (declared: ${REPLICA_VALUE_KEYS.join(", ")})`,
              ),
            );
          else if (typeof v !== "string" || !rule.test.test(v))
            problems.push(at(`values.${k} must be ${rule.shape}`));
        }
      if (e.values !== null && typeof e.values === "object")
        for (const p of valueGroupProblems(e.values as Record<string, unknown>))
          problems.push(at(p));
    }
  }
  return problems;
}

/** The shape checks, thrown the way `app()` throws the rest of the config's refusals. */
export function assertReplicas(replicas: unknown): void {
  const problems = replicaProblems(replicas);
  if (problems.length)
    throw new Error(`orchestrator.app: ${problems.join("; ")}`);
}

// ── the doctor ──────────────────────────────────────────────────────────────

/**
 * The stored names of the App that publishes to a replica: the current ones and the ones read for one
 * release when the current are absent. One place, so a per-target naming is one change.
 */
export function replicaAppNames(): {
  current: { appId: string; privateKey: string };
  legacy: { appId: string; privateKey: string };
} {
  return {
    current: {
      appId: "replicatorAppId",
      privateKey: "replicatorAppPrivateKey",
    },
    legacy: {
      appId: "distributionAppId",
      privateKey: "distributionAppPrivateKey",
    },
  };
}

/**
 * The files a copy records where it came from, newest name first. The second is the name a copy
 * published before the rename carries; it is read, never written, and only to report a target's last tag.
 */
const SOURCE_MARKERS = [".replica/source.json", ".distribution/source.json"];
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** The release tag a copy's source marker records, or undefined when the text is not a marker. */
export function publishedTag(markerText: string): string | undefined {
  try {
    const tag = (JSON.parse(markerText) as { source?: { tag?: unknown } })
      .source?.tag;
    return typeof tag === "string" && TAG.test(tag) ? tag : undefined;
  } catch {
    return undefined;
  }
}

export interface ReplicaDoctorOptions {
  dir: string;
  env: NodeJS.ProcessEnv;
  /** The stored names of the stage, never a value. Absent: the App values are not checked. */
  storedNames?: ReadonlySet<string> | undefined;
  /** Why `storedNames` is absent, for the note. */
  storedNamesNote?: string | undefined;
  /** The text of a target's source marker when it is readable locally (default: a checkout of the target beside this repository). */
  readSource?: ((repository: string) => string | undefined) | undefined;
  classifyManifest?: ReplicaContext["classifyManifest"];
}

/** A checkout of the target next to this repository (`../<name>`), read-only; nothing is fetched. */
function localSource(dir: string, repository: string): string | undefined {
  const base = path.resolve(dir, "..", repository.split("/")[1]!);
  for (const rel of SOURCE_MARKERS)
    try {
      return fs.readFileSync(path.join(base, rel), "utf8");
    } catch {
      /* not there: try the next name */
    }
  return undefined;
}

/**
 * One finding per fact about each replica: what it publishes where, the last tag the target
 * holds (when a local checkout says), and whether the App that publishes to it has its stored
 * values. Names only: no value is read, held or printed.
 */
export function replicaFindings(
  replicas: readonly ReplicaDeclaration[] | undefined,
  configFile: string,
  o: ReplicaDoctorOptions,
): DoctorFinding[] {
  if (!replicas?.length) return [];
  const out: DoctorFinding[] = [];
  const add = (level: DoctorFinding["level"], message: string) =>
    out.push({ area: "replicas", level, message, files: [configFile] });
  const problems = replicaProblems(replicas, {
    self: selfRepository(o.dir, o.env),
    dir: o.dir,
    classifyManifest: o.classifyManifest,
  });
  for (const p of problems) add("skew", p);
  const refused = new Set(
    problems.flatMap((p) => /^replicas\[(\d+)\]/.exec(p)?.[1] ?? []),
  );
  const names = replicaAppNames();
  for (const [i, r] of replicas.entries()) {
    if (refused.has(String(i))) continue;
    add(
      "ok",
      `replica ${r.name}: ${r.mode} to ${r.repository}, manifest ${r.manifest}`,
    );
    const text = (o.readSource ?? ((repo) => localSource(o.dir, repo)))(
      r.repository,
    );
    const tag = text === undefined ? undefined : publishedTag(text);
    add(
      "ok",
      tag
        ? `replica ${r.name}: ${r.repository} last published ${tag}`
        : `replica ${r.name}: last published tag not read (${text === undefined ? `no checkout of ${r.repository} beside this repository` : "its source marker is not readable"})`,
    );
    if (o.storedNames === undefined) {
      add(
        "ok",
        `replica ${r.name}: App values not checked${o.storedNamesNote ? ` (${o.storedNamesNote})` : ""}`,
      );
      continue;
    }
    const held = (current: string, legacy: string) =>
      o.storedNames!.has(current)
        ? ("current" as const)
        : o.storedNames!.has(legacy)
          ? ("legacy" as const)
          : ("absent" as const);
    const id = held(names.current.appId, names.legacy.appId);
    const key = held(names.current.privateKey, names.legacy.privateKey);
    const missing = [
      ...(id === "absent" ? [names.current.appId] : []),
      ...(key === "absent" ? [names.current.privateKey] : []),
    ];
    const old = [
      ...(id === "legacy" ? [names.legacy.appId] : []),
      ...(key === "legacy" ? [names.legacy.privateKey] : []),
    ];
    if (missing.length)
      add(
        "warn",
        `replica ${r.name}: the App that publishes to ${r.repository} is not configured (${missing.join(", ")} not stored): \`hq setup app link --purpose replicator --repository ${r.repository}\``,
      );
    else if (old.length)
      add(
        "warn",
        `replica ${r.name}: the App is configured under the old names (${old.join(", ")}): store it as ${names.current.appId} and ${names.current.privateKey}; the old names are read for one release`,
      );
    else
      add(
        "ok",
        `replica ${r.name}: the App values ${names.current.appId} and ${names.current.privateKey} are stored`,
      );
  }
  return out;
}
