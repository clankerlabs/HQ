import { z } from "zod";
import {
  Agents,
  Coordination,
  COORDINATION_DESCRIPTION,
  Egress,
  EGRESS_DESCRIPTION,
  EnvComputedEntry,
  EnvGit,
  HooksEnv,
  HOOKS_ENV_DESCRIPTION,
  Hostnames,
  ImagePull,
  IMAGE_PULL_DESCRIPTION,
  PortAuth,
  PORT_AUTH_DESCRIPTION,
  PortBuild,
  Postgres,
  Redis,
  REDIS_DESCRIPTION,
  S3,
  S3_DESCRIPTION,
  POSTGRES_DESCRIPTION,
  Resources,
  SERVICE_PRIMARY_DESCRIPTION,
  Sync,
  Teardown,
} from "./container-config.js";
import { EnvName, Slug, UrlPath } from "./refs.js";
import {
  EnvValue,
  GitRef,
  GitRemoteUrl,
  ImageRef,
  PathRegexp,
  RelativePath,
} from "./safe.js";
import { BASE_IMAGE_REF, schemaId } from "../replica.js";
import { isEngineRange } from "../engine-range.js";
import { FLEET_FILE } from "../fleet/fleet-file.js";

/**
 * `customizations.orchestrator` — the factory's block inside a repo's
 * `.devcontainer/devcontainer.json`. The Dev Containers spec
 * reserves `customizations.<tool>` for exactly this (VS Code uses
 * `customizations.vscode` the same way), so the file stays openable in any
 * editor and the block carries ONLY what the spec cannot express: public
 * hostnames and per-port routing, secret NAMES, `{placeholder}` templates,
 * per-command fatality, the Procfile, image-provided Postgres, sync and
 * teardown policy, coordination. Everything the spec CAN express — image,
 * ports, lifecycle commands, env, the user, the workspace folder — is read
 * from the standard fields by `devcontainer/read.ts` and REFUSED
 * here, so there is one place to write each thing.
 *
 * Shared sub-schemas validate the normalized container configuration built
 * from the standard fields and this block. Refinements such as one default
 * port, template placeholders, and the disjoint env keyset apply in one place.
 *
 * `$schema` inside the block is what gives editors validation: the
 * upstream devcontainer schema leaves `customizations.*` free-form, so a
 * file that wants ours must say so. The published copy is
 * this replica's `devcontainer-customizations.v1.json` (`CUSTOMIZATIONS_SCHEMA_ID`).
 */
export const CUSTOMIZATIONS_SCHEMA_ID = schemaId(
  "devcontainer-customizations.v1.json",
);
export const CUSTOMIZATIONS_KEY = "orchestrator";

/** Our block inside a file's `customizations`. */
export function pickCustomizations(
  customizations: Record<string, unknown> | undefined,
): { key: string; value: unknown } | undefined {
  const value = customizations?.[CUSTOMIZATIONS_KEY];
  return value === undefined ? undefined : { key: CUSTOMIZATIONS_KEY, value };
}

/** What one forwarded port gets beyond its label — routing, the probe, the default flag. */
const PortCustomization = z
  .object({
    public: z
      .boolean()
      .optional()
      .describe(
        "Reachable through ingress at its rendered hostname (default false: a forwarded port is private until it is asked for).",
      ),
    default: z
      .boolean()
      .optional()
      .describe(
        "The one port served at `hostnames.default`. When no port says so, the FIRST `forwardPorts` entry is the default.",
      ),
    health: UrlPath.optional().describe(
      "Path probed after provision through the public hostname (default port only); `/` when omitted. It must answer HTTP 200 (or, on a gated port, the gate's own redirect to the app's sign-in) or the provision FAILS.",
    ),
    auth: PortAuth.optional().describe(PORT_AUTH_DESCRIPTION),
    paths: z
      .object({
        prefixes: z.array(UrlPath).optional().describe("`PathPrefix` rules."),
        regexps: z
          .array(PathRegexp)
          .optional()
          .describe("`PathRegexp` rules (Go regexp syntax)."),
      })
      .strict()
      .optional()
      .describe(
        "Serve this port on `hostnames.default` by path instead of on its own hostname (Metro's `/_expo`, `/assets`, `*.bundle`). At least one rule.",
      ),
    watchdog: z
      .boolean()
      .optional()
      .describe(
        "`factory-watchdog` watches the Procfile window whose name equals this LABEL: two consecutive failed connects to the port restart it (default true). Set false to opt the window out of the watchdog entirely (both predicates).",
      ),
    build: PortBuild.optional().describe(
      "Declares this window as a BUILDING one, so `factory-watchdog` also catches a live port serving stale output.",
    ),
  })
  .strict();

export const HqCustomizationsSchema = z
  .object({
    $schema: z
      .string()
      .optional()
      .describe(
        `Set to \`${CUSTOMIZATIONS_SCHEMA_ID}\` so editors validate this block.`,
      ),
    engine: z
      .string()
      .refine(isEngineRange, {
        message:
          "must be comparators joined by spaces, such as `>=1.25.0 <2.0.0`",
      })
      .optional()
      .describe(
        "The engine versions this file was written for, such as `>=1.25.0 <2.0.0`. An engine outside the range refuses to read the file, with the range named; `orchestrator doctor` checks it.",
      ),
    repo: z
      .object({
        name: Slug.optional().describe(
          "Short repo name; `{repo}` in templates and half of the compose project name. Defaults to the last segment of the clone URL.",
        ),
        url: GitRemoteUrl.optional().describe(
          "Clone URL. The fleet entry's `url` wins when both are set; absent both, the calling repository.",
        ),
        defaultBranch: GitRef.optional().describe(
          "The trunk `factory-sync` fast-forwards by default.",
        ),
      })
      .strict()
      .optional()
      .describe(
        "The repo's own identity. The fleet file supplies `url`/`ref` at sync time; set this for a standalone `orchestrator validate` or when the URL's last segment is not the slug you want.",
      ),
    image: z
      .object({
        base: ImageRef.optional().describe(
          `The factory base image \`image\` was built FROM (default \`${BASE_IMAGE_REF}\`). Informational: \`image\` is what runs.`,
        ),
        pull: ImagePull.optional().describe(IMAGE_PULL_DESCRIPTION),
      })
      .strict()
      .optional(),
    hostnames: Hostnames.partial({ default: true, port: true })
      .optional()
      .describe(
        "Hostname templates. Defaults: `{user}-{repo}.{zone}` for the default port, `{port}-{user}-{repo}.{zone}` for every other public port.",
      ),
    ports: z
      .record(Slug, PortCustomization)
      .optional()
      .describe(
        "Per-port routing, keyed by the port's LABEL (`portsAttributes[<port>].label`).",
      ),
    services: z
      .object({
        postgres: Postgres.optional().describe(POSTGRES_DESCRIPTION),
        redis: Redis.optional().describe(REDIS_DESCRIPTION),
        s3: S3.optional().describe(S3_DESCRIPTION),
        primary: Slug.optional().describe(SERVICE_PRIMARY_DESCRIPTION),
        tmuxSession: Slug.optional().describe("Default `dev`."),
      })
      .strict()
      .optional(),
    resources: Resources.optional(),
    env: z
      .object({
        file: RelativePath.optional().describe(
          "Path, relative to the workspace folder, of the env file every process sources (default `.env.local`).",
        ),
        templated: z
          .record(EnvName, EnvValue)
          .optional()
          .describe(
            "Values with `{placeholder}`s (`{hostname}`, `{port:name}`, `{host:accountId}`, …), rendered per container. Not the spec's `${localEnv:}`.",
          ),
        secrets: z
          .array(EnvName)
          .optional()
          .describe(
            "Names fetched from the host's secrets provider. EXACTLY these reach the container.",
          ),
        optionalSecrets: z
          .array(EnvName)
          .optional()
          .describe(
            "Like `secrets`, but a name the provider does not hold is skipped instead of refusing the provision — for an integration wired up later (a key for a service added later).",
          ),
        computed: z.array(EnvComputedEntry).optional(),
        git: EnvGit.optional(),
      })
      .strict()
      .optional()
      .describe(
        "The env sets the spec cannot express. Literal values go in `containerEnv`.",
      ),
    hooks: z
      .object({ env: HooksEnv.optional().describe(HOOKS_ENV_DESCRIPTION) })
      .strict()
      .optional(),
    lifecycle: z
      .object({
        bestEffort: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "Names of lifecycle commands (the `{name: cmd}` object form) whose failure WARNS instead of failing the provision.",
          ),
      })
      .strict()
      .optional(),
    procfile: RelativePath.optional().describe(
      "Procfile whose entries become tmux windows (`factory-start`). Default `Procfile.dev`.",
    ),
    agents: Agents.optional(),
    coordination: Coordination.optional().describe(COORDINATION_DESCRIPTION),
    sync: Sync.optional(),
    teardown: Teardown.optional(),
    egress: Egress.optional().describe(EGRESS_DESCRIPTION),
    features: z
      .object({
        mosh: z
          .boolean()
          .optional()
          .describe("Open mosh (the image ships it)."),
      })
      .strict()
      .optional()
      .describe(
        "Image-provided features the spec's `features` cannot switch on (those install at build time). Inner Docker is the spec's `ghcr.io/devcontainers/features/docker-in-docker`.",
      ),
  })
  .strict();

export type HqCustomizations = z.output<typeof HqCustomizationsSchema>;

// ── Refusals ────────────────────────────────────────────────────────────────
//
// Every message below is what the USER reads. A refusal names the field, says
// why the factory cannot honour it, and says where the thing goes instead.
// The set is the "Refused" table in docs/devcontainer.md; `test/customizations.test.ts`
// keeps one fixture per row, so deleting a row here fails a test rather
// than silently accepting a field.

/** Keys INSIDE `customizations.orchestrator` that belong somewhere else. Dotted paths. */
export const CUSTOMIZATIONS_REFUSED: Readonly<Record<string, string>> = {
  access: `\`customizations.orchestrator.access\` is refused: \`access\` lives in the fleet \`${FLEET_FILE}\` — who may hold a container on a host is the host owner's decision, and a repo cannot grant itself a host`,
  version:
    "`customizations.orchestrator.version` is refused: the file's shape is the Dev Containers spec's, and this block's version is its `$schema`",
  host: `\`customizations.orchestrator.host\` is refused: the host is named by the fleet \`${FLEET_FILE}\` (or \`orchestrator validate --host <id>\`), never by the repo`,
  "env.static":
    "`customizations.orchestrator.env.static` is refused: literal values are the spec's `containerEnv`",
  "hooks.postClone":
    "`customizations.orchestrator.hooks.postClone` is refused: it is the spec's `onCreateCommand`",
  "hooks.provision":
    "`customizations.orchestrator.hooks.provision` is refused: it is the spec's `postCreateCommand` (per-command `fatal: false` is `lifecycle.bestEffort`)",
  "hooks.sync":
    "`customizations.orchestrator.hooks.sync` is refused: it is the spec's `updateContentCommand`",
  "features.innerDocker":
    "`customizations.orchestrator.features.innerDocker` is refused: declare `ghcr.io/devcontainers/features/docker-in-docker` under the spec's `features` instead",
  "image.ref":
    "`customizations.orchestrator.image.ref` is refused: the image that runs is the spec's `image`",
  "services.procfile":
    "`customizations.orchestrator.services.procfile` is refused: it is `customizations.orchestrator.procfile`",
  "repo.path":
    "`customizations.orchestrator.repo.path` is refused: it is the spec's `workspaceFolder`",
  "repo.user":
    "`customizations.orchestrator.repo.user` is refused: it is the spec's `remoteUser` (which must be `developer`)",
};

/** A top-level devcontainer.json field the factory cannot honour, and why. */
/**
 * Every top-level field of the Dev Containers spec, with what the reader
 * does with it. `accept` fields are mapped (`devcontainer/read.ts`);
 * `ignore` fields are editor concerns and are dropped silently; `warn`
 * fields are dropped with a warning (a command nobody will run should not
 * vanish quietly); `refuse` fields fail validation with the reason.
 * Anything NOT in this table is unknown — the spec evolves — and warns.
 */
export type SpecFieldDisposition =
  | { kind: "accept" }
  | { kind: "ignore" }
  | { kind: "warn"; reason: string }
  | { kind: "refuse"; reason: string };

const accept: SpecFieldDisposition = { kind: "accept" };
const ignore: SpecFieldDisposition = { kind: "ignore" };
const refuse = (reason: string): SpecFieldDisposition => ({
  kind: "refuse",
  reason,
});

export const SPEC_FIELDS: Readonly<Record<string, SpecFieldDisposition>> = {
  // ── accepted (mapped by the reader) ─────────────────────────────────────
  $schema: ignore,
  name: ignore,
  image: accept,
  features: accept,
  forwardPorts: accept,
  portsAttributes: accept,
  onCreateCommand: accept,
  postCreateCommand: accept,
  updateContentCommand: accept,
  postStartCommand: accept,
  containerEnv: accept,
  remoteEnv: accept,
  remoteUser: accept,
  containerUser: accept,
  workspaceFolder: accept,
  hostRequirements: accept,
  customizations: accept,
  // ── ignored (editor concerns) ───────────────────────────────────────────
  otherPortsAttributes: ignore,
  updateRemoteUserUID: ignore,
  overrideFeatureInstallOrder: ignore,
  postAttachCommand: {
    kind: "warn",
    reason:
      "`postAttachCommand` is ignored: nothing attaches to an orchestrator-managed container (ssh in and run it, or move it to `postStartCommand`)",
  },
  // ── refused (the factory owns the runtime) ──────────────────────────────
  build: refuse(
    "`build` is refused: images are prebuilt by the repo's own CI — point `image` at your registry (building on the orchestrator host is a future feature with its own security review)",
  ),
  mounts: refuse(
    "`mounts` is refused: the factory owns the volume layout (the five named volumes are the compose contract), and a bind mount would bypass it",
  ),
  workspaceMount: refuse(
    "`workspaceMount` is refused: the clone lives on the `repo-data` volume at `workspaceFolder`; there is no other mount",
  ),
  runArgs: refuse(
    "`runArgs` is refused: the container is started from the generated compose file, not `docker run`, so there is nowhere raw arguments could go",
  ),
  privileged: refuse(
    "`privileged` is refused: containers run under runc (or sysbox for inner Docker) with `NET_ADMIN` only; inner Docker is the `docker-in-docker` feature, not privilege",
  ),
  capAdd: refuse(
    "`capAdd` is refused: the generated compose adds exactly `NET_ADMIN` (tailscaled); any other capability is a host-security decision the host owner makes",
  ),
  securityOpt: refuse(
    "`securityOpt` is refused: security options are the host owner's; the compose contract sets none",
  ),
  init: refuse(
    "`init` is refused: the image's entrypoint is PID 1 by design — it supervises sshd, tailscaled, Postgres and tmux",
  ),
  overrideCommand: refuse(
    "`overrideCommand` is refused: the entrypoint must run — it is what clones, provisions and starts the Procfile",
  ),
  dockerComposeFile: refuse(
    "`dockerComposeFile` is refused: the factory GENERATES the compose file; a repo-supplied one would bypass the volume, network and route contract",
  ),
  service: refuse(
    "`service` is refused: it names a service in a repo-supplied compose file, and the factory generates its own (`app`)",
  ),
  runServices: refuse(
    "`runServices` is refused: it names services in a repo-supplied compose file, and the factory generates its own",
  ),
  appPort: refuse(
    "`appPort` is refused: ports are published through Traefik routes, never host-mapped — use `forwardPorts` + `portsAttributes[<port>].label`",
  ),
  shutdownAction: refuse(
    "`shutdownAction` is refused: a container's lifetime is the factory's (`teardown` / `purge`), not the editor session's",
  ),
  userEnvProbe: refuse(
    "`userEnvProbe` is refused: every process sources the env file (`env.file`); there is no login-shell probe",
  ),
  waitFor: refuse(
    "`waitFor` is refused: hooks run in order and a failing fatal hook ends the provision; there is nothing to wait for",
  ),
  initializeCommand: refuse(
    "`initializeCommand` is refused: it runs on the LOCAL machine before the container exists, and there is no local machine",
  ),
  secrets: refuse(
    "`secrets` is refused: secrets are delivered by NAME from the host's provider — list them under `customizations.orchestrator.env.secrets`",
  ),
};

/** The `features` the reader understands, by id without its version tag. */
export const FEATURE_DOCKER_IN_DOCKER =
  "ghcr.io/devcontainers/features/docker-in-docker";
const FEATURE_SSHD = "ghcr.io/devcontainers/features/sshd";

function featureRefusal(id: string): string {
  return `\`features\`: \`${id}\` is refused — features install at build time and the image is prebuilt; bake it into \`image\` (the only ones understood are \`${FEATURE_DOCKER_IN_DOCKER}\`, which switches on inner Docker, and \`${FEATURE_SSHD}\`, which the base image already ships)`;
}

/** The spec's variable forms in `containerEnv`/`remoteEnv` that have no meaning here. */
const LOCAL_ENV_VARIABLE = /\$\{localEnv:[^}]*\}/;
const CONTAINER_ENV_VARIABLE = /\$\{containerEnv:[^}]*\}/;

function envVariableRefusal(
  block: "containerEnv" | "remoteEnv",
  name: string,
  value: string,
): string | undefined {
  if (LOCAL_ENV_VARIABLE.test(value))
    return `\`${block}.${name}\` uses \`\${localEnv:…}\`: there is no local machine — write the value, or deliver it by name through \`customizations.orchestrator.env.secrets\``;
  if (CONTAINER_ENV_VARIABLE.test(value))
    return `\`${block}.${name}\` uses \`\${containerEnv:…}\`: that is an editor-side expansion; every shell sources the env file, so write \`$NAME\` in the command that needs it`;
  return undefined;
}

const REMOTE_USER_REFUSAL = (field: string, value: unknown) =>
  `\`${field}\` must be absent or \`developer\` (got \`${String(value)}\`): the base image's user is fixed, and the volume layout (\`ssh-keys\` at \`/home/developer/.ssh\`) is keyed on it`;

const WORKSPACE_FOLDER_REFUSAL = (value: unknown) =>
  `\`workspaceFolder\` must be an absolute path inside the container (got \`${String(value)}\`); default \`/home/developer/<repo>\``;

const FORWARD_PORT_REFUSAL = (entry: unknown) =>
  `\`forwardPorts\` entry \`${String(entry)}\` is refused: entries must be port numbers — the \`host:port\` form names a compose service, and the factory runs none`;

const PORT_LABEL_REFUSAL = (port: number) =>
  `port ${port} has no \`portsAttributes["${port}"].label\`: the label names the port in routes, \`{port:NAME}\` templates and \`customizations.orchestrator.ports\``;

const PORTS_ARRAY_REFUSAL =
  "`customizations.orchestrator.ports` is refused as an array: ports are the spec's `forwardPorts` + `portsAttributes[<port>].label`; here `ports` is keyed by label";

/**
 * The refusals that need nothing but the raw document: the top-level table,
 * the feature allow-list, env variable forms, the user, the folder, the
 * shape of `forwardPorts`, and the misplaced keys inside our block. Pure,
 * so `test/customizations.test.ts` can pin every fixture without the reader.
 * Returns `{ errors, warnings }`; `hostRequirements` is checked by the
 * reader once it holds the host spec (`schema/host-requirements.ts`).
 */
export function devcontainerRefusals(raw: Record<string, unknown>): {
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const unknown: string[] = [];

  for (const [key, value] of Object.entries(raw)) {
    const d = SPEC_FIELDS[key];
    if (!d) {
      unknown.push(key);
      continue;
    }
    if (d.kind === "refuse") errors.push(d.reason);
    else if (d.kind === "warn") warnings.push(d.reason);
    void value;
  }
  if (unknown.length)
    warnings.push(
      `unknown top-level field(s) ignored: ${unknown.map((k) => `\`${k}\``).join(", ")} — not in the Dev Containers spec this engine knows (schema/customizations.ts SPEC_FIELDS)`,
    );

  const features = raw.features;
  if (features !== undefined) {
    if (
      typeof features !== "object" ||
      features === null ||
      Array.isArray(features)
    )
      errors.push("`features` must be an object keyed by feature id");
    else
      for (const id of Object.keys(features)) {
        const bare = id.replace(/:[^/]*$/, "");
        if (bare !== FEATURE_DOCKER_IN_DOCKER && bare !== FEATURE_SSHD)
          errors.push(featureRefusal(id));
      }
  }

  for (const block of ["containerEnv", "remoteEnv"] as const) {
    const env = raw[block];
    if (env === undefined) continue;
    if (typeof env !== "object" || env === null || Array.isArray(env)) {
      errors.push(`\`${block}\` must be an object of NAME → value`);
      continue;
    }
    for (const [name, value] of Object.entries(env)) {
      if (typeof value !== "string") {
        errors.push(`\`${block}.${name}\` must be a string`);
        continue;
      }
      const r = envVariableRefusal(block, name, value);
      if (r) errors.push(r);
    }
  }

  for (const field of ["remoteUser", "containerUser"] as const) {
    if (raw[field] !== undefined && raw[field] !== "developer")
      errors.push(REMOTE_USER_REFUSAL(field, raw[field]));
  }
  if (
    raw.workspaceFolder !== undefined &&
    !(
      typeof raw.workspaceFolder === "string" &&
      /^\/[^\s]+$/.test(raw.workspaceFolder)
    )
  )
    errors.push(WORKSPACE_FOLDER_REFUSAL(raw.workspaceFolder));

  if (raw.forwardPorts !== undefined) {
    if (!Array.isArray(raw.forwardPorts))
      errors.push("`forwardPorts` must be an array of port numbers");
    else {
      const attrs =
        typeof raw.portsAttributes === "object" &&
        raw.portsAttributes !== null &&
        !Array.isArray(raw.portsAttributes)
          ? (raw.portsAttributes as Record<string, unknown>)
          : {};
      for (const entry of raw.forwardPorts) {
        if (
          !(
            Number.isInteger(entry) &&
            (entry as number) >= 1 &&
            (entry as number) <= 65535
          )
        ) {
          errors.push(FORWARD_PORT_REFUSAL(entry));
          continue;
        }
        const a = attrs[String(entry)];
        const label =
          typeof a === "object" && a !== null
            ? (a as Record<string, unknown>).label
            : undefined;
        if (typeof label !== "string" || label === "")
          errors.push(PORT_LABEL_REFUSAL(entry as number));
      }
    }
  }

  const customizations = raw.customizations;
  if (customizations !== undefined) {
    if (
      typeof customizations !== "object" ||
      customizations === null ||
      Array.isArray(customizations)
    )
      errors.push("`customizations` must be an object keyed by tool");
    else {
      const picked = pickCustomizations(
        customizations as Record<string, unknown>,
      );
      const ours = picked?.value;
      if (ours !== undefined) {
        if (typeof ours !== "object" || ours === null || Array.isArray(ours))
          errors.push(
            `\`customizations.${picked?.key ?? CUSTOMIZATIONS_KEY}\` must be an object`,
          );
        else {
          const block = ours as Record<string, unknown>;
          for (const [dotted, reason] of Object.entries(CUSTOMIZATIONS_REFUSED))
            if (has(block, dotted)) errors.push(reason);
          if (Array.isArray(block.ports)) errors.push(PORTS_ARRAY_REFUSAL);
        }
      }
    }
  }

  return { errors, warnings };
}

function has(obj: Record<string, unknown>, dotted: string): boolean {
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    if (typeof cur !== "object" || cur === null || !(part in (cur as object)))
      return false;
    cur = (cur as Record<string, unknown>)[part];
  }
  return true;
}
