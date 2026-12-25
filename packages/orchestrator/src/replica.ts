import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";

/**
 * WHO THIS REPLICA IS: the one place the engine, the reusable workflows'
 * documentation, the images and the release know the repository they ship
 * from, the registry namespace their images are pushed to and the URLs the
 * published schemas and docs live at.
 *
 * `replica.json` at the repository root is DATA. A fork or a mirror edits
 * that file and nothing else; no other product file names an organisation
 * (the owner-literals test holds it). It is read with `fs`, not imported, so
 * the package keeps its `rootDir` and an adopter's `FACTORY_ROOT` checkout
 * brings its own copy.
 */
const Replica = z
  .object({
    /** `owner/name` of the repository the engine, the workflows and the actions are checked out from. */
    engineRepository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    /** Registry plus namespace the images are pushed to, no trailing slash (`ghcr.io/acme`). */
    imageNamespace: z.string().regex(/^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/),
    baseImage: z.string().regex(/^[a-z0-9._-]+$/),
    /** The major the base image's float tag follows (`1` -> `:1`). */
    baseImageFloat: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/),
    gatewayImage: z.string().regex(/^[a-z0-9._-]+$/),
    docsUrl: z.string().url(),
    /** Where `$id`s of the published JSON schemas live, no trailing slash. */
    schemaBase: z.string().url(),
    /** The gateway origin the app's Pages worker uses when `API_ORIGIN` is unset and its host is not `app.<zone>` (stamped in at publish: `deploy.yml`). */
    defaultApiOrigin: z.string().url(),
    /**
     * The display name of the organisation that publishes this copy, for the title of the public
     * copy (`HQ by <name>`). The release reads it, and a copy's own file carries it for the landing page
     * (apps/hqrepo), which signs the page with it.
     */
    ownerName: z.string().min(1).optional(),
    /**
     * What the web app is called and how it looks. `id` names the brand pack (a folder of
     * `apps/client/brands/`: name, theme, icons) a build wears, and every copy declares it. The rest is
     * the SOURCE's own: the names the project goes by in what a person reads (the product name every
     * page uses, the npm name of the root package, the repository's own name and the line the app's
     * manifest carries). One name per thing; a page that spells one differently is a bug (the brand
     * test holds it). A copy's own file carries the id alone.
     */
    brand: z
      .object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
        name: z.string().min(1).optional(),
        package: z
          .string()
          .regex(/^[a-z0-9][a-z0-9._-]*$/)
          .optional(),
        repository: z
          .string()
          .regex(/^[\w.-]+$/)
          .optional(),
        appDescription: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /**
     * Folders of repository standards this copy ships beside the engine's own, each
     * relative to the repository root (`packages/common/standards`): `orchestrator standard` and
     * `init --profile` find a standard there first. Default: none, the engine's set alone.
     */
    standardSets: z
      .array(
        z
          .string()
          .min(1)
          .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), {
            message: "a folder under the repository root, with no `..`",
          }),
      )
      .default([]),
  })
  .strict();

export type ReplicaInfo = z.infer<typeof Replica>;

/** The repository root holding `replica.json` (this file is `packages/orchestrator/src/`). */
export function replicaRoot(): string {
  return path.resolve(__dirname, "..", "..", "..");
}

function replicaPath(): string {
  return path.join(replicaRoot(), "replica.json");
}

function readReplica(file = replicaPath()): ReplicaInfo {
  const parsed = Replica.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (!parsed.success)
    throw new Error(
      `${file} is not a valid replica file: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    );
  return parsed.data;
}

export const REPLICA: ReplicaInfo = readReplica();

/**
 * The address of one page of the docs, by its file name without `.md`. A docs site serves a page at
 * `<docsUrl><page>/`; a copy whose docs are read on GitHub (`.../blob/main/docs/`) serves the file itself.
 */
export function docsPage(page: string, docsUrl = REPLICA.docsUrl): string {
  return docsUrl.includes("/blob/")
    ? `${docsUrl}${page}.md`
    : `${docsUrl}${page}/`;
}

/** `ghcr.io/<ns>/factory-base:<float>`: what a member and a pod's `net` run unless told otherwise. */
export const BASE_IMAGE_REF = `${REPLICA.imageNamespace}/${REPLICA.baseImage}:${REPLICA.baseImageFloat}`;

/** `ghcr.io/<ns>/factory-gateway`: the gateway image repository (the tag is the host spec's `gateway.imageTag`). */
export const GATEWAY_IMAGE_REPOSITORY = `${REPLICA.imageNamespace}/${REPLICA.gatewayImage}`;

/**
 * The image names a host pulls, from the namespace of ITS OWN registry
 * (`image.namespace` of the host spec). Each HQ builds its images and pushes
 * them to its own namespace; the replica's namespace is only the default
 * a host falls back to for one release (`hostReliesOnReplicaNamespace`
 * says when that happens, and `doctor` warns).
 */
interface HostImageInput {
  image?:
    | {
        namespace?: string | undefined;
        netImage?: string | undefined;
        signedBy?: string | undefined;
      }
    | undefined;
  gateway?: { image?: string | undefined } | undefined;
}

/** `<namespace>/factory-base:<float>` for a namespace (default: the replica's). */
export function baseImageRef(namespace?: string): string {
  return `${namespace ?? REPLICA.imageNamespace}/${REPLICA.baseImage}:${REPLICA.baseImageFloat}`;
}

/** `<namespace>/factory-gateway` for a namespace (default: the replica's). */
export function gatewayImageRepository(namespace?: string): string {
  return `${namespace ?? REPLICA.imageNamespace}/${REPLICA.gatewayImage}`;
}

/** The image a host's pods run as `net`: `image.netImage`, else its namespace's base image float. */
export function hostNetImage(spec: HostImageInput): string {
  return spec.image?.netImage ?? baseImageRef(spec.image?.namespace);
}

/** The gateway image repository (no tag) of a host: `gateway.image`, else its namespace's. */
export function hostGatewayImage(spec: HostImageInput): string {
  return spec.gateway?.image ?? gatewayImageRepository(spec.image?.namespace);
}

/**
 * The branch of the engine's own repository that signs the replica's images: the engine has ONE trunk
 * (`main`; nobody works on a second long-lived branch), and its `images.yml` runs from it alone.
 */
const REPLICA_SIGNED_BRANCH = "main";

/** `owner/name@branch` of the replica's own pipeline: what signs the images of the replica's namespace. */
export const REPLICA_IMAGE_SIGNER = `${REPLICA.engineRepository}@${REPLICA_SIGNED_BRANCH}`;

/**
 * Does this host name a registry image of its own (a namespace, a net image or a gateway image that is
 * not built on the machine)? Such a host says who signs it (`image.signedBy`): the schema refuses one
 * that does not, so the replica's signer is never assumed for an image the owner chose.
 */
function hostNamesRegistryImage(spec: HostImageInput): boolean {
  const named = [
    spec.image?.namespace,
    spec.image?.netImage,
    spec.gateway?.image,
  ];
  return named.some((r) => r !== undefined && !r.startsWith("localhost/"));
}

/**
 * Who signs the images this host pulls from a registry, as `owner/name@branch`: `image.signedBy`, or,
 * for a host that names no registry image of its own (so it pulls the replica's), the replica's own
 * pipeline. A host that names a registry image has a signer (the schema refuses it otherwise), so
 * the replica's is never the answer for it.
 */
export function hostImageSigner(spec: HostImageInput): string {
  if (spec.image?.signedBy !== undefined) return spec.image.signedBy;
  if (hostNamesRegistryImage(spec))
    throw new Error(
      "this host names a registry image and no `image.signedBy`: it says who signs the images it runs",
    );
  return REPLICA_IMAGE_SIGNER;
}

/**
 * Does this host take an image from the replica's namespace only because
 * it names none of its own? True when `image.namespace` is absent and an image
 * it pulls (the net image always, the gateway's when it has a gateway) is not
 * named in full either.
 */
export function hostReliesOnReplicaNamespace(spec: HostImageInput): boolean {
  if (spec.image?.namespace !== undefined) return false;
  return (
    spec.image?.netImage === undefined ||
    (spec.gateway !== undefined && spec.gateway.image === undefined)
  );
}

/** The published schema's `$id` for `name` (`factory-fleet.v1.json`). */
export const schemaId = (name: string): string =>
  `${REPLICA.schemaBase}/${name}`;

/** A regex source matching the engine repository's path in a `uses:` line, case-insensitively used (GitHub repository names are). */
export const ENGINE_REPOSITORY_PATTERN = REPLICA.engineRepository.replace(
  /[.*+?^${}()|[\]\\]/g,
  "\\$&",
);
