import * as fs from "node:fs";
import * as path from "node:path";
import { devcontainersIn } from "../devcontainer/find.ts";
import { readDevcontainer } from "../devcontainer/read.ts";
import { baseImageRef, docsPage, schemaId } from "../replica/replica.ts";
import { isEngineRange } from "../replica/engine-range.ts";
import {
  DEFAULT_PORTS,
  defaultEngineRange,
  devcontainerPortValues,
  renderTemplate,
  slugOf,
  TEMPLATE_DIR,
  type InitPort,
} from "./init.ts";
import { SLUG_PATTERN } from "../schema/refs.ts";
import { FLEET_FILE } from "../fleet/fleet-file.ts";

/**
 * `orchestrator init devcontainer [--dir <repo>] [--name <repo name>] [--image <image> | --image-namespace <registry/namespace>]
 * [--port <label>=<number>[:public][:<health path>] …] [--postgres] [--engine <range>]`
 * writes ONE file, `<dir>/.devcontainer/devcontainer.json`: the standard
 * dev-container file of a repository, with the block the engine reads. It is
 * the same template `orchestrator init` fills (`templates/init/devcontainer.json.tpl`),
 * read back through the engine's own reader before anything is written, never
 * overwrites, and ends with what a person still has to decide.
 */
const DEVCONTAINER_FILE = path.join(".devcontainer", "devcontainer.json");

export interface InitDevcontainerOptions {
  /** The repository's folder. */
  dir: string;
  /** The repository's short name; default: the folder's name, lowercased and dashed. */
  name?: string | undefined;
  /** The image the container runs; default: the base image. */
  image?: string | undefined;
  /** The registry namespace of the HQ's own images (`ghcr.io/acme`): `image` defaults to its factory-base float. Default: this replica's, with a next step. */
  imageNamespace?: string | undefined;
  /** `<label>=<number>[:public][:<health path>]`, the first being the default port. Default: one public `web` port on 3000. */
  ports?: readonly string[] | undefined;
  /** Add the container-local database. */
  postgres?: boolean | undefined;
  /** The `services` block itself, where a caller knows more than `postgres` says. */
  services?: Readonly<Record<string, unknown>> | undefined;
  /** Write nothing: the text is in the result. */
  dryRun?: boolean | undefined;
  /** The engine versions the file is written for; default: the running engine's major. */
  engine?: string | undefined;
}

export interface InitDevcontainerResult {
  ok: boolean;
  /** The file written, relative to `dir`. */
  written: string[];
  errors: string[];
  warnings: string[];
  next: string[];
  /** The file's text (absent on a refusal). */
  text?: string;
  /** The ports the file declares (absent on a refusal). */
  ports?: InitPort[];
}

/** `web=3000`, `web=3000:public`, `web=3000:public:/healthz`, `api=8080:/ready`. */
export function parsePort(arg: string): InitPort | string {
  const m = /^([^=]+)=(\d+)((?::.*)?)$/.exec(arg);
  if (!m)
    return `--port \`${arg}\` is not \`<label>=<number>[:public][:<health path>]\``;
  const label = m[1]!;
  const port = Number(m[2]);
  if (!SLUG_PATTERN.test(label))
    return `--port label \`${label}\` must be lowercase letters, digits and single dashes (it names the port in hostnames and routes)`;
  if (port < 1 || port > 65535)
    return `--port \`${arg}\`: ${port} is not a port number (1 to 65535)`;
  let rest = m[3]!;
  let isPublic = false;
  if (rest === ":public" || rest.startsWith(":public:")) {
    isPublic = true;
    rest = rest.slice(":public".length);
  }
  let health: string | undefined;
  if (rest !== "") {
    health = rest.slice(1);
    if (!health.startsWith("/"))
      return `--port \`${arg}\`: after the number write \`:public\`, a health path starting with \`/\`, or both (\`:public:/healthz\`)`;
  }
  return {
    label,
    port,
    ...(isPublic ? { public: true } : {}),
    ...(health !== undefined ? { health } : {}),
  };
}

/** A JSON object on one line, spaced as the template's own lines are: `{ "postgres": {} }`. */
function jsonLine(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return JSON.stringify(value);
  const entries = Object.entries(value).map(
    ([k, v]) => `${JSON.stringify(k)}: ${jsonLine(v)}`,
  );
  return entries.length ? `{ ${entries.join(", ")} }` : "{}";
}

export function initDevcontainer(
  opts: InitDevcontainerOptions,
): InitDevcontainerResult {
  const errors: string[] = [];
  const fail = (): InitDevcontainerResult => ({
    ok: false,
    written: [],
    errors,
    warnings: [],
    next: [],
  });
  const dir = path.resolve(opts.dir);

  const name = opts.name ?? slugOf(path.basename(dir));
  if (!SLUG_PATTERN.test(name))
    errors.push(
      `--name \`${name}\` must be lowercase letters, digits and single dashes, starting and ending with a letter or digit`,
    );
  if (opts.image !== undefined && opts.imageNamespace !== undefined)
    errors.push("--image and --image-namespace are two ways to say one thing");
  if (
    opts.imageNamespace !== undefined &&
    !/^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/.test(opts.imageNamespace)
  )
    errors.push(
      `--image-namespace \`${opts.imageNamespace}\` is not a registry namespace (\`ghcr.io/acme\`, no tag, no trailing slash)`,
    );
  const image = opts.image ?? baseImageRef(opts.imageNamespace);
  if (!/^[^\s"\\]+$/.test(image))
    errors.push(`--image \`${image}\` is not an image reference`);
  const engine = opts.engine ?? defaultEngineRange();
  if (!isEngineRange(engine) || /["\\]/.test(engine))
    errors.push(
      `--engine \`${engine}\` must be comparators joined by spaces, such as \`>=1.25.0 <2.0.0\``,
    );

  let ports: InitPort[] = [...DEFAULT_PORTS];
  if (opts.ports?.length) {
    ports = [];
    for (const arg of opts.ports) {
      const p = parsePort(arg);
      if (typeof p === "string") errors.push(p);
      else ports.push(p);
    }
    for (const p of ports.slice(1))
      if (p.health !== undefined)
        errors.push(
          `--port \`${p.label}\`: only the first port (the default one) takes a health path`,
        );
    const labels = new Set<string>();
    const numbers = new Set<number>();
    for (const p of ports) {
      if (labels.has(p.label))
        errors.push(`--port label \`${p.label}\` is given twice`);
      if (numbers.has(p.port))
        errors.push(`--port number ${p.port} is given twice`);
      labels.add(p.label);
      numbers.add(p.port);
    }
  }
  if (errors.length) return fail();

  const file = path.join(dir, DEVCONTAINER_FILE);
  const there = devcontainersIn(dir);
  if (there.length > 0) {
    errors.push(
      `refusing to overwrite: ${there.join(", ")} already exists in ${dir}. Nothing was written; edit it by hand.`,
    );
    return fail();
  }

  const services = opts.services ?? (opts.postgres ? { postgres: {} } : {});
  const text = renderTemplate(
    fs.readFileSync(path.join(TEMPLATE_DIR, "devcontainer.json.tpl"), "utf8"),
    {
      docsPage: docsPage("devcontainer"),
      baseImage: image,
      schemaUrl: schemaId("devcontainer-customizations.v1.json"),
      engineRange: engine,
      name,
      services: Object.keys(services).length ? jsonLine(services) : undefined,
      ...devcontainerPortValues(ports),
    },
  );

  // Never write a file the engine would then refuse: the reader `validate` uses.
  // The host is the fleet's and `validate --host`'s, never the file's: a stand-in here.
  const read = readDevcontainer(text, {
    label: DEVCONTAINER_FILE,
    hostRef: "./hosts/host.yml",
  });
  if (!read.ok) {
    errors.push(...read.errors);
    return fail();
  }
  if (opts.dryRun !== true) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { flag: "wx" });
  }
  return {
    ok: true,
    written: opts.dryRun === true ? [] : [DEVCONTAINER_FILE],
    text,
    errors: [],
    warnings: read.warnings,
    next: nextSteps(ports, opts, name),
    ports,
  };
}

/** What is left for a person, derived from the ports and flags that were written. */
function nextSteps(
  ports: readonly InitPort[],
  opts: InitDevcontainerOptions,
  name: string,
): string[] {
  const next: string[] = [];
  if (opts.image === undefined && opts.imageNamespace === undefined)
    next.push(
      `\`image\` names the namespace this copy of hq was published from: re-run with \`--image-namespace <registry/namespace>\`, or edit it to your HQ's own (where its image pipeline pushes)`,
    );
  if (opts.image === undefined)
    next.push(
      `replace \`image\` in ${DEVCONTAINER_FILE} with the image this repository's own CI builds (it starts from the base image, which has no copy of \`${name}\`)`,
    );
  const first = ports[0]!;
  const others = ports.slice(1).filter((p) => p.public);
  const served = [
    ...(first.public
      ? [`the default port \`${first.label}\` at the pod's own name`]
      : []),
    ...others.map((p) => `\`${p.label}\` at its own hostname`),
  ];
  next.push(
    served.length
      ? `public ports are reachable from a browser, behind the host's sign-in: ${served.join("; ")}; every other port is private to the pod${first.health !== undefined ? `. \`health\` (\`${first.health}\`) is the path probed on the default port once the container is up: it must answer HTTP 200, or the provision fails` : ""}`
      : "no port is public (add `:public` to a `--port` to reach it from a browser); a private port is reachable from inside the pod only",
  );
  if (opts.postgres)
    next.push(
      "`--postgres` adds the container's own database, named `app`; to put its URL in an environment variable add `exports` under `customizations.orchestrator.services.postgres`",
    );
  next.push(
    `check it: \`hq validate ${path.join(opts.dir, DEVCONTAINER_FILE)} --host <host>\``,
    `add the repository to the host owner's fleet file: \`hq init fleet\` writes one, or add an entry to \`${FLEET_FILE}\``,
  );
  return next;
}

export function renderInitDevcontainer(r: InitDevcontainerResult): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  return [
    `wrote ${r.written.join(", ")}`,
    ...r.warnings.map((w) => `warning: ${w}`),
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}
