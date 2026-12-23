import {
  featureNames,
  readImageSources,
  sourceUrls,
} from "../../egress/sources.js";
import { expandEgressAllow } from "../../pod/egress.js";
import { REDIS_IMAGE, REDIS_REST_IMAGE, S3_IMAGE } from "../../pod/build.js";
import { registryHost } from "../../schema/safe.js";
import type { InPlaceModel } from "./model.js";

/**
 * What a cloud sandbox's network has to allow for this fleet, and the credentials the platform has to
 * hold: what `sandbox setup` prints for a platform, so the list is made once from the fleet and applied
 * to the environment, not found one refused request at a time.
 */

/** The package archives of a sandbox (the platforms' images are Ubuntu; a Debian one is in the Features' own pins). */
const ARCHIVE_HOSTS = ["archive.ubuntu.com", "security.ubuntu.com"];

export interface SandboxHost {
  host: string;
  /** Every reason the host is on the list. */
  why: string[];
}

export function sandboxHosts(
  model: InPlaceModel,
  /** The engine checkout the Features' pins are read from. */
  root: string,
): SandboxHost[] {
  const hosts = new Map<string, Set<string>>();
  const add = (host: string, why: string): void => {
    const name = host.toLowerCase();
    if (name === "localhost" || name.startsWith("127.")) return;
    hosts.set(name, (hosts.get(name) ?? new Set()).add(why));
  };
  const known = new Set(featureNames(root));
  const sources = readImageSources(
    root,
    model.steps.map((s) => s.name).filter((n) => known.has(n)),
  );
  const addUrl = (url: string, why: string): void => {
    const host = new URL(url).hostname;
    add(host, why);
    for (const [to, how] of Object.entries(sources.redirects[host] ?? {}))
      add(to, `${why}: ${how}`);
  };

  for (const host of ARCHIVE_HOSTS)
    add(host, "apt-get: the sandbox's package archive");
  for (const { url, why } of sourceUrls(sources)) addUrl(url, why);

  // The images of the services, from their registries (a refused one leaves the service to its native run).
  const images = [
    ...(model.redis ? [REDIS_IMAGE] : []),
    ...(model.redis?.restShim ? [REDIS_REST_IMAGE] : []),
    ...(model.s3 ? [S3_IMAGE] : []),
  ];
  for (const ref of images)
    for (const host of Object.keys(sources.registries[registryHost(ref)] ?? {}))
      add(host, `the image ${ref.split("@")[0]}`);
  if (model.s3)
    addUrl(
      "https://github.com/versity/versitygw/releases",
      "the object store's release binary, where no image is pulled",
    );

  // What the repositories themselves reach: their egress list and the hosts of their credentials.
  for (const r of model.repos) {
    for (const host of expandEgressAllow(r.egressAllow ?? []))
      add(host, `${r.name}: its egress.proxy.allow`);
    for (const s of r.swapped ?? [])
      for (const host of s.hosts) add(host, `${r.name}: ${s.name}`);
  }

  return [...hosts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([host, why]) => ({ host, why: [...why].sort() }));
}

/** The network secrets to save on the environment: one per host of each credential. */
export function sandboxSecrets(
  model: InPlaceModel,
): { repo: string; name: string; hosts: string[]; headers: string[] }[] {
  return model.repos.flatMap((r) =>
    (r.swapped ?? []).map((s) => ({
      repo: r.name,
      name: s.name,
      hosts: [...s.hosts],
      headers: [...s.headers],
    })),
  );
}
