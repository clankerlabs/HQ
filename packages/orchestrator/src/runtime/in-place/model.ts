import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ActionNeededError } from "../../action-needed.js";
import { parseJsonc } from "../../devcontainer/jsonc.js";
import { readDevcontainer } from "../../devcontainer/read.js";
import { FEATURES_SRC } from "../../egress/sources.js";
import {
  installOrder,
  optionWords,
  readFeatureManifest,
  type FeatureManifest,
} from "../../features/build.js";
import {
  parseFeatures,
  type FeatureName,
  type FeatureRequest,
} from "../../features/catalog.js";
import type { FleetTarget } from "../../fleet/list.js";
import { isSha } from "../../schema/fleet.js";
import { credentialsOf, type InPlaceSwap } from "./credentials.js";
import { inPlaceHow } from "./features.js";

/**
 * THE IN-PLACE MODEL: what one sandbox has to be, read from the fleet and from each repository's own
 * dev-container file, as plain data. It is the same declaration a pod is built from (the resolved
 * manifest: the Features, the services, the env file, the hooks), read for a place that has no
 * container, so `render.ts` can turn it into ONE script and a test can read it without running it.
 *
 * Pure but for the Feature folders it embeds (read from the engine's checkout, `root`).
 */

/** Where a repository declares its container. */
export const DEVCONTAINER_PATH = ".devcontainer/devcontainer.json";

/** An env name: what a shell assigns to, and nothing a shell could read as more. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface InPlaceHook {
  /** The command, run in the repository with the env file sourced. */
  run: string;
  /** What the log calls it. */
  name: string;
  /** A failing fatal hook fails the setup; a non-fatal one warns. */
  fatal: boolean;
}

export interface InPlaceRepo {
  name: string;
  /** Relative to the HQ repository's folder (`../app`, or what the layout says). */
  path: string;
  url: string;
  /** A branch or tag to check out after a clone; absent for a pinned commit (the clone stays on its default branch). */
  ref?: string;
  /** Path, relative to the repository, of the env file (mode 0600). Absent without a dev-container file. */
  envFile?: string;
  /** Plain entries, in the order the file lists them. */
  env: [string, string][];
  /** Names read from the sandbox's own environment at run time (never a name the proxy swaps). */
  secrets: string[];
  /** Like `secrets`, skipped when the sandbox does not hold them. */
  optionalSecrets: string[];
  /** `env.minted`: made at random by the script, once, and kept under the state folder. */
  minted: string[];
  /** `egress.proxy.secrets`: the env file holds the token; no value is read or written here. */
  swapped: InPlaceSwap[];
  /** `services.postgres.exports`: env name → database. */
  postgresExports: [string, string][];
  hooks: { postClone: InPlaceHook[]; provision: InPlaceHook[] };
  /** What this repository declares that nothing here does (printed with the limits). */
  notDone: string[];
}

interface InPlaceFeatureStep {
  name: FeatureName;
  /** The `name=value` words of the options asked for. */
  words: string[];
  /** Changes when the Feature's files or its options do: a step is done once per hash. */
  hash: string;
  node: boolean;
  apt: string[];
  usedBy: string[];
}

interface InPlaceSkip {
  feature: string;
  why: string;
  usedBy: string[];
}

interface InPlacePostgres {
  port: number;
  databases: string[];
  /** The major a repository asked for; absent = the system's own. */
  major?: number;
  usedBy: string[];
}

/** A file of the Features folder, embedded in the script so it needs nothing but itself. */
export interface EmbeddedFile {
  /** Relative to the Features folder (`install-feature.sh`, `src/python/install.sh`). */
  path: string;
  content: string;
}

export interface InPlaceModel {
  repos: InPlaceRepo[];
  /** In install order. */
  steps: InPlaceFeatureStep[];
  skipped: InPlaceSkip[];
  postgres?: InPlacePostgres;
  /** Packages the steps need on top of the script's own. */
  apt: string[];
  node: boolean;
  /** The pnpm the Features install with: the one the base image pins (`ARG PNPM_VERSION`), activated through corepack when the sandbox has none. */
  pnpm: string;
  files: EmbeddedFile[];
  /** What a person is told is not here, in this order: standing facts, then what the fleet declares. */
  limits: string[];
}

/** The facts that hold for every sandbox, whatever the fleet declares. */
const STANDING_LIMITS: readonly string[] = [
  "no isolation between the repositories: they share one machine, one user, one network and one set of files",
  "no egress proxy of ours: the platform's own network rules apply, and the allow list of a repository's `egress` block is not enforced here",
  "one person: everything runs as the user who runs the script, with the credentials of that user and of the sandbox",
  "nothing keeps it current: a service started here lives as long as the sandbox does, and no repository is synced after the script ends",
];

export interface BuildInPlaceInput {
  /** The folder of the HQ repository (the one holding `.hq/`): every repository's path is relative to it. */
  hqRoot: string;
  /** The checkouts to set up (the fleet's, without the HQ's own). */
  targets: readonly FleetTarget[];
  /** The text of a repository's dev-container file, or undefined when it has none. */
  readDevcontainerText: (target: FleetTarget) => string | undefined;
  /** The engine checkout the Feature folders are read from. */
  root: string;
  env?: NodeJS.ProcessEnv;
}

function hookOf(h: string | { run: string; name?: string; fatal: boolean }) {
  const run = typeof h === "string" ? h : h.run;
  const fatal = typeof h === "string" ? true : h.fatal;
  const named = typeof h === "string" ? undefined : h.name;
  const first = run.split("\n")[0]!.trim();
  return {
    run,
    fatal,
    name: named ?? (first.length > 60 ? `${first.slice(0, 57)}...` : first),
  } satisfies InPlaceHook;
}

function embed(root: string, rel: string): EmbeddedFile {
  return {
    path: rel,
    content: fs.readFileSync(
      path.join(root, "images", "features", rel),
      "utf8",
    ),
  };
}

/** The files of one Feature's folder (`devcontainer-feature.json`, `install.sh`, `sources.json` if it has one). */
function featureFiles(root: string, name: string): EmbeddedFile[] {
  const dir = path.join(root, FEATURES_SRC, name);
  const rel = (f: string) => path.posix.join("src", name, f);
  return fs
    .readdirSync(dir)
    .filter((f) => fs.statSync(path.join(dir, f)).isFile())
    .sort()
    .map((f) => embed(root, rel(f)));
}

export function buildInPlaceModel(input: BuildInPlaceInput): InPlaceModel {
  const { targets, root } = input;
  const missing = targets.filter((t) => !t.present).map((t) => t.name);
  if (missing.length > 0)
    throw new ActionNeededError(
      `the setup script is made from each repository's own dev-container file, and ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not checked out next to the HQ: run \`hq fleet clone\` first (the script clones them too, on a sandbox that has none)`,
    );

  const repos: InPlaceRepo[] = [];
  const asked: { repo: string; request: FeatureRequest }[] = [];
  const problems: string[] = [];
  let postgres: InPlacePostgres | undefined;
  const wantPostgres = (repo: string, p: Partial<InPlacePostgres>): void => {
    if (!postgres) {
      postgres = {
        port: p.port ?? 5432,
        databases: [...(p.databases ?? [])],
        ...(p.major !== undefined ? { major: p.major } : {}),
        usedBy: [repo],
      };
      return;
    }
    if (p.port !== undefined && p.port !== postgres.port)
      problems.push(
        `${repo} asks for Postgres on port ${p.port} and ${postgres.usedBy.join(", ")} on ${postgres.port}: one sandbox runs one cluster, so name one port`,
      );
    if (p.major !== undefined) {
      if (postgres.major !== undefined && postgres.major !== p.major)
        problems.push(
          `${repo} asks for Postgres ${p.major} and ${postgres.usedBy.join(", ")} for ${postgres.major}: one sandbox runs one cluster`,
        );
      else postgres.major = p.major;
    }
    for (const d of p.databases ?? [])
      if (!postgres.databases.includes(d)) postgres.databases.push(d);
    postgres.usedBy.push(repo);
  };

  for (const t of targets) {
    const base = {
      name: t.name,
      path: path.relative(input.hqRoot, t.dir).split(path.sep).join("/"),
      url: t.url,
      ...(isSha(t.ref) ? {} : { ref: t.ref }),
    };
    const text = input.readDevcontainerText(t);
    if (text === undefined) {
      repos.push({
        ...base,
        env: [],
        secrets: [],
        optionalSecrets: [],
        minted: [],
        swapped: [],
        postgresExports: [],
        hooks: { postClone: [], provision: [] },
        notDone: [
          `${t.name}: no ${DEVCONTAINER_PATH}, so it is cloned and nothing else is done for it`,
        ],
      });
      continue;
    }
    const label = `${t.name}/${DEVCONTAINER_PATH}`;
    const read = readDevcontainer(text, {
      label,
      hostRef: "./hosts/in-place.yml",
      repo: { name: t.name, url: t.url },
      env: input.env,
    });
    if (!read.ok) {
      problems.push(...read.errors.map((e) => `${label}: ${e}`));
      continue;
    }
    const m = read.manifest;
    const { features, errors } = parseFeatures(
      (parseJsonc(text) as Record<string, unknown>).features,
    );
    problems.push(...errors.map((e) => `${label}: ${e}`));
    for (const f of features) asked.push({ repo: t.name, request: f });
    const envFile = m.env.file;
    if (path.posix.isAbsolute(envFile) || envFile.split("/").includes(".."))
      problems.push(`${label}: \`env.file\` stays inside the repository`);
    for (const n of [
      ...Object.keys(m.env.static),
      ...m.env.secrets,
      ...m.env.optionalSecrets,
      ...m.env.minted,
      ...Object.keys(m.services.postgres?.exports ?? {}),
    ])
      if (!ENV_NAME.test(n))
        problems.push(`${label}: \`${n}\` is not an environment variable name`);
    const notDone: string[] = [];
    const templated = Object.keys(m.env.templated);
    if (templated.length > 0)
      notDone.push(
        `${t.name}: ${templated.join(", ")} (\`env.templated\`) name a pod's hostname and are not written`,
      );
    if (m.env.computed.length > 0)
      notDone.push(
        `${t.name}: ${m.env.computed.flatMap((c) => c.exports).join(", ") || "its computed entries"} (\`env.computed\`) are made by a script the pod's runner runs and are not written`,
      );
    if (m.resources.r2.length + m.resources.upstash.length > 0)
      notDone.push(
        `${t.name}: its \`resources\` (${[...m.resources.r2, ...m.resources.upstash].map((r) => r.name).join(", ")}) are made by the host's stage and are not made here`,
      );
    if (m.services.redis)
      notDone.push(
        `${t.name}: \`services.redis\` is a container and is not started (its exports are not written)`,
      );
    if (m.services.s3)
      notDone.push(
        `${t.name}: \`services.s3\` is a container and is not started (its exports are not written)`,
      );
    // The credentials for other hosts are held as a pod holds them: a token in the env file, the value
    // with whatever proxy the platform runs. Only a proxy the repository turned on swaps anything.
    const creds = credentialsOf(m, t.name);
    const swapped = creds.swapped;
    if (m.egress?.proxy?.enabled)
      notDone.push(
        `${t.name}: the allow list of its \`egress\` block is not enforced${swapped.length > 0 ? `, and the values behind ${swapped.map((s) => s.name).join(", ")} are held by the platform's proxy, not here (its env file holds their tokens)` : ""}`,
      );
    if (m.services.postgres)
      wantPostgres(t.name, {
        port: m.services.postgres.port ?? 5432,
        databases: m.services.postgres.databases,
        ...(typeof m.services.postgres.version === "number"
          ? { major: m.services.postgres.version }
          : {}),
      });
    repos.push({
      ...base,
      envFile,
      env: Object.entries(m.env.static),
      secrets: creds.secrets,
      optionalSecrets: creds.optionalSecrets,
      minted: creds.minted,
      swapped,
      postgresExports: Object.entries(m.services.postgres?.exports ?? {}),
      hooks: {
        postClone: m.hooks.postClone.map(hookOf),
        provision: m.hooks.provision.map(hookOf),
      },
      notDone,
    });
  }

  // The Features: one install per Feature per sandbox, whoever asks for it.
  const manifests: Record<string, FeatureManifest> = {};
  for (const { request } of asked)
    manifests[request.name] ??= readFeatureManifest(root, request.name);
  const requested = new Map<
    FeatureName,
    { request: FeatureRequest; words: string[]; by: string[] }
  >();
  for (const { repo, request } of asked) {
    let words: string[];
    try {
      words = optionWords(manifests[request.name]!, request);
    } catch (e) {
      problems.push(`${repo}/${DEVCONTAINER_PATH}: ${(e as Error).message}`);
      continue;
    }
    const earlier = requested.get(request.name);
    if (!earlier) requested.set(request.name, { request, words, by: [repo] });
    else if (earlier.words.join(" ") !== words.join(" "))
      problems.push(
        `${repo} asks for ${request.name} with \`${words.join(" ") || "no options"}\` and ${earlier.by[0]} with \`${earlier.words.join(" ") || "no options"}\`: one sandbox holds one install, so name the same options`,
      );
    else earlier.by.push(repo);
  }
  if (problems.length > 0) throw new ActionNeededError(problems.join("\n"));

  const order = installOrder(
    [...requested.values()].map((r) => r.request),
    manifests,
  );
  const steps: InPlaceFeatureStep[] = [];
  const skipped: InPlaceSkip[] = [];
  const files: EmbeddedFile[] = [];
  let node = false;
  const apt: string[] = [];
  for (const req of order) {
    const by = requested.get(req.name)!.by;
    const how = inPlaceHow(req.name);
    if (how.how === "skip") {
      skipped.push({ feature: req.name, why: how.why, usedBy: by });
      continue;
    }
    if (how.how === "postgres") {
      // The cluster is the system's; the repositories' own `services.postgres` says the rest.
      wantPostgres(by.join(", "), {});
      continue;
    }
    const w = requested.get(req.name)!.words;
    const own = featureFiles(root, req.name);
    files.push(...own);
    steps.push({
      name: req.name,
      words: w,
      hash: crypto
        .createHash("sha256")
        .update(JSON.stringify([own, w]))
        .digest("hex")
        .slice(0, 12),
      node: how.node === true,
      apt: [...(how.apt ?? [])],
      usedBy: by,
    });
    if (how.node) node = true;
    for (const p of how.apt ?? []) if (!apt.includes(p)) apt.push(p);
  }
  if (steps.length > 0) files.unshift(embed(root, "install-feature.sh"));

  const pnpm = /^ARG PNPM_VERSION=(\d+\.\d+\.\d+)$/m.exec(
    fs.readFileSync(path.join(root, "images", "base", "Dockerfile"), "utf8"),
  )?.[1];
  if (pnpm === undefined)
    throw new Error("images/base/Dockerfile pins no `ARG PNPM_VERSION=x.y.z`");
  const limits = [
    ...STANDING_LIMITS,
    ...skipped.map(
      (s) =>
        `${s.feature} is not installed (${s.why}); asked by ${s.usedBy.join(", ")}`,
    ),
    ...repos.flatMap((r) => r.notDone),
  ];
  return {
    repos,
    steps,
    skipped,
    ...(postgres ? { postgres } : {}),
    apt,
    node,
    pnpm,
    files,
    limits,
  };
}
