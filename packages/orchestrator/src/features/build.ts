import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { shellQuote } from "../host/shell.js";
import type { MachineImage } from "../host/images.js";
import { FEATURES_SRC } from "../egress/sources.js";
import { resolveFeatureId, type FeatureRequest } from "./catalog.js";

/**
 * An image of exactly the Features a dev-container file asks for: the slim base of
 * `images/base/Dockerfile` (its `slim` stage) plus each Feature, installed by the one runner of the
 * specification's protocol (`images/features/install-feature.sh`), so a repository that asks for
 * Claude Code carries Claude Code and not a browser it never opens. The same folders and the same
 * runner build the engine's default image (its last stage names every Feature) and run in the
 * Feature tests.
 *
 * Pure: `renderFeatureDockerfile` returns text; `featuresBuildImages` the builds `hq features build`
 * runs on the machine (host/images.ts renders and runs them, proxy and CA included).
 */

/** What of a Feature's `devcontainer-feature.json` the engine reads. */
const FeatureManifest = z
  .object({
    id: z.string(),
    version: z.string(),
    description: z.string().optional(),
    options: z
      .record(
        z.string(),
        z
          .object({
            type: z.enum(["string", "boolean"]),
            default: z.union([z.string(), z.boolean()]),
            description: z.string().optional(),
            enum: z.array(z.string()).optional(),
          })
          .passthrough(),
      )
      .default({}),
    containerEnv: z.record(z.string(), z.string()).default({}),
    installsAfter: z.array(z.string()).default([]),
  })
  .passthrough();

export type FeatureManifest = z.infer<typeof FeatureManifest>;

/** A Feature's manifest, read from the engine's checkout. */
export function readFeatureManifest(
  root: string,
  name: string,
): FeatureManifest {
  const file = path.join(root, FEATURES_SRC, name, "devcontainer-feature.json");
  const parsed = FeatureManifest.safeParse(
    JSON.parse(fs.readFileSync(file, "utf8")),
  );
  if (!parsed.success)
    throw new Error(
      `${file} is not a Feature manifest: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  if (parsed.data.id !== name)
    throw new Error(
      `${file}: its id is ${parsed.data.id}, the folder is ${name}`,
    );
  return parsed.data;
}

/** The options a request gives, checked against the manifest, as `name=value` words. */
export function optionWords(
  manifest: FeatureManifest,
  request: FeatureRequest,
): string[] {
  const words: string[] = [];
  for (const [name, value] of Object.entries(request.options)) {
    const declared = manifest.options[name];
    if (!declared)
      throw new Error(
        `\`features\`: \`${request.id}\` has no option \`${name}\` (it has: ${Object.keys(manifest.options).join(", ") || "none"})`,
      );
    if (typeof value !== declared.type)
      throw new Error(
        `\`features\`: option \`${name}\` of \`${request.id}\` is a ${declared.type}`,
      );
    if (declared.enum && !declared.enum.includes(String(value)))
      throw new Error(
        `\`features\`: option \`${name}\` of \`${request.id}\` is one of ${declared.enum.join(", ")}`,
      );
    if (!/^[A-Za-z0-9._:/+@=-]*$/.test(String(value)))
      throw new Error(
        `\`features\`: option \`${name}\` of \`${request.id}\` holds a character an option value does not (letters, digits and \`._:/+@=-\`)`,
      );
    words.push(`${name}=${value}`);
  }
  return words;
}

/**
 * The order the Features install in: each after the ones it `installsAfter` (Feature ids, as the
 * specification writes them) that are also asked for, the rest in the order the file lists them (the
 * specification's rule, restricted to the set).
 */
export function installOrder(
  requests: readonly FeatureRequest[],
  manifests: Readonly<Record<string, FeatureManifest>>,
): FeatureRequest[] {
  const left = [...requests];
  const out: FeatureRequest[] = [];
  while (left.length > 0) {
    const i = left.findIndex((r) =>
      (manifests[r.name]?.installsAfter ?? []).every(
        (a) => !left.some((o) => o !== r && o.name === resolveFeatureId(a)),
      ),
    );
    // A cycle cannot be ordered: keep the file's order for what is left (the first one installs).
    out.push(...left.splice(i === -1 ? 0 : i, 1));
  }
  return out;
}

/** Where the Features folder is mounted in the build (a named build context, never copied into a layer). */
const FEATURES_MOUNT = "/tmp/factory-features";

/** One layer per Feature, in install order, each Feature's `containerEnv` as `ENV`. */
export function featureInstallLines(
  requests: readonly FeatureRequest[],
  manifests: Readonly<Record<string, FeatureManifest>>,
  /** What runs the installer, with the mounts it needs; the installer itself when there is none. */
  through = "",
): string[] {
  const lines: string[] = [];
  for (const r of installOrder(requests, manifests)) {
    const m = manifests[r.name];
    if (!m) throw new Error(`no manifest for Feature ${r.name}`);
    const words = [
      `${FEATURES_MOUNT}/src/${r.name}`,
      ...optionWords(m, r).map(shellQuote),
    ];
    lines.push(
      `RUN --mount=type=bind,from=features,target=${FEATURES_MOUNT} ${through}${FEATURES_MOUNT}/install-feature.sh ${words.join(" ")}`,
    );
    for (const [k, v] of Object.entries(m.containerEnv))
      lines.push(`ENV ${k}=${JSON.stringify(v)}`);
  }
  return lines;
}

/** The Dockerfile of the derived image. */
export function renderFeatureDockerfile(input: {
  from: string;
  requests: readonly FeatureRequest[];
  manifests: Readonly<Record<string, FeatureManifest>>;
}): string {
  return `${[
    "# syntax=docker/dockerfile:1",
    "# Rendered by `hq features build`: the slim base plus the Features a dev-container file asks for.",
    `FROM ${input.from}`,
    // A build argument does not carry into a later stage, and `from` is one: the machine's CA
    // (host/images.ts passes it only when there is one) is named again so the Features' downloads trust it.
    "ARG NODE_EXTRA_CA_CERTS",
    ...featureInstallLines(input.requests, input.manifests),
  ].join("\n")}\n`;
}

/** The two builds of `hq features build`: the slim base (unless `from` names one), then the derived image. */
export function featuresBuildImages(input: {
  tag: string;
  slimTag: string;
  from?: string | undefined;
  requests: readonly FeatureRequest[];
  manifests: Readonly<Record<string, FeatureManifest>>;
}): MachineImage[] {
  const from = input.from ?? input.slimTag;
  return [
    ...(input.from === undefined
      ? [
          {
            ref: input.slimTag,
            dockerfile: "images/base/Dockerfile",
            target: "slim",
          } satisfies MachineImage,
        ]
      : []),
    {
      ref: input.tag,
      dockerfile: "(generated)",
      contexts: { features: "images/features" },
      inline: renderFeatureDockerfile({
        from,
        requests: input.requests,
        manifests: input.manifests,
      }),
    },
  ];
}
