/**
 * The Dev Container Features the engine ships (`images/features/src/<name>/`), as the engine reads them
 * out of a `devcontainer.json`'s `features` key. Pure: the table is the one place a Feature's name, the
 * standard id it answers to and the engine switch it turns on are written; `tests/features-default-image.test.ts`
 * holds it to the folder (a Feature with no row here, or a row with no folder, fails), and
 * `packages/orchestrator/test/features.test.ts` holds how a file's `features` are read.
 *
 * A Feature is addressed the way the specification addresses one, by an OCI reference
 * (`ghcr.io/<owner>/features/<name>[:tag]`: the owner is the HQ that published it), or, where an
 * open standard names the same thing, by the standard's id (`docker-in-docker`, which the engine's
 * `inner-docker` is). `sshd` is a standard Feature the base image has no need of (it carries sshd): it is
 * accepted and installs nothing. Any other Feature is refused: the engine does not install what it
 * does not ship.
 */

/** The engine switches a Feature turns on (the resolved manifest's `features`): what the entrypoint and the host read. */
export type FeatureFlag = "innerDocker" | "mosh";

export interface EngineFeature {
  /** The switch it turns on, for what the container does and the host opens beside it. */
  readonly flag?: FeatureFlag;
  /** The standard Features (without a tag) this one answers to. */
  readonly standardIds?: readonly string[];
}

const FEATURE_DOCKER_IN_DOCKER =
  "ghcr.io/devcontainers/features/docker-in-docker";
const FEATURE_SSHD = "ghcr.io/devcontainers/features/sshd";

export const ENGINE_FEATURES = {
  antigravity: {},
  "board-cli": {},
  "claude-code": {},
  codex: {},
  "inner-docker": {
    flag: "innerDocker",
    standardIds: [FEATURE_DOCKER_IN_DOCKER],
  },
  "local-ci": {},
  mosh: { flag: "mosh" },
  overmind: {},
  postgres: {},
  "preview-browser": {},
  python: {},
  tailscale: {},
  tsx: {},
} as const satisfies Record<string, EngineFeature>;

export type FeatureName = keyof typeof ENGINE_FEATURES;

export const FEATURE_NAMES = Object.keys(ENGINE_FEATURES) as FeatureName[];

function isFeatureName(name: string): name is FeatureName {
  return Object.prototype.hasOwnProperty.call(ENGINE_FEATURES, name);
}

/** One Feature a file asks for, with the options it gives. */
export interface FeatureRequest {
  name: FeatureName;
  /** The id as the file writes it. */
  id: string;
  options: Readonly<Record<string, string | boolean>>;
}

/** An id without its tag or digest (`ghcr.io/acme/features/codex:1` → `ghcr.io/acme/features/codex`). */
function bareId(id: string): string {
  return id.replace(/@sha256:[0-9a-f]+$/, "").replace(/:[^/]*$/, "");
}

/** The engine Feature an id names, `"sshd"` for the one the base image already is, or undefined. */
export function resolveFeatureId(id: string): FeatureName | "sshd" | undefined {
  const bare = bareId(id);
  if (bare === FEATURE_SSHD) return "sshd";
  for (const name of FEATURE_NAMES) {
    const ids: readonly string[] =
      (ENGINE_FEATURES[name] as EngineFeature).standardIds ?? [];
    if (ids.includes(bare)) return name;
  }
  const m = /(?:^|\/)features\/([a-z0-9][a-z0-9-]*)$/.exec(bare);
  return m && isFeatureName(m[1]!) ? m[1] : undefined;
}

function featureRefusal(id: string): string {
  return `\`features\`: \`${id}\` is refused: it is not a Feature the engine ships (the engine installs its own scripts, so a Feature is one of \`<registry>/<owner>/features/<name>\` with <name> one of ${FEATURE_NAMES.join(", ")}; the standard \`docker-in-docker\` is \`inner-docker\`, and \`sshd\` is the base image's own)`;
}

/**
 * The Features of a `devcontainer.json`'s `features` value, resolved: the ones the engine ships, each
 * once, with their options; and every reason the value is refused.
 */
export function parseFeatures(raw: unknown): {
  features: FeatureRequest[];
  errors: string[];
} {
  const errors: string[] = [];
  const features: FeatureRequest[] = [];
  if (raw === undefined) return { features, errors };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return {
      features,
      errors: ["`features` must be an object keyed by feature id"],
    };
  const seen = new Map<string, string>();
  for (const [id, value] of Object.entries(raw)) {
    const name = resolveFeatureId(id);
    if (name === undefined) {
      errors.push(featureRefusal(id));
      continue;
    }
    if (name === "sshd") continue;
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.values(value).some(
        (v) => typeof v !== "string" && typeof v !== "boolean",
      )
    ) {
      errors.push(
        `\`features\`: \`${id}\` takes an object of options (each a string or a boolean), got ${JSON.stringify(value)}`,
      );
      continue;
    }
    const earlier = seen.get(name);
    if (earlier !== undefined) {
      errors.push(
        `\`features\`: \`${id}\` and \`${earlier}\` are the same Feature (${name}): name it once`,
      );
      continue;
    }
    seen.set(name, id);
    features.push({
      name,
      id,
      options: value as Record<string, string | boolean>,
    });
  }
  return { features, errors };
}

/** The engine switches a set of Features turns on. */
export function featureFlags(
  features: readonly FeatureRequest[],
): Record<FeatureFlag, boolean> {
  const on = new Set(features.map((f) => f.name));
  return {
    innerDocker: on.has("inner-docker"),
    mosh: on.has("mosh"),
  };
}
