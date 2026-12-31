import * as fs from "node:fs";
import * as path from "node:path";
import { isObject } from "@clankerlabs/common/core/values";
import * as yaml from "yaml";
import type { SideService } from "../schema/container-config.ts";
import { SLUG_PATTERN } from "../schema/refs.ts";
import { parseJsonc } from "./jsonc.ts";
import { mebibytes, NOT_GRANTED, volumeSlug } from "./container.ts";
import { shellJoin } from "./lifecycle.ts";

/**
 * THE COMPOSE FILE of a dev-container file (`dockerComposeFile`). `service` is the dev container; every other
 * service is a container that runs beside it, in the same network: the app finds it under the service's own
 * name, and on `localhost`. This module reads those others into HQ's description of a pod, and says each thing
 * a pod does not take from them. The image of `service`, and the ones `build:` describes, are built from the
 * same files by `hq devcontainer build`, with the Compose program itself.
 *
 * Pure: the files are handed in by the path they have in the repository. `joined` asks for each by name, and
 * `loadComposeFiles` gets them from wherever the repository is read.
 */

/** Text by the path in the repository; `null` for one that is not there. */
export type RepoFiles = ReadonlyMap<string, string | null>;

type Rec = Record<string, unknown>;

/** What a service's container is given when the file sets no ceiling, in MiB. */
const DEFAULT_MEMORY_MIB = 1024;

/** The port of an image people run with no `ports:`, so a clash is said before anything starts, and the first command waits for it. */
const KNOWN_PORTS: Readonly<Record<string, number>> = {
  postgres: 5432,
  postgis: 5432,
  pgvector: 5432,
  timescaledb: 5432,
  mysql: 3306,
  mariadb: 3306,
  mongo: 27017,
  redis: 6379,
  valkey: 6379,
  memcached: 11211,
  rabbitmq: 5672,
  nats: 4222,
  elasticsearch: 9200,
  opensearch: 9200,
};

/** An image `hq devcontainer build` makes for a service: its own `build`, and the repository's files it mounts. */
export interface ComposeBuild {
  name: string;
  /** The name it is published under, and the pod runs. */
  image: string;
  /** The image to copy the files into; absent, the service's own `build`. */
  from?: string;
  /** Paths of the repository, and where the service has them. */
  files: { from: string; to: string }[];
}

export interface ComposeRead {
  services: SideService[];
  builds: ComposeBuild[];
  /** The environment the file gives the dev container itself. */
  env: Record<string, string>;
  /** What the file says of the dev container itself, its values filled in (`container.ts`). */
  own: Rec;
  /** The ports the file names for the dev container itself. */
  ports: number[];
  errors: string[];
  warnings: string[];
}

const list = (v: unknown): unknown[] =>
  v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];

/** The compose files a dev-container file names, as paths in the repository. */
export function composePaths(raw: Rec, file: string): string[] {
  return list(raw.dockerComposeFile)
    .filter((p): p is string => typeof p === "string")
    .map((p) => path.posix.join(path.posix.dirname(file), p));
}

/** The words of a command written as one string, as a shell splits them. */
export function shellWords(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (const m of text.matchAll(
    /'([^']*)'|"((?:\\.|[^"\\])*)"|\\([\s\S])|(\s+)|([^\s'"\\]+)/g,
  )) {
    if (m[4] !== undefined) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else
      word =
        (word ?? "") +
        (m[1] ?? m[2]?.replace(/\\(["\\$`])/g, "$1") ?? m[3] ?? m[5] ?? "");
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** `30s`, `1m30s` or `500ms` in seconds, one at least. */
function seconds(v: unknown, otherwise: number): number {
  if (typeof v !== "string") return otherwise;
  const unit: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 };
  let total = 0;
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g))
    total += Number(m[1]) * unit[m[2]!]!;
  return Math.max(1, Math.round(total || otherwise));
}

/** `NAME=value` lines, or a map; a name with no value is one of the machine that runs Compose. */
function environment(v: unknown): Record<string, unknown> {
  if (isObject(v)) return v;
  return Object.fromEntries(
    list(v).map((line) => {
      const text = String(line);
      const eq = text.indexOf("=");
      return eq < 0 ? [text, null] : [text.slice(0, eq), text.slice(eq + 1)];
    }),
  );
}

/** An env file's lines, as Compose reads them. */
export function envLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(m[2]!);
    out[m[1]!] = quoted ? quoted[2]! : m[2]!.replace(/\s+#.*$/, "");
  }
  return out;
}

/** The container's side of a `ports:` entry; a range is nothing one port can stand for. */
function targetPort(entry: unknown): number | undefined {
  const text = String(isObject(entry) ? entry.target : entry);
  const port = Number(
    text
      .replace(/\/\w+$/, "")
      .split(":")
      .at(-1),
  );
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** Later files over earlier ones: maps join, the lists Compose joins are joined, anything else is replaced. */
function merged(a: unknown, b: unknown, key = ""): unknown {
  if (key === "environment")
    return { ...environment(a), ...environment(b) } as Rec;
  if (["ports", "expose", "volumes", "env_file"].includes(key))
    return isObject(a) || isObject(b)
      ? { ...(a as Rec), ...(b as Rec) }
      : [...list(a), ...list(b)];
  if (key === "depends_on" && a !== undefined)
    return { ...dependencies(a), ...dependencies(b) };
  if (isObject(a) && isObject(b)) {
    const out: Rec = { ...a };
    for (const [k, v] of Object.entries(b))
      out[k] = k in out ? merged(out[k], v, k) : v;
    return out;
  }
  return b;
}

const dependencies = (v: unknown): Rec =>
  isObject(v)
    ? v
    : Object.fromEntries(
        list(v).map((n) => [String(n), { condition: "service_started" }]),
      );

const envFiles = (s: Rec): { path: string; required: boolean }[] =>
  list(s.env_file)
    .map((e) =>
      isObject(e)
        ? { path: String(e.path ?? ""), required: e.required !== false }
        : { path: String(e), required: true },
    )
    .filter((e) => e.path !== "" && !e.path.includes("$"));

const FROM_HERE = /^\.{1,2}(?:\/|$)/;

/** A service with its paths as the repository has them, whichever file (in `dir`) wrote it. */
function placed(s: Rec, dir: string): Rec {
  const at = (p: string) => path.posix.join(dir, p);
  // A path of the repository is said as one (`repo`): a volume's name and the opener's own folders are not.
  const volumes = list(s.volumes).map((v) => {
    if (typeof v === "string") {
      const [source, target] = splitVolume(v);
      return source !== undefined && FROM_HERE.test(source)
        ? { repo: at(source), target }
        : v;
    }
    return isObject(v) &&
      v.type === "bind" &&
      typeof v.source === "string" &&
      !/^[/~$]/.test(v.source)
      ? { repo: at(v.source), target: v.target }
      : v;
  });
  return {
    ...s,
    ...(s.env_file !== undefined
      ? { env_file: envFiles(s).map((e) => ({ ...e, path: at(e.path) })) }
      : {}),
    ...(volumes.length ? { volumes } : {}),
  };
}

interface Joined {
  doc: Rec;
  /** What `${NAME}` is filled from: every `.env` beside a compose file, the first file's last. */
  vars: Record<string, string>;
  errors: string[];
}

/**
 * The compose files as one: what they `include`, each service with what it `extends`, the later file over the
 * earlier. `get` answers a file's text, `null` for one that is not in the repository.
 */
function joined(paths: string[], get: (path: string) => string | null): Joined {
  const errors: string[] = [];
  const parsed = (p: string): Rec => {
    const text = get(p);
    if (text === null) {
      errors.push(`\`dockerComposeFile\`: ${p} is not in the repository`);
      return {};
    }
    try {
      const doc: unknown = yaml.parse(text, { merge: true });
      return isObject(doc) ? doc : {};
    } catch (e) {
      errors.push(
        `${p} is not valid YAML: ${(e as Error).message.split("\n")[0]}`,
      );
      return {};
    }
  };
  /** One service of a file, over the one it extends; `seen` ends a circle. */
  const whole = (
    services: Rec,
    name: string,
    p: string,
    dir: string,
    seen: string[] = [],
  ): Rec => {
    const { extends: base, ...own } = isObject(services[name])
      ? services[name]
      : {};
    const here = placed(own, dir);
    if (base === undefined) return here;
    const from = isObject(base) ? String(base.service) : String(base);
    const file =
      isObject(base) && typeof base.file === "string"
        ? path.posix.join(dir, base.file)
        : p;
    const id = `${file} ${from}`;
    if (seen.includes(id)) {
      errors.push(`${p}: the service \`${name}\` extends itself`);
      return here;
    }
    const theirs = file === p ? services : parsed(file).services;
    if (!isObject(theirs) || !isObject(theirs[from])) {
      errors.push(
        `${p}: the service \`${name}\` extends \`${from}\`, which ${file} does not have`,
      );
      return here;
    }
    return merged(
      whole(theirs, from, file, file === p ? dir : path.posix.dirname(file), [
        ...seen,
        id,
      ]),
      here,
    ) as Rec;
  };
  let vars: Record<string, string> = {};
  /** The files of one project: their paths are read from `dir`, the first one's folder unless said. */
  const project = (files: string[], over?: string, depth = 0): Rec => {
    const dir = over ?? path.posix.dirname(files[0]!);
    vars = { ...vars, ...envLines(get(path.posix.join(dir, ".env")) ?? "") };
    let doc: Rec = {};
    for (const p of files) {
      const { include, ...own } = parsed(p);
      for (const i of depth < 8 ? list(include) : []) {
        const entry = isObject(i) ? i : { path: i };
        const theirs = list(entry.path).map((x) =>
          path.posix.join(dir, String(x)),
        );
        if (theirs.length)
          doc = merged(
            doc,
            project(
              theirs,
              typeof entry.project_directory === "string"
                ? path.posix.join(dir, entry.project_directory)
                : undefined,
              depth + 1,
            ),
          ) as Rec;
      }
      const services = isObject(own.services) ? own.services : {};
      doc = merged(doc, {
        ...own,
        services: Object.fromEntries(
          Object.keys(services).map((n) => [n, whole(services, n, p, dir)]),
        ),
      }) as Rec;
    }
    // The including project's own values win over an included one's.
    vars = { ...vars, ...envLines(get(path.posix.join(dir, ".env")) ?? "") };
    return doc;
  };
  return { doc: paths.length ? project(paths) : {}, vars, errors };
}

/** A file of this machine, for `loadComposeFiles`. */
export async function localFile(at: string): Promise<string | null> {
  return fs.existsSync(at) && fs.statSync(at).isFile()
    ? fs.readFileSync(at, "utf8")
    : null;
}

/** Every file `readCompose` reads, got one round at a time. `undefined` when the file names no compose file. */
export async function loadComposeFiles(
  text: string,
  file: string,
  get: (path: string) => Promise<string | null> = localFile,
): Promise<RepoFiles | undefined> {
  let raw: unknown;
  try {
    raw = parseJsonc(text);
  } catch {
    return undefined; // said by the reader
  }
  if (!isObject(raw) || raw.dockerComposeFile === undefined) return undefined;
  const files = new Map<string, string | null>();
  for (;;) {
    const needs = new Set<string>();
    const ask = (p: string): string | null => {
      if (!files.has(p)) needs.add(p);
      return files.get(p) ?? null;
    };
    const { doc } = joined(composePaths(raw, file), ask);
    for (const s of Object.values(isObject(doc.services) ? doc.services : {}))
      if (isObject(s)) for (const e of envFiles(s)) ask(e.path);
    if (needs.size === 0) return files;
    const wanted = [...needs];
    for (const [i, t] of (await Promise.all(wanted.map(get))).entries())
      files.set(wanted[i]!, t);
  }
}

const OF_THE_HOST = [
  "privileged",
  "cap_add",
  "devices",
  "security_opt",
  "sysctls",
  "network_mode",
  "pid",
  "ipc",
  "gpus",
  "runtime",
] as const;
const NOT_READ = ["configs", "secrets"] as const;

/** The compose file's services beside the dev container. `imageFor` names the image of one that has a `build`. */
export function readCompose(
  raw: Rec,
  o: {
    /** The dev-container file's path in the repository. */
    file: string;
    files: RepoFiles;
    project: string;
    imageFor: (service: string) => string;
  },
): ComposeRead {
  const out: ComposeRead = {
    services: [],
    builds: [],
    env: {},
    own: {},
    ports: [],
    errors: [],
    warnings: [],
  };
  const paths = composePaths(raw, o.file);
  const { doc, vars, errors } = joined(paths, (p) => o.files.get(p) ?? null);
  vars.COMPOSE_PROJECT_NAME ??= o.project;
  out.errors.push(...errors);
  if (out.errors.length) return out;
  const services = isObject(doc.services) ? doc.services : {};
  const main = raw.service;
  if (typeof main !== "string" || !isObject(services[main])) {
    out.errors.push(
      `\`service\` must name the dev container among the services of ${paths.join(", ")} (${Object.keys(services).join(", ") || "it has none"})`,
    );
    return out;
  }

  /** `${NAME}` and its forms, in every string of a value. */
  const filled = (value: unknown, where: string): unknown => {
    if (Array.isArray(value)) return value.map((v) => filled(v, where));
    if (isObject(value))
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, filled(v, where)]),
      );
    if (typeof value !== "string") return value;
    const fill = (text: string): string =>
      text.replace(
        // A default may hold another variable: `${A:-${B:-x}}`.
        /\$(?:\$|([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(:?[-?+])((?:[^{}$]|\$(?!\{)|\$\{(?:[^{}]|\$\{[^{}]*\})*\})*))?\})/g,
        (all, bare?: string, braced?: string, op?: string, word = "") => {
          if (all === "$$") return "$";
          const name = (bare ?? braced)!;
          const v = vars[name];
          const set = v !== undefined && !(op?.startsWith(":") && v === "");
          if (op?.endsWith("+")) return set ? fill(word) : "";
          if (set) return v;
          if (op?.endsWith("-")) return fill(word);
          const line = `${where} reads \`${name}\`, which is in no \`.env\` file of the repository`;
          if (op?.endsWith("?")) out.errors.push(`${line} (${word})`);
          else out.warnings.push(`${line}: it is empty`);
          return "";
        },
      );
    return fill(value);
  };
  const envOf = (name: string, s: Rec): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const e of envFiles(s)) {
      const text = o.files.get(e.path);
      if (text) Object.assign(env, envLines(text));
      else if (e.required)
        out.warnings.push(
          `the service \`${name}\` reads ${e.path}, which is not in the repository: its values are not set`,
        );
    }
    for (const [k, v] of Object.entries(environment(s.environment))) {
      if (v !== null && v !== undefined)
        env[k] = String(filled(v, `the service \`${name}\``));
      else if (vars[k] !== undefined) env[k] = vars[k];
    }
    return env;
  };

  const app = services[main];
  out.env = envOf(main, app);
  out.own = filled(
    { ...app, environment: undefined, build: undefined },
    `the service \`${main}\``,
  ) as Rec;
  out.ports = [
    ...new Set(
      list(filled(app.ports, `the service \`${main}\``)).flatMap(
        (p) => targetPort(p) ?? [],
      ),
    ),
  ];

  // Which run: those `runServices` names, else all but a `profiles:` one, and whatever they depend on.
  const wanted = new Set<string>();
  const want = (name: string): void => {
    if (name === main || wanted.has(name) || !isObject(services[name])) return;
    wanted.add(name);
    for (const d of Object.keys(dependencies(services[name].depends_on)))
      want(d);
  };
  for (const name of Array.isArray(raw.runServices)
    ? raw.runServices.map(String)
    : Object.keys(services).filter(
        (n) => isObject(services[n]) && services[n].profiles === undefined,
      ))
    want(name);
  for (const d of Object.keys(dependencies(app.depends_on))) want(d);

  const topVolumes = isObject(doc.volumes) ? doc.volumes : {};
  const holder = new Map<number, string>();
  for (const name of wanted) {
    const where = `the service \`${name}\``;
    if (!SLUG_PATTERN.test(name.replaceAll("_", "-").toLowerCase())) {
      out.errors.push(
        `${where} of ${paths.join(", ")}: a service's name is letters, digits, \`-\` and \`_\``,
      );
      continue;
    }
    const s = services[name] as Rec;
    const refused = OF_THE_HOST.filter((k) => s[k] !== undefined);
    if (refused.length)
      out.warnings.push(
        `${where}: ${refused.map((k) => `\`${k}\``).join(", ")} is not granted: ${NOT_GRANTED}`,
      );
    const unread = NOT_READ.filter((k) => s[k] !== undefined);
    if (unread.length)
      out.warnings.push(
        `${where}: ${unread.map((k) => `\`${k}\``).join(", ")} is not applied`,
      );
    const own = filled(s.image, where);
    if (s.build === undefined && (typeof own !== "string" || own === "")) {
      out.errors.push(
        `${where} of ${paths.join(", ")} has no \`image\` and no \`build\``,
      );
      continue;
    }

    const volumes: SideService["volumes"] = [];
    const tmpfs = list(filled(s.tmpfs, where)).map(String);
    const shmMib = mebibytes(filled(s.shm_size, where));
    const files: ComposeBuild["files"] = [];
    for (const entry of byTarget(list(s.volumes))) {
      const v = filled(entry, where);
      if (isObject(v) && v.repo !== undefined) {
        files.push({ from: String(v.repo), to: String(v.target) });
        continue;
      }
      if (isObject(v) && v.type === "tmpfs") {
        tmpfs.push(String(v.target));
        continue;
      }
      const [source, target, mode] = isObject(v)
        ? [v.source, v.target, v.read_only === true ? "ro" : ""]
        : splitVolume(String(v));
      if (typeof source === "string" && /^[./~]/.test(source)) {
        out.warnings.push(
          `${where}: ${source} is not mounted: it is on the machine of whoever opens the file, not in the repository`,
        );
        continue;
      }
      const key = source ?? String(target);
      volumes.push({
        name: volumeSlug(source === undefined ? `${name}-${key}` : String(key)),
        target: String(target),
        ...(String(mode ?? "")
          .split(",")
          .includes("ro")
          ? { readOnly: true }
          : {}),
      });
      if (
        typeof source === "string" &&
        isObject(topVolumes[source]) &&
        topVolumes[source].external
      )
        out.warnings.push(
          `${where}: the volume ${source} is \`external\`, and a pod has one of its own, empty at first`,
        );
    }

    if (files.length)
      out.warnings.push(
        `${where}: ${files.map((x) => x.from).join(", ")} is copied into its image when that is built, not shared with it: what the service writes there goes with its container (a named volume keeps it)`,
      );
    const built = s.build !== undefined || files.length > 0;
    const image = built ? o.imageFor(name) : (own as string);
    if (built)
      out.builds.push({
        name,
        image,
        ...(s.build === undefined ? { from: own as string } : {}),
        files,
      });

    const forwarded = list(raw.forwardPorts).flatMap((p) => {
      const [at, port] = String(p).split(":");
      return at === name && port ? [Number(port)] : [];
    });
    const known =
      KNOWN_PORTS[
        /([^/:@]+)(?:[:@].*)?$/.exec(typeof own === "string" ? own : "")?.[1] ??
          ""
      ];
    const ports = [
      ...new Set(
        [
          ...list(filled(s.expose, where)),
          ...list(filled(s.ports, where)),
          ...forwarded,
        ].flatMap((p) => targetPort(p) ?? []),
      ),
    ];
    if (ports.length === 0 && known !== undefined) ports.push(known);
    for (const p of ports) {
      const other = holder.get(p);
      if (other)
        out.errors.push(
          `${where} and \`${other}\` both listen on ${p}: the containers of a pod share one network, so give one of them another port`,
        );
      holder.set(p, name);
    }

    const deploy = isObject(s.deploy) ? s.deploy : {};
    const limits =
      isObject(deploy.resources) && isObject(deploy.resources.limits)
        ? deploy.resources.limits
        : {};
    const command = filled(s.command, where);
    const entrypoint = filled(s.entrypoint, where);
    const words = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String) : shellWords(String(v));
    out.services.push({
      name,
      image,
      ...(entrypoint != null ? { entrypoint: words(entrypoint) } : {}),
      ...(command != null ? { command: words(command) } : {}),
      env: envOf(name, s),
      ...(s.user !== undefined ? { user: String(filled(s.user, where)) } : {}),
      ...(s.working_dir !== undefined
        ? { workdir: String(filled(s.working_dir, where)) }
        : {}),
      volumes,
      ...(tmpfs.length ? { tmpfs } : {}),
      ...(shmMib !== undefined ? { shmMib } : {}),
      ports,
      memoryMib:
        mebibytes(filled(limits.memory ?? s.mem_limit, where)) ??
        DEFAULT_MEMORY_MIB,
      ...health(filled(s.healthcheck, where)),
      dependsOn: Object.entries(dependencies(s.depends_on))
        .filter(([d]) => wanted.has(d))
        .map(([d, how]) => ({
          name: d,
          until:
            isObject(how) &&
            how.condition === "service_healthy" &&
            isObject((services[d] as Rec).healthcheck)
              ? ("healthy" as const)
              : ("started" as const),
        })),
      ...(String(s.restart) === "no" || String(s.restart) === "false"
        ? { oneshot: true as const }
        : {}),
    });
  }
  const ordered = inOrder(out.services);
  if (ordered) out.services = ordered;
  else
    out.errors.push(
      `the services of ${paths.join(", ")} depend on each other in a circle`,
    );
  return out;
}

/** The last mount of each target: a later file replaces an earlier one's. */
function byTarget(volumes: unknown[]): unknown[] {
  return [
    ...new Map(
      volumes.map((v) => [
        String(isObject(v) ? v.target : splitVolume(String(v))[1]),
        v,
      ]),
    ).values(),
  ];
}

/** `source:target:mode`, `source:target` or `target`. */
function splitVolume(v: string): [string | undefined, string, string?] {
  const parts = v.split(":");
  return parts.length === 1
    ? [undefined, parts[0]!]
    : [parts[0]!, parts[1]!, parts[2]];
}

function health(v: unknown): Pick<SideService, "health"> {
  if (!isObject(v) || v.disable === true || v.test === undefined) return {};
  const test = v.test;
  const command = Array.isArray(test)
    ? test[0] === "CMD-SHELL"
      ? String(test[1])
      : shellJoin(test.slice(1).map(String))
    : String(test);
  if (!command || (Array.isArray(test) && test[0] === "NONE")) return {};
  return {
    health: {
      command,
      intervalSeconds: seconds(v.interval, 30),
      retries: Number(v.retries) || 3,
    },
  };
}

/** Each after what it depends on; nothing when there is no such order. */
function inOrder(services: SideService[]): SideService[] | undefined {
  const done: SideService[] = [];
  const left = [...services];
  while (left.length) {
    const i = left.findIndex((s) =>
      s.dependsOn.every((d) => done.some((x) => x.name === d.name)),
    );
    if (i < 0) return undefined;
    done.push(...left.splice(i, 1));
  }
  return done;
}
