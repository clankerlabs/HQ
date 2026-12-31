import * as command from "@pulumi/command";
import * as docker from "@pulumi/docker";
import * as pulumi from "@pulumi/pulumi";
import { PROXY_ENV_NAMES } from "../../pod/egress.ts";
import { renderMachineImageBuild, type MachineImage } from "./image-build.ts";

/**
 * THE IMAGES BUILT ON THE MACHINE, as resources of their own stage (`<host>-images`, applied by
 * `host images` and removed by `host down`). A build is the one slow step of a host and the owner asks
 * for it, so it is not part of every `host up`; the image is built again only when its build context
 * changed (the provider hashes the context the `.dockerignore` lets through) or the engine's commit moved
 * (the revision label), and it is pushed nowhere.
 * An image is a cache: removing the stage forgets the images and leaves them on the machine.
 *
 * Behind the machine's proxy the build gets it as Docker's predefined build arguments (the proxy's
 * address is a secret of the stage: it may carry a password), over the machine's own network when the
 * proxy listens on its loopback. The machine's CA is the one thing a declared image cannot carry: the
 * Dockerfiles take it as the named build context `egress`, which only `docker build` can be given. A
 * host with a CA therefore builds each image with that command (`image-build.ts`), declared as a
 * command resource that runs on every `host images` (an image the machine lost is built again).
 */
export interface ImagesStageInput {
  /** The engine checkout every image is built from. */
  context: string;
  /** The engine checkout's commit: each image's `org.opencontainers.image.revision` label (the Dockerfiles' `REVISION`). */
  revision: string;
  images: MachineImage[];
  /** Build arguments that are not secret (`BASE_REGISTRY`: where the pinned base digest is pulled from). */
  args?: Record<string, string>;
  /** The machine's egress, less the proxy's address (that is a secret of the stage). */
  egress?: {
    proxy: boolean;
    noProxy?: string | undefined;
    caFile?: string | undefined;
    machineNetwork: boolean;
  };
  /** Changes on every apply: what makes a command-built image run again. */
  runId?: string;
}

/**
 * Runs the build script. The provider runs a command with `/bin/sh`, which is dash on Debian and Ubuntu
 * and refuses the script's `pipefail`; on standard input the script, which holds the proxy's address, is
 * also on no command line and in no error the provider prints.
 */
const RUN_BUILD_SCRIPT = "exec bash -s";

/** The logical name of an image's resource: its reference, readable. */
const imageResourceName = (ref: string): string =>
  ref.replace(/[^A-Za-z0-9._-]+/g, "-");

export function declareMachineImages(
  input: ImagesStageInput,
  secrets: Record<string, string> = {},
): string[] {
  const egress = input.egress ?? { proxy: false, machineNetwork: false };
  const proxyUrl = secrets.HTTPS_PROXY;
  if (egress.proxy && proxyUrl === undefined)
    throw new Error(
      "the images stage was given a proxy and no address for it (the stage's secret HTTPS_PROXY)",
    );
  if (egress.caFile !== undefined) {
    // The CA is a named build context: the build is the script, run as a command.
    const script = renderMachineImageBuild(
      input.images,
      input.context,
      {
        ...(egress.proxy
          ? {
              proxy: {
                url: proxyUrl!,
                ...(egress.noProxy ? { noProxy: egress.noProxy } : {}),
              },
            }
          : {}),
        caFile: egress.caFile,
        machineNetwork: egress.machineNetwork,
      },
      input.args ?? {},
    );
    new command.local.Command("images", {
      create: RUN_BUILD_SCRIPT,
      update: RUN_BUILD_SCRIPT,
      stdin: pulumi.secret(script),
      triggers: [input.revision, input.runId ?? ""],
    });
    return input.images.map((i) => i.ref);
  }
  const proxyArgs: Record<string, pulumi.Input<string>> = {};
  if (egress.proxy) {
    const vars: Record<string, string> = {
      HTTPS_PROXY: proxyUrl!,
      https_proxy: proxyUrl!,
      ...(egress.noProxy
        ? { NO_PROXY: egress.noProxy, no_proxy: egress.noProxy }
        : {}),
    };
    for (const name of PROXY_ENV_NAMES)
      if (name in vars) proxyArgs[name] = pulumi.secret(vars[name]!);
  }
  return input.images.map((i) => {
    new docker.Image(
      imageResourceName(i.ref),
      {
        imageName: i.ref,
        skipPush: true,
        build: {
          context: input.context,
          dockerfile: `${input.context}/${i.dockerfile}`,
          args: {
            ...(input.args ?? {}),
            ...proxyArgs,
            REVISION: input.revision,
          },
          ...(egress.machineNetwork ? { network: "host" } : {}),
          ...(i.target ? { target: i.target } : {}),
        },
      },
      { retainOnDelete: true },
    );
    return i.ref;
  });
}
