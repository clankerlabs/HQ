import type { z } from "zod";
import type { AccessSchema } from "../schema/access.js";
import {
  HqCustomizationsSchema,
  CUSTOMIZATIONS_KEY,
  pickCustomizations,
  CUSTOMIZATIONS_SCHEMA_ID,
  devcontainerRefusals,
  type HqCustomizations,
} from "../schema/customizations.js";
import {
  ContainerConfigSchema,
  type ContainerConfigInput,
} from "../schema/container-config.js";
import {
  hostRequirementsShapeErrors,
  type HostRequirements,
} from "../schema/host-requirements.js";
import { SLUG_PATTERN } from "../schema/refs.js";
import { memberName } from "../schema/fleet.js";
import { engineRangeProblem } from "../engine-range.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import { issuePath } from "../issues.js";
import { parseJsonc } from "./jsonc.js";
import { BASE_IMAGE_REF } from "../replica.js";
import {
  featureFlags as engineFeatureFlags,
  parseFeatures,
  type FeatureName,
} from "../features/catalog.js";
import {
  applyBestEffort,
  LIFECYCLE_FIELDS,
  LIFECYCLE_TO_HOOKS,
  lifecycleHooks,
  type HookInput,
  type LifecycleField,
  type LifecycleHooks,
} from "./lifecycle.js";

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

interface RepoIdentity {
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
  /** Leave the declared engine range unchecked (`doctor` reports it as a finding of its own). */
  skipEngineRange?: boolean | undefined;
  /** The environment the range check reads `ORCHESTRATOR_ENGINE_VERSION` from. Default: the process's. */
  env?: NodeJS.ProcessEnv | undefined;
}

interface DevcontainerRead {
  ok: true;
  manifest: ResolvedManifest;
  warnings: string[];
  /** The spec's `hostRequirements`, for `validate` to check against the host. */
  hostRequirements?: HostRequirements | undefined;
}

export type ReadDevcontainerResult =
  | DevcontainerRead
  | { ok: false; errors: string[]; warnings: string[] };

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
  };
}

// ── the mapping table ───────────────────────────────────────────────────────

interface TranslatedDevcontainer {
  input?: ContainerConfigInput;
  errors: string[];
  warnings: string[];
  hostRequirements?: HostRequirements | undefined;
}

function devcontainerToManifestInput(
  raw: Record<string, unknown>,
  opts: ReadDevcontainerOptions,
): TranslatedDevcontainer {
  const refusals = devcontainerRefusals(raw);
  const errors = [...refusals.errors];
  const warnings = [...refusals.warnings];

  // ── customizations.orchestrator ──────────────────────────────────────────
  let cn: HqCustomizations = {};
  const customizations = raw.customizations as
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

  // ── host ───────────────────────────────────────────────────────────────
  if (!opts.hostRef)
    errors.push(
      `a devcontainer.json names no host — pass \`--host <id|ref>\` (the fleet file names it; docs/fleet.md)`,
    );

  // ── image ──────────────────────────────────────────────────────────────
  const image = raw.image;
  if (typeof image !== "string" || image.trim() === "")
    errors.push(
      "`image` is required: a prebuilt image the repo's own CI publishes (`build` is refused — images are prebuilt)",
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
  if (forwardPorts.length === 0)
    errors.push(
      "`forwardPorts` must list at least one port (with its `portsAttributes[<port>].label`): the default port is what `hostnames.default` serves",
    );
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
      const label = attrs[String(port)]?.label ?? `port-${port}`;
      const c = cn.ports?.[label] ?? {};
      const entry: (typeof ports)[number] = { port, name: label };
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

  // ── env: containerEnv ∪ remoteEnv → env.static ─────────────────────────
  const stat: Record<string, string> = {};
  for (const block of ["containerEnv", "remoteEnv"] as const) {
    const env = (raw[block] as Record<string, string> | undefined) ?? {};
    for (const [k, v] of Object.entries(env)) {
      if (k in stat) {
        errors.push(
          `\`${k}\` is in both \`containerEnv\` and \`remoteEnv\` — one value per name (the env file is sourced by every shell, so the two blocks are one set here)`,
        );
        continue;
      }
      stat[k] = v;
    }
  }

  // ── lifecycle commands → hooks ─────────────────────────────────────────
  const lists = {} as Record<LifecycleField, LifecycleHooks>;
  for (const field of LIFECYCLE_FIELDS) {
    lists[field] = lifecycleHooks(field, raw[field]);
    errors.push(...lists[field].errors);
  }
  errors.push(...applyBestEffort(cn.lifecycle?.bestEffort ?? [], lists));
  if (raw.postStartCommand !== undefined) {
    if (cn.procfile !== undefined)
      warnings.push(
        `\`postStartCommand\` is ignored: \`customizations.${CUSTOMIZATIONS_KEY}.procfile\` (${cn.procfile}) is what \`factory-start\` runs`,
      );
    else
      errors.push(
        `\`postStartCommand\` has no place in the resolved contract: what starts at boot is the Procfile \`factory-start\` runs — put the command in a Procfile and name it under \`customizations.${CUSTOMIZATIONS_KEY}.procfile\``,
      );
  }

  // ── hostRequirements (checked against the host by validate) ────────────
  let hostRequirements: HostRequirements | undefined;
  if (raw.hostRequirements !== undefined) {
    const shape = hostRequirementsShapeErrors(raw.hostRequirements);
    if (shape.length) errors.push(...shape);
    else hostRequirements = raw.hostRequirements as HostRequirements;
  }

  if (errors.length) return { errors, warnings };

  // ── assemble the normalized engine input ───────────────────────────────
  const hooks = (field: LifecycleField): HookInput[] => lists[field].hooks;
  const input: ContainerConfigInput = {
    version: 1,
    repo: {
      name: name!,
      ...(url !== undefined ? { url } : {}),
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
      path:
        typeof raw.workspaceFolder === "string"
          ? raw.workspaceFolder
          : `/home/${REPO_USER}/${name}`,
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
      ...(cn.env?.optionalSecrets
        ? { optionalSecrets: cn.env.optionalSecrets }
        : {}),
      ...(cn.env?.minted ? { minted: cn.env.minted } : {}),
      ...(cn.env?.computed ? { computed: cn.env.computed } : {}),
      ...(cn.env?.git ? { git: cn.env.git } : {}),
    },
    hooks: {
      [LIFECYCLE_TO_HOOKS.onCreateCommand]: hooks("onCreateCommand"),
      [LIFECYCLE_TO_HOOKS.postCreateCommand]: hooks("postCreateCommand"),
      [LIFECYCLE_TO_HOOKS.updateContentCommand]: hooks("updateContentCommand"),
      ...(cn.hooks?.env ? { env: cn.hooks.env } : {}),
    },
    ...(cn.agents ? { agents: cn.agents } : {}),
    features: featureFlags,
    ...(cn.coordination ? { coordination: cn.coordination } : {}),
    ...(cn.sync ? { sync: cn.sync } : {}),
    ...(cn.teardown ? { teardown: cn.teardown } : {}),
    ...(cn.egress ? { egress: cn.egress } : {}),
    ...(cn.cache ? { cache: cn.cache } : {}),
  };
  return { input, errors, warnings, hostRequirements };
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
