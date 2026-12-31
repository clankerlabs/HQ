import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
// The engine's own pin file, inlined where the engine is bundled (the infrastructure program runs from
// a work folder, away from the checkout), so the host scripts that read it need no file at run time.
import ENGINE_PIN_FILE from "../../../../images/sources.json" with { type: "json" };

/**
 * The pin files: EVERY URL the engine's builds and host scripts download from, each with its checksum
 * or its signing key's fingerprint. Two kinds of file, by whose download it is:
 *
 *   - `images/sources.json`, the base image's and the host's: `tools` (the hosts the base image's own
 *     package managers reach), and the server's (`server`): what the engine's own scripts install on
 *     a server it owns (Docker and Tailscale from their apt repositories, `host/apt-sources.ts`, and
 *     sysbox, `host/converge.ts`);
 *   - `images/features/src/<id>/sources.json`, each Dev Container Feature's: what its install.sh
 *     reads with `jq` while the image builds (`files`, `apt`, `tools`). A Feature is published as
 *     its folder, so the pins it needs travel inside it.
 *
 * `readImageSources` joins them, for the whole default image or for the Features a pod asks for. Beside
 * them, the hosts each download, registry and running program reaches (`redirects`, `registries`,
 * `runtime`), which `hq egress hosts` (egress/hosts.ts) lists. Nothing else names a download:
 * `tests/image-sources.test.ts` refuses a URL in a Dockerfile, an image script, a Feature or a host
 * script that these files do not hold.
 */

const ARCHES = ["amd64", "arm64"] as const;

const Asset = z
  .object({
    url: z.string().url(),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    sha512: z
      .string()
      .regex(/^[0-9a-f]{128}$/)
      .optional(),
  })
  .strict()
  .refine((a) => (a.sha256 === undefined) !== (a.sha512 === undefined), {
    message: "an asset carries exactly one checksum, sha256 or sha512",
  });

const File = z
  .object({
    version: z.string().min(1),
    amd64: Asset.optional(),
    arm64: Asset.optional(),
  })
  .strict()
  .refine((f) => ARCHES.some((a) => f[a] !== undefined), {
    message: "a file names an asset for at least one architecture",
  });

/**
 * A download of an image build: both architectures, always. The images are published for linux/amd64
 * and linux/arm64 from one Dockerfile, so a pin with one architecture is a build that fails on the other.
 */
const ImageFile = z
  .object({
    version: z.string().min(1),
    amd64: Asset,
    arm64: Asset,
  })
  .strict();

/** An apt repository: its signing key, that key's primary fingerprint, and the source line (`URL suite component`). */
const AptRepository = z
  .object({
    key: z.string().url(),
    fingerprint: z.string().regex(/^[0-9A-F]{40}$/),
    source: z.string().regex(/^https:\/\/\S+ \S+ \S+$/),
  })
  .strict();

/** Host name → why, a map so the file stays one shape whatever its tooling prints. */
const Reasons = z.record(z.string(), z.string().min(1));

/** What a Feature downloads: both architectures, always (the same rule as an image's). */
const FeaturePinsSchema = z
  .object({
    files: z.record(z.string(), ImageFile).default({}),
    apt: z.record(z.string(), AptRepository).default({}),
    tools: Reasons.default({}),
  })
  .strict();

export type FeaturePins = z.infer<typeof FeaturePinsSchema>;

/** The pin file of the base image and the host (`images/sources.json`): no Feature's download is in it. */
const ImageSourcesFileSchema = z
  .object({
    tools: Reasons,
    server: z
      .object({
        apt: z
          .object({ docker: AptRepository, tailscale: AptRepository })
          .strict(),
        files: z.object({ sysbox: File }).strict(),
      })
      .strict(),
    redirects: z.record(z.string(), Reasons),
    registries: z.record(z.string(), Reasons),
    runtime: z
      .object({
        base: Reasons,
        gateway: Reasons,
        tools: Reasons,
        /** Pages the gateway sends a person's browser to: no host reaches one. */
        pages: Reasons,
      })
      .strict(),
  })
  .strict();

/** The joined pins: the base file's and the Features' (`files`, `apt` and `tools` are the union). */
export type ImageSources = z.infer<typeof ImageSourcesFileSchema> &
  Pick<FeaturePins, "files" | "apt">;
type AptRepository = z.infer<typeof AptRepository>;

/** Where the pin file lives in the engine's checkout. */
export const IMAGE_SOURCES_FILE = path.join("images", "sources.json");

/** Where the Features live in the engine's checkout (`images/features/src/<id>/`). */
export const FEATURES_SRC = path.join("images", "features", "src");

/** What a Feature's pin file is called, beside its install.sh. */
const FEATURE_PINS_FILE = "sources.json";

function parseIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

function parseImageSources(raw: unknown, file: string): ImageSources {
  const parsed = ImageSourcesFileSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `${file} is not a valid pin file: ${parseIssues(parsed.error)}`,
    );
  return { ...parsed.data, files: {}, apt: {} };
}

/** The names of the Features of a checkout at `root`: the folders of `images/features/src`. */
export function featureNames(root: string): string[] {
  const dir = path.join(root, FEATURES_SRC);
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** One Feature's pins, read from its folder. */
export function readFeaturePins(root: string, name: string): FeaturePins {
  const file = path.join(root, FEATURES_SRC, name, FEATURE_PINS_FILE);
  const parsed = FeaturePinsSchema.safeParse(
    JSON.parse(fs.readFileSync(file, "utf8")),
  );
  if (!parsed.success)
    throw new Error(
      `${file} is not a valid pin file: ${parseIssues(parsed.error)}`,
    );
  return parsed.data;
}

/**
 * The pins of a checkout at `root`: the base file's, joined with those of the named Features (every
 * Feature of the checkout when none are named: the default image installs them all). A name the
 * checkout has no Feature for is an error, and so is a download two Features pin differently.
 */
export function readImageSources(
  root: string,
  features?: readonly string[],
): ImageSources {
  const file = path.join(root, IMAGE_SOURCES_FILE);
  const base = parseImageSources(
    JSON.parse(fs.readFileSync(file, "utf8")),
    file,
  );
  const have = featureNames(root);
  const wanted = features ?? have;
  const out: ImageSources = {
    ...base,
    files: {},
    apt: {},
    tools: { ...base.tools },
  };
  for (const name of wanted) {
    if (!have.includes(name))
      throw new Error(
        `there is no Feature "${name}" in ${FEATURES_SRC} (it has: ${have.join(", ")})`,
      );
    const pins = readFeaturePins(root, name);
    for (const [key, value] of Object.entries(pins.files)) {
      if (out.files[key] !== undefined)
        throw new Error(
          `Feature ${name} pins "${key}", which another Feature pins too`,
        );
      out.files[key] = value;
    }
    for (const [key, value] of Object.entries(pins.apt)) {
      if (out.apt[key] !== undefined)
        throw new Error(
          `Feature ${name} pins the apt repository "${key}", which another Feature pins too`,
        );
      out.apt[key] = value;
    }
    for (const [url, why] of Object.entries(pins.tools))
      if (out.tools[url] === undefined) out.tools[url] = why;
  }
  return out;
}

/**
 * The engine's own pin file, as it was built with (what the scripts it writes on a server read): the
 * base file alone, whose `server` part is all those scripts use.
 */
export const ENGINE_SOURCES: ImageSources = parseImageSources(
  ENGINE_PIN_FILE,
  IMAGE_SOURCES_FILE,
);

type Download = { url: string; why: string };

function fileUrls(files: Record<string, z.infer<typeof File>>): Download[] {
  const out: Download[] = [];
  for (const [name, file] of Object.entries(files))
    for (const arch of ARCHES) {
      const asset = file[arch];
      if (asset)
        out.push({ url: asset.url, why: `${name} ${file.version} (${arch})` });
    }
  return out;
}

function aptUrls(apt: Record<string, AptRepository>): Download[] {
  return Object.entries(apt).flatMap(([name, repo]) => [
    { url: repo.key, why: `${name}'s apt key` },
    { url: repo.source.split(" ")[0]!, why: `${name}'s apt repository` },
  ]);
}

/** Every download URL a build of the images makes, with what it is. */
export function sourceUrls(sources: ImageSources): Download[] {
  return [
    ...fileUrls(sources.files),
    ...aptUrls(sources.apt),
    ...Object.entries(sources.tools).map(([url, why]) => ({ url, why })),
  ];
}

/** Every download URL the engine's scripts make on a server it owns, with what it is. */
export function serverSourceUrls(sources: ImageSources): Download[] {
  return [
    ...aptUrls(sources.server.apt).map((d) => ({
      ...d,
      why: `the server's ${d.why}`,
    })),
    ...fileUrls(sources.server.files).map((d) => ({
      ...d,
      why: `${d.why}, only with \`host converge --sysbox\``,
    })),
  ];
}
