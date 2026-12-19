import { execFileSync } from "node:child_process";
import { ActionNeededError } from "../action-needed.js";
import { buildEgress, machineEgress } from "../pod/egress.js";
import { hostGatewayImage, hostNetImage, replicaRoot } from "../replica.js";
import {
  machineBuildArgs,
  renderMachineImageBuild,
  type MachineImage,
} from "../runtime/compose/image-build.js";
import { containerEngineOf } from "../runtime/compose/engine.js";
import { declaresComposeRuntime } from "../runtime/compose/names.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import type { HostSpec } from "../schema/host.js";
import { isMachineImage, registryHost } from "../schema/safe.js";
import { machineProvider } from "../providers/machine/index.js";
import {
  applyImages,
  type RuntimeStageDeps,
} from "../runtime/compose/stage.js";

export {
  machineBuildArgs,
  renderMachineImageBuild,
  type MachineImage,
} from "../runtime/compose/image-build.js";

/**
 * `hq host images --host <id>`: build a host's images on the machine itself, from the engine's own
 * sources. A host whose images are named under `localhost/` (`image.namespace: localhost/hq`) runs
 * images that exist only there: no registry, no account, no token, and nothing is ever pulled for
 * them (the pod's and the gateway's compose files say `pull_policy: never`). The base image of each
 * build is pinned by digest in the Dockerfiles; `image.baseRegistry` says where that digest is pulled
 * from (Docker Hub by default, or a mirror that serves the same digest).
 *
 * The images are resources of their own stage (`<host>-images`, runtime/compose/images.ts):
 * built again only when their build context changed, and kept on the machine when `host down`
 * removes the stage. On a kind cluster the engine made here, each is loaded into the cluster's node.
 *
 * Behind the machine's proxy (pod/egress.ts `machineEgress`: the host spec's `egress`, else the
 * standard variables the engine runs with) the build gets it the standard way: the proxy as
 * Docker's predefined build arguments (which Docker keeps out of the image and its history; the
 * address is a secret of the stage), the machine's own network when the proxy listens on its
 * loopback, and the CA as the build context `egress` (a folder holding `ca.crt`, copied on the
 * machine by path, its content never read here), which every Dockerfile installs in its first layer.
 * With none of them, `egress` is an empty folder and nothing else changes.
 */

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

export interface HostImagesDeps extends RuntimeStageDeps {
  /** Runs the build script on a Podman machine (its images are not a stage: the stage's provider speaks to Docker). */
  ssh?: SshRunner;
  /** The engine checkout the images are built from. Default: the one this command runs from. */
  engineRoot?: string;
  /** Reads the checkout's commit (default: `git rev-parse HEAD`). */
  revision?: (root: string) => string;
  /** What makes a command-built image run again (default: the time of the apply). */
  runId?: () => string;
}

/** The engine checkout's commit, for each image's revision label; `unknown` outside a git checkout. */
export function engineRevision(root: string): string {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

/** Builds the images of a host that is this machine; refuses any other host, naming why. */
export async function hostImages(
  spec: HostSpec,
  deps: HostImagesDeps,
): Promise<string[]> {
  const machine = machineProvider(spec);
  if (!machine.onThisMachine)
    throw new ActionNeededError(
      `host ${spec.id}: \`host images\` builds on the machine it runs on, and this host is reached over ssh: build its images with your image pipeline and push them to \`image.namespace\``,
    );
  const images = machineImages(spec);
  if (images.length === 0)
    throw new ActionNeededError(
      `host ${spec.id}: its images come from ${registryHost(hostNetImage(spec))}, so your image pipeline builds them; name them under \`localhost/\` (\`image.namespace: localhost/hq\`) to build them here`,
    );
  const context = deps.engineRoot ?? replicaRoot();
  const load = machine.imageLoad(spec);
  const egress = buildEgress(machineEgress(spec, deps.env));
  // The images stage's provider drives Docker's API: a host the compose runtime does not declare (Podman) builds with
  // the script, as `features build` does.
  if (load === undefined && !declaresComposeRuntime(spec)) {
    if (!deps.ssh)
      throw new Error(
        "a Podman host's images are built by a script: no runner was given",
      );
    const target: SshTarget = {
      host: "localhost",
      user: machine.sshUser(spec),
      privateKey: "",
      hostKey: { alias: spec.id },
      transport: "local",
      containerEngine: containerEngineOf(spec).id,
    };
    await deps.ssh.run(
      target,
      renderMachineImageBuild(images, context, egress, machineBuildArgs(spec)),
      { log: deps.log },
    );
    return images.map((i) => i.ref);
  }
  await applyImages(
    spec,
    deps,
    {
      context,
      revision: (deps.revision ?? engineRevision)(context),
      images,
      ...(load ? { loadInto: load } : {}),
      args: machineBuildArgs(spec),
      egress: {
        proxy: egress.proxy !== undefined,
        ...(egress.proxy?.noProxy ? { noProxy: egress.proxy.noProxy } : {}),
        ...(egress.caFile ? { caFile: egress.caFile } : {}),
        machineNetwork: egress.machineNetwork,
      },
      // A command-built image (behind a CA) runs again on every apply; a declared one is read back instead.
      ...(egress.caFile
        ? { runId: (deps.runId ?? (() => String(Date.now())))() }
        : {}),
    },
    egress.proxy ? { HTTPS_PROXY: egress.proxy.url } : {},
  );
  return images.map((i) => i.ref);
}
