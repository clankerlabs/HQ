import * as fs from "node:fs";
import * as path from "node:path";
import { gitRead, remoteSlug, type GitRead } from "../fleet/hq.ts";
import { REPLICA, hostImageSigner, hostNetImage } from "../replica/replica.ts";
import { parseImageSigner } from "../schema/refs.ts";
import { isMachineImage } from "../schema/safe.ts";
import type { HostSpec } from "../schema/host.ts";

/**
 * WHOSE IMAGES A NEW HOST RUNS. The project publishes none: the HQ that sets the host up builds them, in its
 * own repository's `Images` workflow, into its owner's registry. So a new host file names the HQ's own
 * GitHub repository, read from its `origin`; the engine's repository is never the answer for anybody
 * else's HQ, because a host that names it waits for images its owner cannot pull.
 */
export interface HqImages {
  /** `ghcr.io/<owner>`: where the workflow pushes. */
  namespace: string;
  /** `owner/name@main`: whose workflow signs them. */
  signer: string;
}

/** The nearest folder of `dir` that exists: `.hq/` is not there before the first file is written. */
function existing(dir: string): string {
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  return at;
}

/** A remote on GitHub, or behind a sandbox's git proxy on this machine; another forge has no such registry. */
const ON_GITHUB =
  /^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?(?:github\.com|localhost|127\.0\.0\.1)[:/]/i;

/** The GitHub repository the checkout at `dir` pushes to, as `owner/name`. */
function origin(dir: string, git: GitRead): string | undefined {
  const url = git(["-C", existing(dir), "remote", "get-url", "origin"]);
  return (url && ON_GITHUB.test(url) ? remoteSlug(url) : null) ?? undefined;
}

const isEngine = (repository: string | undefined): boolean =>
  repository?.toLowerCase() === REPLICA.engineRepository.toLowerCase();

/** The images of the HQ at `dir`, when it has a GitHub repository of its own (a clone of the engine's is not one). */
export function hqImages(
  dir: string,
  git: GitRead = gitRead,
): HqImages | undefined {
  const own = origin(dir, git);
  if (!own || isEngine(own)) return undefined;
  return {
    namespace: `ghcr.io/${own.split("/")[0]!.toLowerCase()}`,
    signer: `${own}@main`,
  };
}

/** What a person does about the images before `host up`; undefined for a host that builds its own. */
export function imagesStep(
  spec: HostSpec,
  dir: string,
  git: GitRead = gitRead,
): string | undefined {
  if (isMachineImage(hostNetImage(spec))) return undefined;
  const { repository } = parseImageSigner(hostImageSigner(spec))!;
  return isEngine(repository) && !isEngine(origin(dir, git))
    ? `before \`hq host up\`, build this host's images: the project publishes none, and hosts/${spec.id}.yml names the engine's own repository. Push this HQ to a GitHub repository of yours, run its \`Images\` workflow once, then set \`image.namespace\` (\`ghcr.io/<owner>\`) and \`image.signedBy\` (\`<owner>/<repository>@main\`) in that file; \`hq init host\` writes both by itself once \`origin\` is that repository`
    : `before \`hq host up\`, build this host's images once: run the \`Images\` workflow of ${repository} on its default branch (https://github.com/${repository}/actions/workflows/images.yml)`;
}
