import { containerEngineOf } from "../runtime/compose/engine.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { ActionNeededError } from "../shared/action-needed.ts";
import { parseJsonc } from "../devcontainer/jsonc.ts";
import { featureNames } from "../egress/sources.ts";
import { buildEgress, machineEgress } from "../pod/egress.ts";
import { machineProvider } from "../providers/machine/index.ts";
import {
  BASE_IMAGE_REF,
  hostNetImage,
  replicaRoot,
} from "../replica/replica.ts";
import { machineBuildArgs, renderMachineImageBuild } from "../host/images.ts";
import { hostVerb } from "./shared.ts";
import { flagString, UsageError, type VerbContext } from "./context.ts";
import {
  ENGINE_FEATURES,
  parseFeatures,
  type EngineFeature,
  type FeatureRequest,
} from "../features/catalog.ts";
import {
  featuresBuildImages,
  readFeatureManifest,
  renderFeatureDockerfile,
  type FeatureManifest,
} from "../features/build.ts";

/** The Features of a dev-container file, resolved (or the reasons it cannot be). */
export function readFeatureRequests(file: string): FeatureRequest[] {
  const raw = parseJsonc(fs.readFileSync(file, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new UsageError(`${file} is not a dev-container file (an object)`);
  const { features, others, errors } = parseFeatures(
    (raw as Record<string, unknown>).features,
  );
  if (others.length > 0)
    errors.push(
      `\`features\`: ${others.join(", ")} ${others.length > 1 ? "are" : "is"} not HQ's own, and \`features build\` installs HQ's own only (\`hq features list\`): \`hq devcontainer build\` builds the image of a file that names others`,
    );
  if (errors.length > 0) throw new UsageError(errors.join("\n"));
  return features;
}

/** `features list [--json]`: the Features the engine ships, with their versions and options. */
export async function featuresListVerb(ctx: VerbContext): Promise<number> {
  const root = replicaRoot();
  const rows = featureNames(root).map((name) => {
    const m = readFeatureManifest(root, name);
    const row = ENGINE_FEATURES[name as keyof typeof ENGINE_FEATURES] as
      | EngineFeature
      | undefined;
    return {
      name,
      version: m.version,
      description: m.description ?? "",
      options: Object.fromEntries(
        Object.entries(m.options).map(([k, o]) => [k, o.default]),
      ),
      ...(row?.flag ? { flag: row.flag } : {}),
    };
  });
  if (ctx.flags.json === true) ctx.io.out(JSON.stringify(rows, null, 2));
  else
    for (const r of rows)
      ctx.io.out(
        `${r.name.padEnd(16)} ${r.version.padEnd(8)} ${r.description}`,
      );
  return 0;
}

/**
 * `features build --devcontainer <file> [--host <id>] [--tag <ref>] [--from <image>] [--print]`: build,
 * on this machine, the image of the Features a dev-container file asks for (features/build.ts), or,
 * with `--print`, print the Dockerfile that build runs and build nothing (for an image pipeline, or a
 * host reached over ssh). `features` does not install anything on its own: this verb is the only thing
 * that turns the Features a file names into an image.
 */
export async function featuresBuildVerb(ctx: VerbContext): Promise<number> {
  const { io, flags } = ctx;
  const usage =
    "features build needs --devcontainer <file> --host <id> [--tag <ref>] [--from <image>], or --print";
  const file = flagString(flags, "devcontainer");
  if (!file) throw new UsageError(usage);
  const print = flags.print === true;
  const absolute = path.resolve(file);
  const requests = readFeatureRequests(absolute);
  const raw = parseJsonc(fs.readFileSync(absolute, "utf8")) as {
    image?: unknown;
  };
  const tag = flagString(flags, "tag") ?? raw.image;
  if (!print && (typeof tag !== "string" || tag === ""))
    throw new UsageError(
      "features build needs --tag <ref>, or an `image` in the file to tag the result as",
    );
  const root = replicaRoot();
  const manifests: Record<string, FeatureManifest> = {};
  for (const r of requests)
    manifests[r.name] = readFeatureManifest(root, r.name);

  if (print) {
    // The slim base is the host's own image float when a host is named, else the engine's default.
    const base = flagString(flags, "host")
      ? hostNetImage(hostVerb(ctx, usage).spec)
      : BASE_IMAGE_REF;
    const slimTag = base.replace(/factory-base(?=:|$)/, "factory-slim");
    const from = flagString(flags, "from") ?? slimTag;
    io.out(
      [
        "# Save the Dockerfile below and build it from the engine's checkout, with the Features folder as a named build context:",
        `#   docker build --build-context features=images/features --file <the Dockerfile> --tag ${typeof tag === "string" && tag !== "" ? tag : "<ref>"} .`,
        ...(flagString(flags, "from") === undefined
          ? [
              `# and ${from} first, from this checkout: docker build -f images/base/Dockerfile --target slim -t ${from} .`,
            ]
          : []),
        renderFeatureDockerfile({ from, requests, manifests }).trimEnd(),
      ].join("\n"),
    );
    return 0;
  }

  const { spec, deps } = hostVerb(ctx, usage);
  if (spec.transport.provider !== "local")
    throw new ActionNeededError(
      `host ${spec.id}: \`features build\` builds on the machine it runs on, and this host is reached over ssh: build the image with your image pipeline (\`hq features build --devcontainer <file> --print\` prints the Dockerfile it would run)`,
    );
  const images = featuresBuildImages({
    tag: tag as string,
    slimTag: hostNetImage(spec).replace(/factory-base(?=:|$)/, "factory-slim"),
    from: flagString(flags, "from"),
    requests,
    manifests,
  });
  const machine = machineProvider(spec);
  await deps.ssh.run(
    {
      host: "localhost",
      user: machine.sshUser(spec),
      privateKey: "",
      hostKey: { alias: spec.id },
      transport: "local",
      containerEngine: containerEngineOf(spec).id,
    },
    renderMachineImageBuild(
      images,
      root,
      buildEgress(machineEgress(spec, io.env)),
      machineBuildArgs(spec),
    ),
    { log: io.out },
  );
  io.out(
    `built ${tag as string} with ${requests.length === 0 ? "no Features" : requests.map((r) => r.name).join(", ")}`,
  );
  return 0;
}
