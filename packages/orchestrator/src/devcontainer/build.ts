import * as fs from "node:fs";
import * as path from "node:path";
import { isObject } from "@clankerlabs/common/core/values";
import { devcontainerIn } from "./find.ts";
import { inBackground, lifecycleHooks, type HookInput } from "./lifecycle.ts";
import { BUILD_KEYS } from "./ordinary.ts";
import {
  featureInstallLines,
  type FeatureManifest,
} from "../features/build.ts";
import {
  parseFeatures,
  type FeatureName,
  type FeatureRequest,
} from "../features/catalog.ts";
import type { MachineImage } from "../host/images.ts";

/**
 * THE IMAGE OF A DEV-CONTAINER FILE, built so that a pod can run it (`hq devcontainer build`). Two steps:
 *
 *   1. the repository's own image, as its file describes it (`build`, `dockerComposeFile`, Features of any
 *      registry), built by the Dev Containers CLI, the standard's reference implementation: what the file
 *      means is never decided here. A file with an `image` and nothing to install needs no such build;
 *   2. what a pod needs on top (images/devcontainer/adopt-image.sh): the `developer` user, sshd, HQ's own
 *      programs and the agents, all copied from the HQ base image, then the file's HQ Features.
 *
 * Pure: `verb.ts` runs what these functions return.
 */

/** The Features the HQ base image holds already, so an image that copies its programs has them. */
const IN_BASE: ReadonlySet<FeatureName> = new Set<FeatureName>([
  "claude-code",
  "codex",
  "antigravity",
  "tailscale",
  "board-cli",
  "overmind",
  "tsx",
  "local-ci",
]);

/** The file's HQ Features that the second step installs: one the base image holds only when it asks for options. */
export function featuresToInstall(
  raw: Record<string, unknown>,
): FeatureRequest[] {
  return parseFeatures(raw.features).features.filter(
    (f) => !IN_BASE.has(f.name) || Object.keys(f.options).length > 0,
  );
}

/** Whether step 1 has anything to build; without it the file's `image` is what step 2 starts from. */
export function needsOwnBuild(raw: Record<string, unknown>): boolean {
  return (
    BUILD_KEYS.some((key) => raw[key] !== undefined) ||
    parseFeatures(raw.features).others.length > 0
  );
}

/** A path the file writes from its own folder, as it reads from `down` folders deeper. */
const deeper = (value: unknown): unknown =>
  typeof value === "string" && !path.posix.isAbsolute(value)
    ? path.posix.join("..", value)
    : value;

/**
 * The file as the Dev Containers CLI is given it, from a folder of its own one level below: without HQ's
 * Features (step 2 installs those from the engine's own checkout), every path pointing where it did.
 */
export function ownBuildFile(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  // The CLI would write them into the image as well, and the pod runs them from the file itself.
  for (const key of FROM_THE_FILE) delete out[key];
  const { others } = parseFeatures(raw.features);
  if (isObject(raw.features))
    out.features = Object.fromEntries(
      Object.entries(raw.features)
        .filter(([id]) => others.includes(id))
        .map(([id, options]) => [
          id.startsWith("./") ? `./${deeper(id) as string}` : id,
          options,
        ]),
    );
  if (raw.dockerFile !== undefined) {
    out.dockerFile = deeper(raw.dockerFile);
    out.context = deeper(raw.context ?? ".");
  }
  if (isObject(raw.build))
    out.build = {
      ...raw.build,
      ...(raw.build.dockerfile !== undefined
        ? { dockerfile: deeper(raw.build.dockerfile) }
        : {}),
      context: deeper(raw.build.context ?? "."),
    };
  if (raw.dockerComposeFile !== undefined)
    out.dockerComposeFile = Array.isArray(raw.dockerComposeFile)
      ? raw.dockerComposeFile.map(deeper)
      : deeper(raw.dockerComposeFile);
  return out;
}

/** What a pod takes from the dev-container file itself, at each provision. */
const FROM_THE_FILE = [
  "initializeCommand",
  "postAttachCommand",
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
  "containerEnv",
  "remoteEnv",
] as const;

/** What an image says of itself in the standard's label (`devcontainer.metadata`): one entry for each Feature and base image. */
export function imageMetadata(
  label: string | undefined,
): Record<string, unknown>[] {
  let entries: unknown = [];
  try {
    entries = JSON.parse(label ?? "[]");
  } catch {
    // Not the standard's label.
  }
  return (Array.isArray(entries) ? entries : [entries]).filter(isObject);
}

/** The user the image is used as: the file's own, then what the image says of itself. */
export function imageUser(
  raw: Record<string, unknown>,
  image: {
    user?: string | undefined;
    metadata?: readonly Record<string, unknown>[];
  },
): string {
  for (const entry of [raw, ...[...(image.metadata ?? [])].reverse()])
    for (const key of ["remoteUser", "containerUser"])
      if (typeof entry[key] === "string") return entry[key];
  return image.user?.split(":")[0] ?? "";
}

/** What the image brings along that runs in the pod: written into it, and run by its entrypoint before the file's own commands. */
export interface Contributed {
  /** Started as root at every boot, as the standard's tools do. */
  entrypoints: string[];
  hooks: { postClone: HookInput[]; provision: HookInput[] };
  /** The image is used as root, so its file's setup commands are written for root. */
  root?: true;
}

const isRoot = (user: string): boolean =>
  ["", "root", "0"].includes(user.split(":")[0]!);

export function contributed(metadata: readonly Record<string, unknown>[]): {
  runs: Contributed;
  warnings: string[];
} {
  const runs: Contributed = {
    entrypoints: [],
    hooks: { postClone: [], provision: [] },
  };
  const warnings: string[] = [];
  for (const entry of metadata) {
    const of = typeof entry.id === "string" ? entry.id : "the image";
    const hooks = (field: Parameters<typeof lifecycleHooks>[0]) =>
      lifecycleHooks(field, entry[field]).hooks;
    if (typeof entry.entrypoint === "string")
      runs.entrypoints.push(entry.entrypoint);
    runs.hooks.postClone.push(...hooks("onCreateCommand"));
    runs.hooks.provision.push(
      ...hooks("updateContentCommand"),
      ...hooks("postCreateCommand"),
      ...hooks("postStartCommand").map((h) => inBackground(h)),
    );
    const not = ["mounts", "privileged", "capAdd", "securityOpt"].filter(
      (k) => {
        const v = entry[k];
        return Array.isArray(v) ? v.length > 0 : Boolean(v);
      },
    );
    if (not.length)
      warnings.push(
        `${of} asks for ${not.map((k) => `\`${k}\``).join(", ")}, which a pod is not given (docs/devcontainer.md)`,
      );
  }
  return { runs, warnings };
}

/**
 * The variables that are made from the image's own environment (`${containerEnv:PATH}:/opt/tool/bin`), as the
 * Dockerfile writes them; every other one is delivered at provision.
 */
export function imageEnv(blocks: readonly unknown[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const block of blocks.filter(isObject))
    for (const [name, value] of Object.entries(block)) {
      if (
        typeof value !== "string" ||
        !value.includes("${containerEnv:") ||
        /\$\{(?:localEnv|env):/.test(value)
      )
        continue;
      out[name] = value
        .split(/(\$\{containerEnv:[^}]*\})/)
        .map((part, i) => {
          if (i % 2 === 0) return part.replace(/["\\$]/g, "\\$&");
          const [source, ...otherwise] = part
            .slice("${containerEnv:".length, -1)
            .split(":");
          return otherwise.length
            ? `\${${source}:-${otherwise.join(":")}}`
            : `\${${source}}`;
        })
        .join("");
    }
  return out;
}

/** A Feature of HQ's is written for HQ's own Node, which an adopted image holds apart from its own. */
const HQ_NODE =
  "--mount=type=bind,from=adopt,target=/tmp/hq-adopt sh /tmp/hq-adopt/on-hq-node.sh ";

/** The Dockerfile of step 2. */
export function renderAdoptDockerfile(o: {
  /** The image of step 1, or the file's own. */
  from: string;
  /** The HQ base image. */
  base: string;
  user: string;
  /** Written into the image, from its own environment (`imageEnv`). */
  env?: Readonly<Record<string, string>>;
  /** What the image brings along that runs in the pod (`contributed`). */
  runs?: Contributed;
  requests: readonly FeatureRequest[];
  manifests: Readonly<Record<string, FeatureManifest>>;
}): string {
  const env = Object.entries(o.env ?? {}).map(
    ([name, value]) => `ENV ${name}="${value}"\n`,
  );
  const brought: Contributed = {
    ...(o.runs ?? {
      entrypoints: [],
      hooks: { postClone: [], provision: [] },
    }),
    ...(isRoot(o.user) ? { root: true as const } : {}),
  };
  const runs =
    brought.root ||
    brought.entrypoints.length ||
    brought.hooks.postClone.length ||
    brought.hooks.provision.length
      ? `RUN echo ${Buffer.from(JSON.stringify(brought)).toString("base64")} | base64 -d > /opt/factory/image-runs.json\n`
      : "";
  const features = featureInstallLines(o.requests, o.manifests, HQ_NODE);
  return `# Rendered by \`hq devcontainer build\`: the repository's own image, and what a pod needs in it.
FROM ${o.base} AS hq
FROM ${o.from}
USER root
${env.join("")}# Layers of their own (\`--link\`), so every repository's image shares them.
COPY --link --from=hq /opt/factory /opt/factory
COPY --link --from=hq /opt/coordinator /opt/coordinator
COPY --link --from=hq /opt/hq /opt/hq
COPY --link --from=hq /usr/local/bin/node /opt/factory/node/bin/node
COPY --link --from=hq /usr/local/lib/node_modules /opt/factory/node/lib/node_modules
COPY --from=egress . /usr/local/share/ca-certificates/hq-egress/
RUN --mount=type=bind,from=hq,target=/tmp/hq \\
    --mount=type=bind,from=adopt,target=/tmp/hq-adopt \\
    sh /tmp/hq-adopt/adopt-image.sh /tmp/hq ${JSON.stringify(o.user)}
${runs}ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 FACTORY_TOOLS_DIR=/opt/factory/tools
${
  features.length
    ? `ARG NODE_EXTRA_CA_CERTS
SHELL ["/bin/bash", "-c"]
${features.join("\n")}
`
    : ""
}LABEL replicator.image="1"
WORKDIR /
EXPOSE 22
ENTRYPOINT ["/opt/factory/entrypoint.sh"]
CMD []
`;
}

/** Step 2 as the engine's image build runs it. */
export function adoptImage(
  o: Parameters<typeof renderAdoptDockerfile>[0] & { ref: string },
): MachineImage {
  return {
    ref: o.ref,
    dockerfile: "(generated)",
    contexts: { adopt: "images/devcontainer", features: "images/features" },
    inline: renderAdoptDockerfile(o),
  };
}

/** The dev-container file of `dir`, or the file itself; the workspace is the folder the standard says it is. */
export function findDevcontainer(at: string): {
  file: string;
  workspace: string;
} {
  const file = fs.statSync(at).isDirectory()
    ? devcontainerIn(at)
    : path.basename(at);
  if (file === undefined)
    throw new Error(
      `${at} has no dev-container file (.devcontainer/devcontainer.json)`,
    );
  const abs = path.resolve(
    fs.statSync(at).isDirectory() ? at : path.dirname(at),
    file,
  );
  return { file: abs, workspace: workspaceOf(abs) };
}

/** The repository's folder, from the absolute path of its dev-container file. */
export function workspaceOf(file: string): string {
  const folder = path.dirname(file);
  const parts = folder.split(path.sep);
  const dot = parts.lastIndexOf(".devcontainer");
  return dot < 0 ? folder : parts.slice(0, dot).join(path.sep) || path.sep;
}

/** The image of a service with the repository's files it mounts copied in, from a folder that holds each as its number. */
export function filesDockerfile(
  from: string,
  files: readonly { to: string }[],
): string {
  return [
    `FROM ${from}`,
    ...files.map((f, i) => `COPY ${JSON.stringify([`./${i}`, f.to])}`),
    "",
  ].join("\n");
}
