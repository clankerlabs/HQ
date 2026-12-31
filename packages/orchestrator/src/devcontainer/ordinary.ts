import { isObject } from "@clankerlabs/common/core/values";
import { REPLICA } from "../replica/replica.ts";
import { parseFeatures } from "../features/catalog.ts";
import { CUSTOMIZATIONS_KEY } from "../schema/customizations.ts";
import { isMachineImage } from "../schema/safe.ts";
import { repositoryFromRemote } from "../replicator/targets.ts";

/**
 * AN ORDINARY DEV-CONTAINER FILE: one written for an editor, by someone who had never heard of HQ. The reader
 * (`read.ts`) takes it as it is. Two things happen to it here, both pure:
 *
 *   - `readOrdinary` turns what the standard lets a file leave open or say about the machine of whoever opens
 *     it (`${localEnv:…}`, a port with no label, a user of its own) into what a pod can act on, and says each
 *     thing it leaves out;
 *   - `imageBuildReasons` says whether the file's image is still to be BUILT for a pod: it has a Dockerfile,
 *     Features of others, another user, or an image nobody put HQ's own files in. `hq devcontainer build`
 *     builds it (`build.ts`) and publishes it under `devImageRef`, which is the image the pod runs.
 */

/** An image `hq devcontainer build` makes; a file whose image runs as it is has none. */
export interface ImageBuild {
  /** Why it is built, for a person. */
  reasons: string[];
  /** The name it is published under, and the pod runs. */
  ref: string;
}

/** HQ's own two images, whoever's registry they are in: the default one and the slim one. */
const HQ_IMAGE = new RegExp(
  `(?:^|/)(?:${REPLICA.baseImage}|factory-slim)(?=[:@]|$)`,
);

/** The port a file that names none is given, so its container has a name to answer on. */
const DEFAULT_PORT = 3000;

const isPort = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;

/** The container's side of an `appPort` entry (`3000`, `"3000"`, `"8080:3000"`). */
function containerPort(entry: unknown): unknown {
  return typeof entry === "string" && /^(?:[\d.]+:)*\d+$/.test(entry)
    ? Number(entry.split(":").at(-1))
    : entry;
}

/** A label as a name a hostname can hold: `Web App (HTTP)` is `web-app-http`. */
function portName(label: unknown, port: number): string {
  const slug =
    typeof label === "string"
      ? label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 40)
          .replace(/-+$/, "")
      : "";
  return slug || `port-${port}`;
}

function readPorts(
  raw: Record<string, unknown>,
  warnings: string[],
): Record<string, unknown> {
  const declared = raw.forwardPorts ?? raw.appPort ?? [];
  const entries = (Array.isArray(declared) ? declared : [declared]).map(
    containerPort,
  );
  const ports = [...new Set(entries.filter(isPort))];
  const others = entries.filter((e) => !isPort(e));
  if (others.length)
    warnings.push(
      `\`forwardPorts\`: ${others.map((o) => `\`${String(o)}\``).join(", ")} is not a port of the container itself, so it is not routed (the \`service:port\` form names another container)`,
    );
  const assumed = ports.length === 0;
  if (assumed) {
    ports.push(DEFAULT_PORT);
    warnings.push(
      `the file forwards no port, so the container's name answers for port ${DEFAULT_PORT}: list the port your app serves under \`forwardPorts\``,
    );
  }
  const attributes = isObject(raw.portsAttributes) ? raw.portsAttributes : {};
  const taken = new Set<string>();
  const named = ports.map((port): [string, Record<string, unknown>] => {
    const own = attributes[String(port)];
    const given = isObject(own) ? own : {};
    let label = portName(given.label, port);
    if (taken.has(label)) label = `${label}-${port}`;
    taken.add(label);
    return [String(port), { ...given, label }];
  });
  return {
    forwardPorts: ports,
    ...(assumed ? { assumed } : {}),
    portsAttributes: { ...attributes, ...Object.fromEntries(named) },
  };
}

/** `${localEnv:NAME:default}` is its default; a value that needs the opener's machine, or the image's own environment, is left out and said. */
function readEnv(
  block: "containerEnv" | "remoteEnv",
  env: Record<string, unknown>,
  built: boolean,
  warnings: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === null) continue; // the standard's "unset this one"
    if (typeof value !== "string") {
      out[name] = value;
      continue;
    }
    // Made from the image's own environment: the build writes it into the image (`imageEnv`, build.ts).
    if (
      built &&
      value.includes("${containerEnv:") &&
      !/\$\{(?:localEnv|env):/.test(value)
    )
      continue;
    const read = value.replace(
      /\$\{(?:localEnv|env|containerEnv):[^:}]*:([^}]*)\}/g,
      (_, fallback: string) => fallback,
    );
    if (/\$\{(?:localEnv|env):/.test(read))
      warnings.push(
        `\`${block}.${name}\` is not set: it reads the machine of whoever opens the file (\`\${localEnv:…}\`), and nobody opens a pod from their own. Write the value, or deliver it by name through \`customizations.${CUSTOMIZATIONS_KEY}.env.secrets\``,
      );
    else if (/\$\{containerEnv:/.test(read))
      warnings.push(
        `\`${block}.${name}\` is not set: it is written from the image's own environment (\`\${containerEnv:…}\`), which only an editor expands. Set it with \`ENV\` in the Dockerfile`,
      );
    else out[name] = read;
  }
  return out;
}

/** The standard's folder variables, in every string of a value. */
function expand(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string")
    return value.replace(/\$\{(\w+)\}/g, (all, name: string) =>
      Object.hasOwn(vars, name) ? vars[name]! : all,
    );
  if (Array.isArray(value)) return value.map((v) => expand(v, vars));
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expand(v, vars)]),
    );
  return value;
}

/** The fields that are commands: a variable of the opener's machine is the pod's own of that name. */
const COMMANDS = [
  "initializeCommand",
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
  "postAttachCommand",
] as const;

const VARIABLE = /\$\{(?:localEnv|env|containerEnv):([^:}]*)(?::([^}]*))?\}/g;

const inStrings = (v: unknown, of: (text: string) => string): unknown =>
  typeof v === "string"
    ? of(v)
    : Array.isArray(v)
      ? v.map((x) => inStrings(x, of))
      : isObject(v)
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => [k, inStrings(x, of)]),
          )
        : v;

/** The file with what it leaves open filled in, and what a pod cannot act on left out and said. */
export function readOrdinary(
  raw: Record<string, unknown>,
  repo: {
    name: string;
    home: string;
    /** Its image is built for a pod. */
    built: boolean;
  },
): { raw: Record<string, unknown>; warnings: string[] } {
  const warnings: string[] = [];
  const { customizations, ...standard } = raw;
  const folder =
    typeof raw.workspaceFolder === "string"
      ? raw.workspaceFolder.replaceAll(
          "${localWorkspaceFolderBasename}",
          repo.name,
        )
      : `${repo.home}/${repo.name}`;
  const out = expand(standard, {
    localWorkspaceFolderBasename: repo.name,
    containerWorkspaceFolderBasename: folder.split("/").at(-1)!,
    localWorkspaceFolder: folder,
    containerWorkspaceFolder: folder,
    devcontainerId: repo.name,
  }) as Record<string, unknown>;
  if (customizations !== undefined) out.customizations = customizations;
  for (const field of COMMANDS)
    if (out[field] !== undefined)
      out[field] = inStrings(out[field], (text) =>
        text.replace(
          VARIABLE,
          (_, n: string, otherwise = "") => `\${${n}:-${otherwise}}`,
        ),
      );
  for (const field of ["mounts", "runArgs"] as const)
    if (out[field] !== undefined)
      out[field] = inStrings(out[field], (text) =>
        text.replace(VARIABLE, (_, _n: string, otherwise = "") => otherwise),
      );
  for (const block of ["containerEnv", "remoteEnv"] as const)
    if (isObject(out[block]))
      out[block] = readEnv(block, out[block], repo.built, warnings);
  // One set here: every shell sources one env file, and `remoteEnv` is the later of the two in the standard.
  if (isObject(out.remoteEnv)) {
    out.containerEnv = {
      ...(out.containerEnv as Record<string, unknown> | undefined),
      ...out.remoteEnv,
    };
    delete out.remoteEnv;
  }
  return { raw: { ...out, ...readPorts(out, warnings) }, warnings };
}

/** The keys that make a file's image one that is built, not pulled. */
export const BUILD_KEYS = ["build", "dockerFile", "dockerComposeFile"] as const;

/** Why a file's image has to be built for a pod; none for a file on an image that already holds HQ's own files. */
export function imageBuildReasons(raw: Record<string, unknown>): string[] {
  const reasons: string[] = [];
  for (const key of BUILD_KEYS)
    if (raw[key] !== undefined) reasons.push(`it has \`${key}\``);
  const { others } = parseFeatures(raw.features);
  if (others.length)
    reasons.push(
      `it names Features that are not HQ's own (${others.join(", ")})`,
    );
  for (const key of ["remoteUser", "containerUser"])
    if (raw[key] !== undefined && raw[key] !== "developer")
      reasons.push(`its \`${key}\` is \`${String(raw[key])}\``);
  const customizations = isObject(raw.customizations) ? raw.customizations : {};
  const ours = customizations[CUSTOMIZATIONS_KEY];
  const image = isObject(ours) && isObject(ours.image) ? ours.image : {};
  // `image.base` says it: this image was built on HQ's own.
  if (
    typeof raw.image === "string" &&
    !HQ_IMAGE.test(raw.image) &&
    image.base === undefined
  )
    reasons.push(
      `\`${raw.image}\` is not HQ's base image, nor said to be built on it (\`customizations.${CUSTOMIZATIONS_KEY}.image.base\`)`,
    );
  return reasons;
}

/**
 * The name a file's built image is published under when it names none (`image.publish`): on a host that builds
 * its own images, `<its namespace>/dev-<repo>`; otherwise `ghcr.io/<owner>/<repo>-dev`, which the
 * repository's own workflow can push to.
 */
export function devImageRef(o: {
  name: string;
  url?: string | undefined;
  /** The host's `image.namespace`. */
  namespace?: string | undefined;
}): string {
  if (o.namespace !== undefined && isMachineImage(`${o.namespace}/x`))
    return `${o.namespace}/dev-${o.name}:latest`;
  const slug = repositoryFromRemote(o.url ?? "");
  return slug
    ? `ghcr.io/${slug}-dev:latest`.toLowerCase()
    : `localhost/hq/dev-${o.name}:latest`;
}

/** The name of the image of one of a compose file's other services, beside the dev container's own. */
export function withService(ref: string, service: string | undefined): string {
  if (service === undefined) return ref;
  const tail = service.toLowerCase().replaceAll("_", "-");
  return ref.replace(/(:[^/:]+)?$/, (tag) => `-${tail}${tag}`);
}
