import { isObject } from "@clankerlabs/common/core/values";
import type { z } from "zod";
import type { AccessSchema } from "../schema/access.ts";
import {
  HqCustomizationsSchema,
  CUSTOMIZATIONS_KEY,
  pickCustomizations,
  CUSTOMIZATIONS_SCHEMA_ID,
  devcontainerRefusals,
  type HqCustomizations,
} from "../schema/customizations.ts";
import {
  ContainerConfigSchema,
  RESERVED_ENV,
  S3_PORT,
  type ContainerConfigInput,
} from "../schema/container-config.ts";
import {
  hostRequirementsShapeErrors,
  type HostRequirements,
} from "../schema/host-requirements.ts";
import { SLUG_PATTERN } from "../schema/refs.ts";
import { DEFAULT_DEVCONTAINER_PATH, memberName } from "../schema/fleet.ts";
import {
  readCompose,
  type ComposeBuild,
  type ComposeRead,
  type RepoFiles,
} from "./compose.ts";
import { readContainer } from "./container.ts";
import { engineRangeProblem } from "../replica/engine-range.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { issuePath } from "../validate/issues.ts";
import { parseJsonc } from "./jsonc.ts";
import { BASE_IMAGE_REF } from "../replica/replica.ts";
import {
  featureFlags as engineFeatureFlags,
  parseFeatures,
  type FeatureName,
} from "../features/catalog.ts";
import {
  devImageRef,
  imageBuildReasons,
  readOrdinary,
  type ImageBuild,
  withService,
} from "./ordinary.ts";
import {
  applyBestEffort,
  LIFECYCLE_FIELDS,
  LIFECYCLE_TO_HOOKS,
  inBackground,
  lifecycleHooks,
  type HookInput,
  type LifecycleField,
  type LifecycleHooks,
} from "./lifecycle.ts";

/**
 * `devcontainer.json` → `ResolvedManifest`. The reader applies
 * the mapping in `docs/devcontainer.md` ("Standard fields") field by field
 * to build the engine's normalized input, then runs it through
 * `ContainerConfigSchema` for defaults and refinements (one default port,
 * template placeholders, and the disjoint env keyset).
 *
 * Three inputs the file itself cannot carry come from the CALLER:
 *
 *   - `hostRef`: the host is the fleet's or `--host`; a repo names
 *     no host. Without one the read fails by name.
 *   - `access`: who may hold a container is the fleet entry's `access`
 *     block (schema/access.ts) — refused inside `customizations.orchestrator`.
 *     Default: the standard access defaults (`github-keys`, no org, no tailscale block).
 *   - `repo`: url/name/defaultBranch from the fleet entry; the file's own
 *     `customizations.orchestrator.repo` is the fallback for a standalone
 *     `orchestrator validate`. The name defaults to the URL's last segment.
 *
 * A file written for an editor is read as it is: `ordinary.ts` fills in what
 * it leaves open and says whether its image is still to be built.
 *
 * Errors are collected in order — refusals, the customizations block, the
 * mapping, then the normalized config refinements — and issue paths are
 * translated back into devcontainer.json terms (`env.static.X` →
 * `containerEnv.X`), because the user never wrote an internal config path.
 */
const DEFAULT_BASE_IMAGE = BASE_IMAGE_REF;
const REPO_USER = "developer";
const DEFAULT_HOSTNAMES = {
  default: "{user}-{repo}.{zone}",
  port: "{port}-{user}-{repo}.{zone}",
} as const;

export interface RepoIdentity {
  name?: string | undefined;
  url?: string | undefined;
  defaultBranch?: string | undefined;
}

export interface ReadDevcontainerOptions {
  /** For messages: the file's path (or `owner/repo@sha:path` from the fleet). */
  label: string;
  /** The resolved manifest's `host.ref`. From the fleet file or `--host`; never the repo's. */
  hostRef?: string | undefined;
  /** The fleet entry's `access` block. Default: the v1 default. */
  access?: z.input<typeof AccessSchema> | undefined;
  /** The fleet entry's identity; wins over `customizations.orchestrator.repo`. */
  repo?: RepoIdentity | undefined;
  /** The host's `image.namespace`: where the image of a file that has to be built is found (`ordinary.ts`). */
  imageNamespace?: string | undefined;
  /** For a sandbox (runtime/in-place): it runs on the machine itself, so the file's image and its compose file are not used. */
  noImage?: boolean | undefined;
  /** Leave the declared engine range unchecked (`doctor` reports it as a finding of its own). */
  skipEngineRange?: boolean | undefined;
  /** Where the file is in its repository; its compose files are named from there. Default: the standard's place. */
  path?: string | undefined;
  /** The compose files it names, by their path in the repository (`compose.ts`); absent = they are not read here. */
  files?: RepoFiles | undefined;
  /** The environment the range check reads `ORCHESTRATOR_ENGINE_VERSION` from. Default: the process's. */
  env?: NodeJS.ProcessEnv | undefined;
}

interface DevcontainerRead {
  ok: true;
  manifest: ResolvedManifest;
  warnings: string[];
  /** The spec's `hostRequirements`, for `validate` to check against the host. */
  hostRequirements?: HostRequirements | undefined;
  builds?: ImageBuild | undefined;
  /** The images of its compose file's other services that are built here too. */
  beside: ComposeBuild[];
}

export type ReadDevcontainerResult =
  | DevcontainerRead
  | { ok: false; errors: string[]; warnings: string[] };

const runOf = (h: HookInput): string => (typeof h === "string" ? h : h.run);

/** Does this path name a dev-container config file? */
export function isDevcontainerPath(filePath: string): boolean {
  return /\.json$/i.test(filePath);
}

/**
 * `source` is the file TEXT (JSONC) or an already-parsed document — the
 * latter for a caller that detected a dev-container file by SHAPE inside a
 * YAML parse (`validate.ts`), since YAML text is not JSON.
 */
export function readDevcontainer(
  source: string | Record<string, unknown>,
  opts: ReadDevcontainerOptions,
): ReadDevcontainerResult {
  let raw: unknown = source;
  if (typeof source === "string") {
    try {
      raw = parseJsonc(source);
    } catch (e) {
      return {
        ok: false,
        errors: [
          `${opts.label} is not valid JSON (comments and trailing commas are allowed): ${(e as Error).message}`,
        ],
        warnings: [],
      };
    }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return {
      ok: false,
      errors: [`${opts.label} must be a JSON object`],
      warnings: [],
    };
  const translated = devcontainerToManifestInput(
    raw as Record<string, unknown>,
    opts,
  );
  if (!translated.input)
    return {
      ok: false,
      errors: translated.errors,
      warnings: translated.warnings,
    };

  const result = ContainerConfigSchema.safeParse(translated.input);
  if (!result.success)
    return {
      ok: false,
      errors: [
        `${opts.label} is invalid:\n${result.error.issues
          .map((i) => `${translateIssuePath(i.path)}: ${i.message}`)
          .sort()
          .map((l) => `  - ${l}`)
          .join("\n")}`,
      ],
      warnings: translated.warnings,
    };
  return {
    ok: true,
    manifest: result.data,
    warnings: translated.warnings,
    ...(translated.hostRequirements
      ? { hostRequirements: translated.hostRequirements }
      : {}),
    ...(translated.builds ? { builds: translated.builds } : {}),
    beside: translated.beside ?? [],
  };
}

/**
 * The ports with a compose file beside the dev container: those the compose file publishes for it when the file
 * itself forwards none, and `db:5432` is the service's own (`compose.ts` read it), not one of the container's.
 */
function withComposePorts(
  raw: Record<string, unknown>,
  compose: ComposeRead,
): Record<string, unknown> {
  const names = new Set(compose.services.map((s) => s.name));
  const forwarded = Array.isArray(raw.forwardPorts)
    ? raw.forwardPorts.filter(
        (p) => typeof p !== "string" || !names.has(p.split(":")[0]!),
      )
    : [];
  const ports = forwarded.length ? forwarded : compose.ports;
  const { forwardPorts: _, ...rest } = raw;
  return ports.length ? { ...rest, forwardPorts: ports } : rest;
}

// ── the mapping table ───────────────────────────────────────────────────────

interface TranslatedDevcontainer {
  input?: ContainerConfigInput;
  errors: string[];
  warnings: string[];
  hostRequirements?: HostRequirements | undefined;
  builds?: ImageBuild | undefined;
  beside?: ComposeBuild[] | undefined;
}

function devcontainerToManifestInput(
  written: Record<string, unknown>,
  opts: ReadDevcontainerOptions,
): TranslatedDevcontainer {
  const refusals = devcontainerRefusals(written);
  const errors = [...refusals.errors];
  const warnings = [...refusals.warnings];

  // ── customizations.orchestrator ──────────────────────────────────────────
  let cn: HqCustomizations = {};
  const customizations = written.customizations as
    | Record<string, unknown>
    | undefined;
  const picked = pickCustomizations(customizations);
  const ours = picked?.value;
  if (
    ours !== undefined &&
    typeof ours === "object" &&
    ours !== null &&
    !Array.isArray(ours) &&
    errors.length === 0
  ) {
    const parsed = HqCustomizationsSchema.safeParse(ours);
    if (parsed.success) {
      cn = parsed.data;
      if (!opts.skipEngineRange) {
        const outside = engineRangeProblem(
          cn.engine,
          `${opts.label}: customizations.${CUSTOMIZATIONS_KEY}.engine`,
          opts.env,
        );
        if (outside) errors.push(outside);
      }
      if (cn.$schema !== undefined && cn.$schema !== CUSTOMIZATIONS_SCHEMA_ID)
        warnings.push(
          `customizations.${CUSTOMIZATIONS_KEY}.$schema is \`${cn.$schema}\`; this engine's is \`${CUSTOMIZATIONS_SCHEMA_ID}\``,
        );
    } else {
      errors.push(
        ...parsed.error.issues.map(
          (i) =>
            `customizations.${CUSTOMIZATIONS_KEY}.${issuePath(i.path)}: ${i.message}`,
        ),
      );
    }
  }
  if (errors.length) return { errors, warnings };

  // ── repo ───────────────────────────────────────────────────────────────
  const url = opts.repo?.url ?? cn.repo?.url;
  const name =
    opts.repo?.name ?? cn.repo?.name ?? (url ? memberName(url) : undefined);
  if (!name)
    errors.push(
      `cannot name the repo: set \`customizations.${CUSTOMIZATIONS_KEY}.repo.name\` (or \`.url\`, whose last segment is the name) — the fleet file supplies it at sync time`,
    );
  else if (!SLUG_PATTERN.test(name))
    errors.push(
      `repo name \`${name}\` must be lower-case letters, digits and single hyphens (set \`customizations.${CUSTOMIZATIONS_KEY}.repo.name\`)`,
    );
  const defaultBranch = opts.repo?.defaultBranch ?? cn.repo?.defaultBranch;

  // ── the compose file's other services ──────────────────────────────────
  const devRef = (service?: string): string =>
    withService(
      cn.image?.publish ??
        devImageRef({
          name: name ?? "repo",
          url,
          namespace: opts.imageNamespace,
        }),
      service,
    );
  const compose =
    written.dockerComposeFile !== undefined && opts.files && !opts.noImage
      ? readCompose(written, {
          file: opts.path ?? DEFAULT_DEVCONTAINER_PATH,
          files: opts.files,
          project: name ?? "repo",
          imageFor: devRef,
        })
      : undefined;
  if (compose) {
    errors.push(...compose.errors);
    warnings.push(...compose.warnings);
  } else if (written.dockerComposeFile !== undefined && opts.noImage)
    warnings.push(
      "`dockerComposeFile`: the containers it describes run in a pod, not here",
    );

  const reasons = opts.noImage ? [] : imageBuildReasons(written);

  // ── what an ordinary file leaves open ──────────────────────────────────
  const ordinary = readOrdinary(
    compose ? withComposePorts(written, compose) : written,
    {
      name: name ?? "repo",
      home: `/home/${REPO_USER}`,
      built: reasons.length > 0,
    },
  );
  const { raw } = ordinary;
  warnings.push(...ordinary.warnings);

  // ── host ───────────────────────────────────────────────────────────────
  if (!opts.hostRef)
    errors.push(
      `a devcontainer.json names no host — pass \`--host <id|ref>\` (the fleet file names it; docs/fleet.md)`,
    );

  // ── image ──────────────────────────────────────────────────────────────
  const builds = reasons.length
    ? {
        reasons,
        ref: devRef(),
      }
    : undefined;
  const image = opts.noImage ? DEFAULT_BASE_IMAGE : (builds?.ref ?? raw.image);
  if (typeof image !== "string" || image.trim() === "")
    errors.push(
      "the file names no container: it needs an `image`, a `build` or a `dockerComposeFile`",
    );

  // ── features → the switches the engine reads ───────────────────────────
  const featureRequests = parseFeatures(raw.features).features;
  const featureFlags = engineFeatureFlags(featureRequests);

  // `features` installs nothing on its own: it turns the engine's switches on and names what an image
  // built by `hq features build` carries. A file whose `image.base` is the SLIM image (no tool a
  // developer chooses) is on the slim-plus-Features model, so what the file asks for must be among
  // the Features it names. (Any other base is the default image or one built on it: every Feature is there.)
  if (
    typeof image === "string" &&
    /(?:^|\/)factory-slim(?=[:@]|$)/.test(cn.image?.base ?? "")
  ) {
    const named = new Set(featureRequests.map((f) => f.name));
    const needs: [boolean, FeatureName, string][] = [
      [cn.services?.postgres !== undefined, "postgres", "`services.postgres`"],
      ...(
        [
          ["claude", "claude-code"],
          ["codex", "codex"],
          ["antigravity", "antigravity"],
        ] as const
      ).map(
        ([h, f]) =>
          [
            cn.coordination !== undefined &&
              cn.agents?.chat.enabled !== false &&
              (
                cn.agents?.chat.harnesses ??
                (cn.agents?.chat.harness
                  ? [cn.agents.chat.harness]
                  : (["claude", "codex", "antigravity"] as const).filter(
                      (x) => x === "claude" || cn.agents?.[x] !== false,
                    ))
              ).includes(h),
            f,
            `the \`${h}\` chat agent`,
          ] as [boolean, FeatureName, string],
      ),
    ];
    for (const [asked, feature, what] of needs)
      if (asked && !named.has(feature))
        warnings.push(
          `${what} needs the \`${feature}\` Feature in the image, and \`features\` does not list it: \`features\` installs nothing by itself (\`hq features build --devcontainer <file>\` builds the image of the ones it names), so the image \`${image}\` (built on the slim base) does not carry it`,
        );
  }

  // ── ports ──────────────────────────────────────────────────────────────
  const forwardPorts = (raw.forwardPorts as number[] | undefined) ?? [];
  const attrs =
    (raw.portsAttributes as Record<string, { label?: string }> | undefined) ??
    {};
  const labels = new Map<string, number>();
  for (const port of forwardPorts) {
    const label = attrs[String(port)]?.label;
    if (label !== undefined) labels.set(label, port);
  }
  for (const key of Object.keys(attrs))
    if (!forwardPorts.includes(Number(key)))
      warnings.push(
        `portsAttributes["${key}"] names a port that is not in \`forwardPorts\`; ignored`,
      );
  for (const label of Object.keys(cn.ports ?? {}))
    if (!labels.has(label))
      errors.push(
        `customizations.${CUSTOMIZATIONS_KEY}.ports.${label}: no forwarded port carries the label \`${label}\` (portsAttributes[<port>].label)`,
      );
  const anyDefault = Object.values(cn.ports ?? {}).some((p) => p.default);
  const ports: NonNullable<ContainerConfigInput["ports"]> = forwardPorts.map(
    (port, i) => {
      const label = attrs[String(port)]!.label!;
      const c = cn.ports?.[label] ?? {};
      const entry: (typeof ports)[number] = {
        port,
        name: label,
        ...(raw.assumed === true ? { assumed: true } : {}),
      };
      if (c.public !== undefined) entry.public = c.public;
      if (c.default !== undefined) entry.default = c.default;
      else if (!anyDefault && i === 0) entry.default = true;
      if (c.paths !== undefined) {
        entry.pathRouted = true;
        if (c.paths.prefixes !== undefined)
          entry.pathPrefixes = c.paths.prefixes;
        if (c.paths.regexps !== undefined) entry.pathRegexps = c.paths.regexps;
      }
      if (c.health !== undefined) entry.health = c.health;
      if (c.auth !== undefined) entry.auth = c.auth;
      if (c.watchdog !== undefined) entry.watchdog = c.watchdog;
      if (c.build !== undefined) entry.build = c.build;
      return entry;
    },
  );

  // ── the container's own volumes, limits and options ────────────────────
  const folder =
    typeof raw.workspaceFolder === "string"
      ? raw.workspaceFolder
      : `/home/${REPO_USER}/${name}`;
  const own = opts.noImage
    ? undefined
    : readContainer(raw, compose?.own, {
        folder,
        home: `/home/${REPO_USER}`,
      });
  warnings.push(...(own?.warnings ?? []));

  // ── env: containerEnv (`readOrdinary` joined `remoteEnv` to it) → env.static
  const stat = {
    ...compose?.env,
    ...own?.env,
    ...(raw.containerEnv as Record<string, string> | undefined),
  };

  // ── the secrets it recommends: each reaches the container when the host's store holds it ──
  const placed = new Set([
    ...Object.keys(stat),
    ...Object.keys(cn.env?.templated ?? {}),
    ...(cn.env?.secrets ?? []),
    ...(cn.env?.optionalSecrets ?? []),
    ...(cn.env?.minted ?? []),
    ...RESERVED_ENV,
  ]);
  const optionalSecrets = [
    ...(cn.env?.optionalSecrets ?? []),
    ...Object.keys(isObject(raw.secrets) ? raw.secrets : {}).filter(
      (n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !placed.has(n),
    ),
  ];

  // ── lifecycle commands → hooks ─────────────────────────────────────────
  const lists = {} as Record<LifecycleField, LifecycleHooks>;
  for (const field of LIFECYCLE_FIELDS) {
    lists[field] = lifecycleHooks(field, raw[field]);
    errors.push(...lists[field].errors);
  }
  errors.push(...applyBestEffort(cn.lifecycle?.bestEffort ?? [], lists));
  // With no Procfile it runs at every start, after the others. In the background: a dev server is
  // what it often is, and one that never returns must not hold the container's start.
  const starts: HookInput[] = [];
  for (const field of ["postStartCommand", "postAttachCommand"] as const) {
    if (raw[field] === undefined) continue;
    if (cn.procfile !== undefined) {
      warnings.push(
        `\`${field}\` is ignored: \`customizations.${CUSTOMIZATIONS_KEY}.procfile\` (${cn.procfile}) is what \`factory-start\` runs`,
      );
      continue;
    }
    const start = lifecycleHooks(field, raw[field]);
    errors.push(...start.errors);
    starts.push(...start.hooks.map((h) => inBackground(h, field)));
  }
  // It prepares the machine of whoever opens the file, often by writing a file the others read: here it does
  // that in the clone, first, and one that finds nothing of that machine's is said and passed over.
  const first = lifecycleHooks("initializeCommand", raw.initializeCommand);
  errors.push(...first.errors);
  const initialize = first.hooks.map((h): HookInput => {
    const { run, name } =
      typeof h === "string" ? { run: h, name: undefined } : h;
    return {
      name: name ? `initializeCommand: ${name}` : "initializeCommand",
      run,
      fatal: false,
    };
  });

  // ── hostRequirements (checked against the host by validate) ────────────
  let hostRequirements: HostRequirements | undefined;
  if (raw.hostRequirements !== undefined) {
    const shape = hostRequirementsShapeErrors(raw.hostRequirements);
    if (shape.length) errors.push(...shape);
    else hostRequirements = raw.hostRequirements as HostRequirements;
  }

  // One network: a service of the compose file and a built-in one cannot both have a port.
  const builtIn: [number, string][] = [
    ...(cn.services?.postgres
      ? [[cn.services.postgres.port ?? 5432, "postgres"] as [number, string]]
      : []),
    ...(cn.services?.redis
      ? [6379, 8079].map((p): [number, string] => [p, "redis"])
      : []),
    ...(cn.services?.s3 ? [[S3_PORT, "s3"] as [number, string]] : []),
  ];
  for (const s of compose?.services ?? [])
    for (const [port, service] of builtIn)
      if (s.ports.includes(port))
        errors.push(
          `the compose file's service \`${s.name}\` and \`customizations.${CUSTOMIZATIONS_KEY}.services.${service}\` both listen on ${port}: leave one of them out`,
        );

  if (errors.length) return { errors, warnings };

  // ── assemble the normalized engine input ───────────────────────────────
  const hooks = (field: LifecycleField): HookInput[] => lists[field].hooks;
  const input: ContainerConfigInput = {
    version: 1,
    repo: {
      name: name!,
      ...(url !== undefined ? { url } : {}),
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
      path: folder,
      user: REPO_USER,
    },
    host: { ref: opts.hostRef! },
    image: {
      base: cn.image?.base ?? DEFAULT_BASE_IMAGE,
      // `image` equal to the base means "run the base image directly", so
      // `ref` stays unset.
      ...(image !== (cn.image?.base ?? DEFAULT_BASE_IMAGE)
        ? { ref: image as string }
        : {}),
      ...(cn.image?.pull ? { pull: cn.image.pull } : {}),
    },
    ...(opts.access !== undefined ? { access: opts.access } : {}),
    hostnames: {
      ...(cn.hostnames?.zone !== undefined ? { zone: cn.hostnames.zone } : {}),
      default: cn.hostnames?.default ?? DEFAULT_HOSTNAMES.default,
      port: cn.hostnames?.port ?? DEFAULT_HOSTNAMES.port,
      ...(cn.hostnames?.advancedCertificate !== undefined
        ? { advancedCertificate: cn.hostnames.advancedCertificate }
        : {}),
    },
    ports,
    services: {
      ...(compose?.services.length ? { compose: compose.services } : {}),
      ...(cn.services?.postgres ? { postgres: cn.services.postgres } : {}),
      ...(cn.services?.redis ? { redis: cn.services.redis } : {}),
      ...(cn.services?.s3 ? { s3: cn.services.s3 } : {}),
      ...(cn.procfile !== undefined ? { procfile: cn.procfile } : {}),
      ...(cn.services?.primary !== undefined
        ? { primary: cn.services.primary }
        : {}),
      ...(cn.services?.tmuxSession !== undefined
        ? { tmuxSession: cn.services.tmuxSession }
        : {}),
    },
    ...(cn.resources ? { resources: cn.resources } : {}),
    env: {
      ...(cn.env?.file !== undefined ? { file: cn.env.file } : {}),
      static: stat,
      ...(cn.env?.templated ? { templated: cn.env.templated } : {}),
      ...(cn.env?.secrets ? { secrets: cn.env.secrets } : {}),
      ...(optionalSecrets.length ? { optionalSecrets } : {}),
      ...(cn.env?.minted ? { minted: cn.env.minted } : {}),
      ...(cn.env?.computed ? { computed: cn.env.computed } : {}),
      ...(cn.env?.git ? { git: cn.env.git } : {}),
    },
    hooks: {
      [LIFECYCLE_TO_HOOKS.onCreateCommand]: [
        ...initialize,
        ...hooks("onCreateCommand"),
      ],
      // The standard's order: the content first, once at a creation as at every sync.
      [LIFECYCLE_TO_HOOKS.postCreateCommand]: [
        ...hooks("updateContentCommand").filter(
          (h) => !hooks("postCreateCommand").some((p) => runOf(p) === runOf(h)),
        ),
        ...hooks("postCreateCommand"),
        ...starts,
      ],
      [LIFECYCLE_TO_HOOKS.updateContentCommand]: hooks("updateContentCommand"),
      ...(cn.hooks?.env ? { env: cn.hooks.env } : {}),
    },
    ...(cn.agents ? { agents: cn.agents } : {}),
    features: featureFlags,
    ...(cn.coordination ? { coordination: cn.coordination } : {}),
    ...(cn.sync ? { sync: cn.sync } : {}),
    ...(cn.teardown ? { teardown: cn.teardown } : {}),
    ...(cn.egress ? { egress: cn.egress } : {}),
    ...(own && Object.keys(own.extras).length ? { container: own.extras } : {}),
    ...(cn.cache ? { cache: cn.cache } : {}),
  };
  return {
    input,
    errors,
    warnings,
    hostRequirements,
    builds,
    beside: compose?.builds,
  };
}

/**
 * A normalized config issue path translated to the field the author wrote
 * in devcontainer.json. Everything under `customizations.orchestrator` keeps
 * its config spelling because that is the declared customization contract.
 */
export function translateIssuePath(path: readonly PropertyKey[]): string {
  const p = issuePath(path);
  const rules: [RegExp, string][] = [
    [/^env\.static\./, "containerEnv."],
    [/^hooks\.postClone/, "onCreateCommand"],
    [/^hooks\.provision/, "postCreateCommand"],
    [/^hooks\.sync/, "updateContentCommand"],
    [/^ports(\[\d+\])?/, "forwardPorts$1"],
    [/^image\.ref/, "image"],
    [/^repo\.path/, "workspaceFolder"],
    [/^repo\.user/, "remoteUser"],
    [/^features\.innerDocker/, "features (docker-in-docker)"],
    [/^features\.mosh/, "features (mosh)"],
    [/^access/, "access (fleet entry)"],
    [/^host\.ref/, "host (--host / fleet)"],
    [/^services\.procfile/, `customizations.${CUSTOMIZATIONS_KEY}.procfile`],
    [/^repo\./, `customizations.${CUSTOMIZATIONS_KEY}.repo.`],
  ];
  for (const [re, to] of rules) if (re.test(p)) return p.replace(re, to);
  if (
    /^(hostnames|services|resources|env|hooks\.env|agents|features|coordination|sync|teardown|egress|cache)/.test(
      p,
    )
  )
    return `customizations.${CUSTOMIZATIONS_KEY}.${p}`;
  return p;
}
