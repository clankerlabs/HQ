import * as fs from "node:fs";
import * as path from "node:path";
import { EGRESS_BASELINE_ALLOW, EGRESS_IMAGE } from "../container/egress.js";
import { expandEgressAllow } from "../pod/egress.js";
import { normaliseRepoUrl } from "../schema/fleet.js";
import type { Fleet } from "../schema/fleet.js";
import { machineBuildArgs, machineImages } from "../host/images.js";
import { COSIGN_IMAGE, SIGNATURE_EGRESS_HOSTS } from "../host/signed-images.js";
import { TRAEFIK_IMAGE_PINNED } from "../host/layout.js";
import {
  PROVIDER_PACKAGES,
  RUNTIME_PROVIDER_PACKAGES,
} from "../infra/workdir.js";
import {
  REDIS_IMAGE,
  REDIS_REST_IMAGE,
  S3_IMAGE,
  S3_INIT_IMAGE,
} from "../pod/build.js";
import { accessProvider } from "../providers/access/index.js";
import { machineProvider } from "../providers/machine/index.js";
import { ingressProvider } from "../providers/ingress/index.js";
import { runtimeOf } from "../runtime/index.js";
import { hostGatewayImage, hostNetImage, replicaRoot } from "../replica.js";
import type { HostSpec } from "../schema/host.js";
import { isMachineImage, registryHost } from "../schema/safe.js";
import {
  IMAGE_SOURCES_FILE,
  serverSourceUrls,
  sourceUrls,
  type ImageSources,
} from "./sources.js";

/**
 * `hq egress hosts --host <id>`: every host name a host needs to reach, COMPUTED from the files that
 * decide it, never kept as a list of its own:
 *
 *   - the sources: every URL of the pin file (`images/sources.json`), for a host that builds its
 *     images on the machine (the Dockerfiles read their downloads from it and from nowhere else,
 *     `tests/image-sources.test.ts`), with the hosts those downloads redirect to;
 *   - the registries: of every image the host pulls (the pods' and the gateway's when they come from a
 *     registry, the base images of the Dockerfiles it builds, Traefik, the ingress's, the pod
 *     sidecars), each registry by the hosts it serves from;
 *   - the repositories: of the fleet file, where pods clone them from and where the engine reads
 *     their dev-container files;
 *   - the gateway's: the name pods reach it at, and what the gateway itself calls;
 *   - the pods': the egress proxy's baseline and what the image's own scripts call;
 *   - the seams': what the ingress's client reaches at run time (a tunnel's edge, an ACME
 *     authority), what the private network's client reaches (its control plane, logs and relays),
 *     and, on a server the engine owns, the pin file's server downloads (the apt repositories it
 *     installs Docker and Tailscale from, sysbox) with their redirects; each seam states its own
 *     (`reaches`), as the ingress states its `images`;
 *   - the engine's: where the infrastructure binary fetches the provider plugins it runs;
 *   - the machine's: what its provider downloads and pulls (the kind binary and node image).
 *
 * Not listed: the APIs of the host's cloud accounts (the engine calls them from where it runs), the
 * operating system's own package mirror on a server (the machine image configures it), and a
 * repository's own `egress.proxy.allow`.
 *
 * Names that are this machine (`localhost`, `*.localhost`, a loopback address) are never listed. A
 * `*.` line is a wildcard the pod's egress proxy allows; an allowlist that takes exact names only
 * needs each name under it that a repository uses.
 */

/**
 * The images a Dockerfile builds FROM (stage names excluded), with the global `ARG`s it names
 * (`ARG BASE_REGISTRY=docker.io/library` before the first `FROM`) filled from `args`, else from
 * their defaults, as `docker build --build-arg` would.
 */
export function dockerfileBaseImages(
  text: string,
  args: Readonly<Record<string, string | undefined>> = {},
): string[] {
  const stages = new Set<string>();
  const globals = new Map<string, string>();
  const out: string[] = [];
  let seenFrom = false;
  for (const line of text.split("\n")) {
    const arg = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(\S*))?\s*$/i.exec(
      line.trim(),
    );
    if (arg && !seenFrom) {
      globals.set(arg[1]!, args[arg[1]!] ?? arg[2] ?? "");
      continue;
    }
    const m = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(
      line.trim(),
    );
    if (!m) continue;
    seenFrom = true;
    const ref = m[1]!.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_, a: string | undefined, b: string | undefined) => {
        const name = (a ?? b)!;
        const value = globals.get(name);
        if (value === undefined)
          throw new Error(
            `a FROM line names \`${name}\`, which no ARG before the first FROM declares`,
          );
        return value;
      },
    );
    // `scratch` is Docker's empty image, which no registry serves.
    if (ref !== "scratch" && !stages.has(ref) && !out.includes(ref))
      out.push(ref);
    if (m[2]) stages.add(m[2]);
  }
  return out;
}

/** Where the infrastructure binary fetches a provider plugin from, as `package.json` `pulumi` says. */
export interface ProviderPlugin {
  /** The engine's dependency (`@pulumi/cloudflare`). */
  name: string;
  /** Its `pulumi.pluginDownloadURL` (`github://api.github.com/<owner>/<repo>`), if it names one. */
  server?: string | undefined;
}

/** Pulumi's own plugin server: every provider plugin that names no server of its own comes from it. */
const PULUMI_PLUGIN_HOST = "get.pulumi.com";

/**
 * The engine's provider plugins, read from the packages it depends on; with a host, also its runtime's
 * (Docker and Command where the host's stages declare its containers, Kubernetes on a cluster), and
 * Docker and Command for a host on this machine (its images' stage; a kind cluster's binary and cluster
 * are Command resources).
 */
export function readProviderPlugins(spec?: HostSpec): ProviderPlugin[] {
  const local = spec !== undefined && machineProvider(spec).onThisMachine;
  const names = [
    ...new Set([
      ...PROVIDER_PACKAGES,
      ...(spec ? runtimeOf(spec).providerPackages(spec) : []),
      ...(local ? RUNTIME_PROVIDER_PACKAGES : []),
    ]),
  ];
  return names.map((name) => {
    const pkg = JSON.parse(
      fs.readFileSync(require.resolve(`${name}/package.json`), "utf8"),
    ) as { pulumi?: { pluginDownloadURL?: string } };
    return { name, server: pkg.pulumi?.pluginDownloadURL };
  });
}

/** A name that is this machine: never something to allow. */
function isThisMachine(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127\./.test(host) ||
    host === "::1"
  );
}

export interface EgressInput {
  spec: HostSpec;
  sources: ImageSources;
  /** The engine checkout's Dockerfiles, by path (the ones `machineImages` names), for an image built here. */
  dockerfiles: Readonly<Record<string, string>>;
  /** The fleet's repositories (`repos[].url`), when a fleet file was read. */
  repositories?: readonly string[] | undefined;
  /** The fleet discovers repositories from an organisation (`discover`). */
  discovers?: boolean | undefined;
  plugins: readonly ProviderPlugin[];
}

export interface EgressHost {
  host: string;
  /** Every reason the host is on the list, one line each. */
  why: string[];
}

/** The images a host pulls or builds, each with what it is for. */
function hostImageRefs(spec: HostSpec): { ref: string; why: string }[] {
  const out = [
    { ref: hostNetImage(spec), why: "the pods' image" },
    { ref: TRAEFIK_IMAGE_PINNED, why: "Traefik, the host's proxy" },
    ...ingressProvider(spec).images.map((ref) => ({
      ref,
      why: "the ingress",
    })),
    ...machineProvider(spec).images(spec),
    { ref: EGRESS_IMAGE, why: "a pod's egress proxy" },
    ...[REDIS_IMAGE, REDIS_REST_IMAGE, S3_IMAGE, S3_INIT_IMAGE].map((ref) => ({
      ref,
      why: "a pod service, when a repository asks for it",
    })),
  ];
  if (spec.gateway && !spec.gateway.remote)
    out.push({
      ref: `${hostGatewayImage(spec)}:${spec.gateway.imageTag}`,
      why: "the gateway",
    });
  return out;
}

/** The list, sorted by name. Pure: everything it reads is in `input`. */
export function egressHosts(input: EgressInput): EgressHost[] {
  const { spec, sources } = input;
  const hosts = new Map<string, Set<string>>();
  const add = (host: string, why: string): void => {
    const name = host.toLowerCase();
    if (isThisMachine(name)) return;
    const set = hosts.get(name) ?? new Set<string>();
    set.add(why);
    hosts.set(name, set);
  };
  /** A download's host, and the hosts the pin file says it redirects to. */
  const addUrl = (url: string, why: string): void => {
    const host = new URL(url).hostname;
    add(host, why);
    for (const [to, how] of Object.entries(sources.redirects[host] ?? {}))
      add(to, `${why}: ${how}`);
  };
  const addRegistry = (ref: string, why: string): void => {
    const registry = registryHost(ref);
    const served = sources.registries[registry];
    if (!served) {
      add(registry, `the registry of ${ref} (${why})`);
      return;
    }
    for (const [host, how] of Object.entries(served))
      add(host, `${how} of ${ref} (${why})`);
  };

  // The images: built on this machine from the engine's Dockerfiles, or pulled.
  const built = new Map(machineImages(spec).map((i) => [i.ref, i.dockerfile]));
  for (const { ref, why } of hostImageRefs(spec)) {
    const dockerfile = built.get(ref);
    if (dockerfile === undefined) {
      if (!isMachineImage(ref)) addRegistry(ref, why);
      continue;
    }
    const text = input.dockerfiles[dockerfile];
    if (text === undefined)
      throw new Error(`${dockerfile} was not read (it builds ${ref})`);
    for (const base of dockerfileBaseImages(text, machineBuildArgs(spec)))
      addRegistry(base, `${dockerfile}, which builds ${why}`);
  }
  if (built.size > 0)
    for (const { url, why } of sourceUrls(sources))
      addUrl(url, `${IMAGE_SOURCES_FILE}: ${why}`);
  // An image pulled from a registry runs only once its signature is checked on the host, by the
  // pinned cosign image, against Sigstore's trusted root.
  const signed = [hostNetImage(spec)];
  if (spec.gateway && !spec.gateway.remote)
    signed.push(`${hostGatewayImage(spec)}:${spec.gateway.imageTag}`);
  if (signed.some((ref) => !isMachineImage(ref))) {
    addRegistry(COSIGN_IMAGE, "the signature check of the host's images");
    for (const [host, why] of Object.entries(SIGNATURE_EGRESS_HOSTS))
      add(host, why);
  }

  // What the machine's provider fetches on this machine (the kind binary of a kind host).
  for (const { url, why } of machineProvider(spec).downloads(spec))
    addUrl(url, why);

  // The repositories of the fleet.
  for (const url of input.repositories ?? []) {
    const id = normaliseRepoUrl(url);
    if (!id) continue;
    add(new URL(id.url).hostname, `the pods clone ${id.slug}`);
    add(
      "api.github.com",
      `the engine reads ${id.slug}'s dev-container file through GitHub's API`,
    );
  }
  if (input.discovers)
    add(
      "api.github.com",
      "the fleet discovers repositories through GitHub's API",
    );

  // The gateway.
  if (spec.gateway) {
    add(spec.gateway.host, "the gateway, which pods and people reach");
    if (!spec.gateway.remote)
      for (const [host, why] of Object.entries(sources.runtime.gateway))
        add(host, `the gateway: ${why}`);
    if (spec.gateway.tools) {
      add(spec.gateway.tools.host, "the tools server, which people reach");
      add(
        spec.gateway.tools.image.split("/")[0]!,
        "the registry of the tools server's image",
      );
      add(
        "catalog.executor.sh",
        "the list of apps a person can add in the tools server (besides the services they connect there)",
      );
      for (const [host, why] of Object.entries(sources.runtime.tools))
        add(host, `the tools server: ${why}`);
    }
  }

  // The pods.
  for (const host of EGRESS_BASELINE_ALLOW)
    add(host, "a pod's egress proxy lets it through by default");
  for (const host of expandEgressAllow(spec.egress?.allow ?? []))
    add(
      host,
      "the host spec's `egress.allow` lets every pod's egress proxy through to it",
    );
  for (const [host, why] of Object.entries(sources.runtime.base))
    add(host, `a pod: ${why}`);

  // The seams: the ingress, the private network, and what the converge installs on a server.
  for (const [host, why] of Object.entries(ingressProvider(spec).reaches(spec)))
    add(host, `the ingress: ${why}`);
  for (const [host, why] of Object.entries(accessProvider(spec).reaches))
    add(host, `the private network: ${why}`);
  if (machineProvider(spec).ownsMachine)
    for (const { url, why } of serverSourceUrls(sources))
      addUrl(url, `${IMAGE_SOURCES_FILE}: ${why}`);
  for (const { url, why } of runtimeOf(spec).downloads)
    addUrl(url, `the runtime: ${why}`);

  // The engine itself.
  for (const plugin of input.plugins) {
    const why = `the engine: the provider plugin of ${plugin.name}`;
    if (plugin.server)
      addUrl(plugin.server.replace(/^github:\/\//, "https://"), why);
    else add(PULUMI_PLUGIN_HOST, why);
  }

  return [...hosts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([host, why]) => ({ host, why: [...why].sort() }));
}

/** The fleet's part of the input. */
export function fleetRepositories(fleet: Fleet): {
  repositories: string[];
  discovers: boolean;
} {
  return {
    repositories: fleet.repos.map((r) => r.url),
    discovers: (fleet.discover?.length ?? 0) > 0,
  };
}

/** The Dockerfiles `egressHosts` reads for a host, from the engine checkout. */
export function readDockerfiles(
  spec: HostSpec,
  root: string = replicaRoot(),
): Record<string, string> {
  return Object.fromEntries(
    machineImages(spec).map((i) => [
      i.dockerfile,
      fs.readFileSync(path.join(root, i.dockerfile), "utf8"),
    ]),
  );
}
