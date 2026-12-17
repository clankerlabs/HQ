import { ActionNeededError } from "../action-needed.js";
import { computeProvider } from "../providers/compute/index.js";
import { hostGatewayImage, hostNetImage, replicaRoot } from "../replica.js";
import type { HostSpec } from "../schema/host.js";
import { isMachineImage, registryHost } from "../schema/safe.js";
import { shellQuote } from "./shell.js";
import type { SshRunner, SshTarget } from "./ssh.js";

/**
 * `hq host images --host <id>`: build a host's images on the machine itself, from the engine's own
 * sources. A host whose images are named under `localhost/` (`image.namespace: localhost/hq`) runs
 * images that exist only there: no registry, no account, no token, and nothing is ever pulled for
 * them (the pod's and the gateway's compose files say `pull_policy: never`). The base image of each
 * build still comes from Docker Hub, pinned by digest in the Dockerfile.
 */
export interface MachineImage {
  /** The image reference the host runs (`localhost/hq/factory-base:<float>`). */
  ref: string;
  /** The Dockerfile, relative to the engine checkout (the build context). */
  dockerfile: string;
}

/** The images this host runs that are built on the machine, in build order. */
export function machineImages(spec: HostSpec): MachineImage[] {
  const wanted: MachineImage[] = [
    { ref: hostNetImage(spec), dockerfile: "images/base/Dockerfile" },
  ];
  if (spec.gateway && !spec.gateway.remote)
    wanted.push({
      ref: `${hostGatewayImage(spec)}:${spec.gateway.imageTag}`,
      dockerfile: "apps/gateway/Dockerfile",
    });
  return wanted.filter((i) => isMachineImage(i.ref));
}

/** The build, as one script: from the engine checkout, each image tagged as the host names it. */
export function renderMachineImageBuild(
  images: readonly MachineImage[],
  engineRoot: string,
): string {
  const builds = images
    .map(
      (i) =>
        `echo "building ${i.ref} from ${i.dockerfile}"
docker build --file ${shellQuote(i.dockerfile)} --tag ${shellQuote(i.ref)} \\
  --label "org.opencontainers.image.revision=$REV" .
echo "built ${i.ref}"`,
    )
    .join("\n");
  return `#!/bin/bash
# Build the host's images on this machine (hq host images): nothing is pushed or pulled by name.
set -euo pipefail
cd ${shellQuote(engineRoot)}
REV=$(git rev-parse HEAD 2>/dev/null || echo unknown)
${builds}
`;
}

export interface HostImagesDeps {
  ssh: SshRunner;
  log: (line: string) => void;
  /** The engine checkout the images are built from. Default: the one this command runs from. */
  engineRoot?: string;
}

/** Builds the images of a host that is this machine; refuses any other host, naming why. */
export async function hostImages(
  spec: HostSpec,
  deps: HostImagesDeps,
): Promise<string[]> {
  const compute = computeProvider(spec);
  if (compute.transport !== "local")
    throw new ActionNeededError(
      `host ${spec.id}: \`host images\` builds on the machine it runs on, and this host is reached over ssh: build its images with your image pipeline and push them to \`image.namespace\``,
    );
  const images = machineImages(spec);
  if (images.length === 0)
    throw new ActionNeededError(
      `host ${spec.id}: its images come from ${registryHost(hostNetImage(spec))}, so your image pipeline builds them; name them under \`localhost/\` (\`image.namespace: localhost/hq\`) to build them here`,
    );
  const target: SshTarget = {
    host: "localhost",
    user: compute.sshUser(spec),
    privateKey: "",
    hostKey: { alias: spec.id },
    transport: "local",
  };
  await deps.ssh.run(
    target,
    renderMachineImageBuild(images, deps.engineRoot ?? replicaRoot()),
    { log: deps.log },
  );
  return images.map((i) => i.ref);
}
