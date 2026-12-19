import type { HostSpec } from "../../schema/host.js";
import { buildEgress, PROXY_ENV_NAMES, proxyEnv } from "../../pod/egress.js";
import { shellQuote } from "../../host/shell.js";

/**
 * THE BUILD OF AN IMAGE ON THE MACHINE, as one script (`docker build`). The host's own images are
 * resources of the images stage (`images.ts`); a build that needs what a declared image cannot say (the
 * machine's CA as the named build context `egress`, an inline Dockerfile, extra named contexts, a
 * target) is this script, which the stage runs as a command and `hq features build` runs on the machine.
 */
export interface MachineImage {
  /** The image reference the host runs (`localhost/hq/factory-base:<float>`). */
  ref: string;
  /** The Dockerfile, relative to the engine checkout (the build context). */
  dockerfile: string;
  /** Build only up to this stage of a multi-stage Dockerfile (`--target`). */
  target?: string;
  /** Extra named build contexts, name → a folder relative to the engine checkout (`--build-context`). */
  contexts?: Readonly<Record<string, string>>;
  /** The Dockerfile's text, read from stdin instead of from `dockerfile` (a derived image's, `hq features build`). */
  inline?: string;
}

/**
 * The build arguments a host's own build passes: where the pinned base digest is pulled from
 * (`image.baseRegistry`; absent, the Dockerfiles' own default, Docker Hub). The digest itself is in
 * the Dockerfiles and never an argument.
 */
export function machineBuildArgs(
  spec: Pick<HostSpec, "image">,
): Record<string, string> {
  return spec.image?.baseRegistry
    ? { BASE_REGISTRY: spec.image.baseRegistry }
    : {};
}

/** Where every Dockerfile puts the build context `egress`'s CA (images/base/Dockerfile). */
const IMAGE_EGRESS_CA = "/usr/local/share/ca-certificates/hq-egress/ca.crt";

/** The machine's egress as a build takes it (pod/egress.ts `buildEgress`). */
export type ImageBuildEgress = ReturnType<typeof buildEgress>;

/** The build, as one script: from the engine checkout, each image tagged as the host names it. */
export function renderMachineImageBuild(
  images: readonly MachineImage[],
  engineRoot: string,
  egress: ImageBuildEgress = { machineNetwork: false },
  args: Readonly<Record<string, string>> = {},
): string {
  const vars = egress.proxy ? proxyEnv(egress.proxy) : {};
  const buildArgs = [
    `--build-context egress="$EGRESS_CONTEXT"`,
    // Where the pinned base digest is pulled from, when the host names a mirror.
    ...Object.entries(args).map(
      ([k, v]) => `--build-arg ${shellQuote(`${k}=${v}`)}`,
    ),
    // Node's tools add the CA to their own roots (a path in the image, not a secret).
    ...(egress.caFile
      ? [`--build-arg NODE_EXTRA_CA_CERTS=${IMAGE_EGRESS_CA}`]
      : []),
    ...(egress.machineNetwork ? ["--network host"] : []),
    // A name alone: Docker reads the value from the build's environment, so the URL (which may
    // carry a password) is never on a command line.
    ...PROXY_ENV_NAMES.filter((n) => n in vars).map((n) => `--build-arg ${n}`),
  ];
  const builds = images
    .map((i) => {
      const flags = [
        ...(i.target ? [`--target ${shellQuote(i.target)}`] : []),
        ...Object.entries(i.contexts ?? {}).map(
          ([name, dir]) => `--build-context ${name}=${shellQuote(dir)}`,
        ),
      ];
      const file = i.inline !== undefined ? "-" : shellQuote(i.dockerfile);
      const doc =
        i.inline !== undefined
          ? ` <<'HQ_DOCKERFILE'\n${i.inline.replace(/\n$/, "")}\nHQ_DOCKERFILE`
          : "";
      return `echo ${shellQuote(`building ${i.ref} from ${i.dockerfile}`)}
docker build --file ${file} --tag ${shellQuote(i.ref)} \\
  ${[...buildArgs, ...flags].join(" ")} \\
  --label "org.opencontainers.image.revision=$REV" .${doc}
echo ${shellQuote(`built ${i.ref}`)}`;
    })
    .join("\n");
  const ca = egress.caFile
    ? `[ -f ${shellQuote(egress.caFile)} ] || { echo ${shellQuote(`::error::the machine's CA file ${egress.caFile} is not on this machine`)} >&2; exit 1; }
install -m 0644 -- ${shellQuote(egress.caFile)} "$EGRESS_CONTEXT/ca.crt"
echo ${shellQuote(`the build trusts the machine's CA (${egress.caFile})`)}
`
    : "";
  const proxy = Object.keys(vars).length
    ? `${Object.entries(vars)
        .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
        .join("\n")}
echo "the build reaches the internet through the machine's proxy${egress.machineNetwork ? " (on its loopback: the build uses the machine's network)" : ""}"
`
    : "";
  return `#!/bin/bash
# Build the host's images on this machine (hq host images): nothing is pushed or pulled by name.
set -euo pipefail
cd ${shellQuote(engineRoot)}
REV=$(git rev-parse HEAD 2>/dev/null || echo unknown)
# The build context \`egress\`: the machine's CA, or nothing (every Dockerfile installs what is there).
EGRESS_CONTEXT=$(mktemp -d)
trap 'rm -rf "$EGRESS_CONTEXT"' EXIT
${ca}${proxy}${builds}
`;
}
