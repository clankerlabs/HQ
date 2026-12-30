import type { Access } from "../schema/access.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import type { HostRequirements } from "../schema/host-requirements.js";
import type { ImageBuild } from "../devcontainer/ordinary.js";
import { readDevcontainer } from "../devcontainer/read.js";
import type { RepoFiles } from "../devcontainer/compose.js";
import { parseJsonc } from "../devcontainer/jsonc.js";
import { pickCustomizations } from "../schema/customizations.js";
import { FLEET_FILE } from "./fleet-file.js";

/**
 * The SEAM between the fleet reader (`read.ts`) and the
 * devcontainer.json reader (`src/devcontainer/read.ts`). The fleet
 * reader fetches each repo's file as TEXT and hands it here with what the
 * file cannot carry — the fleet entry's `access` block, the repo's url and
 * the fleet's host ref — and gets back the resolved manifest the container
 * engine consumes, or the errors.
 *
 * `hostRef` is what the resolved manifest records as `host.ref` (a required
 * string in the frozen contract, informational once the fleet has resolved
 * the host itself). A fleet whose host is INLINE has no ref string; the
 * fleet file — `./factory.yml`, the only file by that name — is then
 * named, since that is where the spec lives.
 */
interface DevcontainerParseInput {
  /** The raw file (JSONC — the spec allows comments). */
  text: string;
  /** `owner/name`, for messages. */
  slug: string;
  /** The commit the text was read at. */
  sha: string;
  /** Repo-relative path the text was read from. */
  path: string;
  /** The fleet entry's `access` block (who may hold a container; the repo cannot say). */
  access?: Access | undefined;
  /** The fleet entry's clone URL (`https://github.com/owner/name`). */
  url?: string | undefined;
  /** The fleet's `host:` when it is a ref string. */
  hostRef?: string | undefined;
  /** The compose files it names, with what they read (`devcontainer/compose.ts`), by their path in the repository. */
  files?: RepoFiles | undefined;
  /** The host's `image.namespace` (where the image of a file that has to be built is found). */
  imageNamespace?: string | undefined;
}

const INLINE_HOST_REF = `./${FLEET_FILE}`;

export type DevcontainerParseResult =
  /** The resolved manifest the container engine consumes. */
  | {
      status: "resolved";
      manifest: ResolvedManifest;
      warnings: string[];
      hostRequirements?: HostRequirements | undefined;
      /** Set when the image is one `hq devcontainer build` makes. */
      builds?: ImageBuild | undefined;
    }
  /** The file was read but does not resolve; every message names the repo. */
  | { status: "invalid"; errors: string[]; warnings: string[] };

export type ParseDevcontainer = (
  input: DevcontainerParseInput,
) => DevcontainerParseResult;

/**
 * What a dev-container file DECLARES under `customizations.orchestrator.hostnames`
 * — as written, before the reader fills the defaults. A resolved manifest
 * cannot tell a declared `{user}-{repo}.{zone}` from the default one, and in
 * a POD fleet the difference matters: an absent block takes the
 * pod's templates, a declared block that differs from them is refused by
 * `validate` (the member's own names would never be routed). `undefined`
 * when the text does not parse or declares nothing.
 */
export function declaredHostnames(
  text: string,
): { default?: string; port?: string; zone?: string } | undefined {
  let raw: unknown;
  try {
    raw = parseJsonc(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const block = pickCustomizations(
    (raw as { customizations?: Record<string, unknown> }).customizations,
  )?.value;
  if (typeof block !== "object" || block === null) return undefined;
  const h = (block as { hostnames?: unknown }).hostnames;
  if (typeof h !== "object" || h === null) return undefined;
  const out: { default?: string; port?: string; zone?: string } = {};
  for (const k of ["default", "port", "zone"] as const) {
    const v = (h as Record<string, unknown>)[k];
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export const parseDevcontainer: ParseDevcontainer = (input) => {
  const r = readDevcontainer(input.text, {
    label: `${input.slug}@${input.sha.slice(0, 12)}:${input.path}`,
    hostRef: input.hostRef ?? INLINE_HOST_REF,
    ...(input.access ? { access: input.access } : {}),
    ...(input.url ? { repo: { url: input.url } } : {}),
    path: input.path,
    files: input.files,
    imageNamespace: input.imageNamespace,
  });
  if (!r.ok)
    return { status: "invalid", errors: r.errors, warnings: r.warnings };
  return {
    status: "resolved",
    manifest: r.manifest,
    warnings: r.warnings,
    ...(r.hostRequirements ? { hostRequirements: r.hostRequirements } : {}),
    ...(r.builds ? { builds: r.builds } : {}),
  };
};
