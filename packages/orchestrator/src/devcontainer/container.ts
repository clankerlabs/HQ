import { isObject } from "@clankerlabs/common/core/values";
import type { ContainerExtras } from "../schema/container-config.ts";
import { SLUG_PATTERN } from "../schema/refs.ts";
import { shellWords } from "./compose.ts";

/**
 * WHAT A FILE ASKS OF ITS OWN CONTAINER beside its image: `mounts`, `runArgs`, and the same things a compose file
 * says of the dev container's service. Volumes, folders in memory, shared memory and limits are the
 * container's own, and a pod has them. What reaches the server it runs on (`--privileged`, a device, the host's
 * network) is left out and said.
 *
 * Pure.
 */

export interface ContainerRead {
  extras: ContainerExtras;
  /** `--env` of `runArgs`. */
  env: Record<string, string>;
  warnings: string[];
}

export const NOT_GRANTED =
  "what a container may do on the host is the host owner's decision, not a repository's";

/** A volume's name as a key of the pod's. */
export const volumeSlug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** `512m`, `1.5g` or a number of bytes, in MiB. */
export function mebibytes(v: unknown): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([bkmg]?)b?$/i.exec(String(v ?? "").trim());
  if (!m) return undefined;
  const per = { "": 1 / 1048576, b: 1 / 1048576, k: 1 / 1024, m: 1, g: 1024 };
  return Math.max(
    8,
    Math.ceil(Number(m[1]) * per[m[2]!.toLowerCase() as keyof typeof per]),
  );
}

/** One mount, as the standard, `docker run --mount`, `--volume` and Compose write it. */
interface Mount {
  type: string;
  source?: string | undefined;
  target: string;
  readOnly: boolean;
}

function readMount(entry: unknown, short = false): Mount | undefined {
  const text = String(entry);
  if (!isObject(entry) && (short || !text.includes("="))) {
    const [a, b, mode] = text.split(":");
    const [source, target] = b === undefined ? [undefined, a!] : [a, b];
    return {
      type: source !== undefined && /^[./~]/.test(source) ? "bind" : "volume",
      source,
      target,
      readOnly: (mode ?? "").split(",").includes("ro"),
    };
  }
  const of: Record<string, unknown> = isObject(entry)
    ? entry
    : Object.fromEntries(
        text.split(",").map((part) => {
          const eq = part.indexOf("=");
          return eq < 0
            ? [part.trim(), true]
            : [part.slice(0, eq).trim(), part.slice(eq + 1)];
        }),
      );
  const target = of.target ?? of.dst ?? of.destination;
  if (typeof target !== "string") return undefined;
  const source = of.source ?? of.src;
  const ro = of.readonly ?? of.ro ?? of.read_only;
  return {
    type: String(of.type ?? "volume"),
    source: typeof source === "string" ? source : undefined,
    target,
    readOnly: ro === true || ro === "true",
  };
}

/** The folders of the container that are the pod's: nothing of a file's is mounted over one. */
const HELD = /^\/(?:$|(?:proc|sys|dev|etc|opt\/factory|run\/factory)(?:\/|$))/;

export class ContainerReader {
  private readonly volumes = new Map<
    string,
    NonNullable<ContainerExtras["volumes"]>[number]
  >();
  private readonly tmpfs = new Map<string, string>();
  private shmMib: number | undefined;
  private readonly ulimits: NonNullable<ContainerExtras["ulimits"]> = {};
  private readonly env: Record<string, string> = {};
  private readonly warnings: string[] = [];

  private readonly o: {
    /** Where the clone is; what a file mounts inside it is on the clone's own volume already. */
    folder: string;
    home: string;
  };

  constructor(o: {
    /** Where the clone is; what a file mounts inside it is on the clone's own volume already. */
    folder: string;
    home: string;
  }) {
    this.o = o;
  }

  private inClone(target: string): boolean {
    return target === this.o.folder || target.startsWith(`${this.o.folder}/`);
  }

  mount(entry: unknown, field: string, short = false): void {
    const m = readMount(entry, short);
    if (!m || !m.target.startsWith("/") || /[\s:]/.test(m.target)) {
      this.warnings.push(
        `\`${field}\`: \`${typeof entry === "string" ? entry : JSON.stringify(entry)}\` is not a mount this engine reads`,
      );
      return;
    }
    const target = m.target.replace(/(.)\/+$/, "$1");
    if (m.type === "tmpfs") this.memory(target, field);
    else if (m.type !== "volume") {
      // The repository itself, as an editor mounts it: the clone.
      if (this.inClone(target) || /^\/workspaces?(?:\/|$)/.test(target)) return;
      this.warnings.push(
        m.source?.includes("docker.sock")
          ? `\`${field}\`: the host's container engine is not given to a repository: Docker inside the container is the \`docker-in-docker\` Feature`
          : `\`${field}\`: ${m.source ?? "a folder"} is not mounted at ${target}: it is on the machine of whoever opens the file, and nobody opens a pod from their own`,
      );
    } else if (HELD.test(target))
      this.warnings.push(
        `\`${field}\`: nothing is mounted at ${target}, a folder of the pod's own`,
      );
    // On a volume already: the clone, and the keys a pod keeps.
    else if (!this.inClone(target) && !/\/\.ssh$/.test(target)) {
      const name = volumeSlug(m.source ?? target);
      if (SLUG_PATTERN.test(name))
        this.volumes.set(target, {
          name,
          target,
          ...(m.readOnly ? { readOnly: true as const } : {}),
        });
    }
  }

  memory(entry: string, field: string): void {
    const [target, options] = entry.split(":");
    if (!target?.startsWith("/") || HELD.test(target))
      this.warnings.push(`\`${field}\`: \`${entry}\` is not applied`);
    else this.tmpfs.set(target, options ? `${target}:${options}` : target);
  }

  shared(size: unknown): void {
    this.shmMib = mebibytes(size) ?? this.shmMib;
  }

  limit(name: string, value: unknown): void {
    const [soft, hard] = isObject(value)
      ? [value.soft, value.hard]
      : String(value).split(":");
    const s = Number(soft);
    const h = Number(hard ?? soft);
    if (/^[a-z]+$/.test(name) && Number.isInteger(s) && Number.isInteger(h))
      this.ulimits[name] = { soft: s, hard: h };
  }

  /** `runArgs`: the options of `docker run`, one or two words each. */
  runArgs(args: readonly string[]): void {
    const refused: string[] = [];
    const unread: string[] = [];
    const words = args.length === 1 ? shellWords(args[0]!) : [...args];
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      const eq = word.startsWith("--") ? word.indexOf("=") : -1;
      const flag = eq < 0 ? word : word.slice(0, eq);
      const alone = eq < 0 && WITH_NO_VALUE.has(flag);
      const value = eq >= 0 ? word.slice(eq + 1) : alone ? "" : words[++i];
      if (alone) {
        if (flag === "--privileged") refused.push(flag);
        continue;
      }
      if (!flag.startsWith("-") || value === undefined) {
        unread.push(word);
        continue;
      }
      switch (flag) {
        case "-e":
        case "--env": {
          const at = value.indexOf("=");
          if (at > 0) this.env[value.slice(0, at)] = value.slice(at + 1);
          break;
        }
        case "-v":
        case "--volume":
          this.mount(value, "runArgs", true);
          break;
        case "--mount":
          this.mount(value, "runArgs");
          break;
        case "--tmpfs":
          this.memory(value, "runArgs");
          break;
        case "--shm-size":
          this.shared(value);
          break;
        case "--ulimit":
          this.limit(value.split("=")[0]!, value.slice(value.indexOf("=") + 1));
          break;
        // A pod decides these itself, and its container works the same.
        case "--name":
        case "--hostname":
        case "-h":
        case "--label":
        case "-l":
        case "--platform":
        case "--pull":
        case "--restart":
        case "--user":
        case "-u":
        case "--memory":
        case "-m":
        case "--memory-swap":
        case "--memory-reservation":
        case "--cpus":
        case "--stop-timeout":
        case "--log-driver":
        case "--log-opt":
          break;
        case "--network":
        case "--net":
          if (value === "host") refused.push(`${flag}=host`);
          break;
        case "--cap-add":
          this.capability(value, refused, flag);
          break;
        case "--security-opt":
          this.security(value, refused, flag);
          break;
        case "--device":
        case "--gpus":
        case "--pid":
        case "--ipc":
        case "--userns":
        case "--cgroupns":
        case "--sysctl":
        case "--volumes-from":
        case "--device-cgroup-rule":
        case "--runtime":
          refused.push(eq < 0 ? `${flag} ${value}` : word);
          break;
        default:
          unread.push(eq < 0 ? `${flag} ${value}` : word);
      }
    }
    if (refused.length) this.refuse("runArgs", refused);
    if (unread.length)
      this.warnings.push(
        `\`runArgs\`: ${unread.map((r) => `\`${r}\``).join(", ")} is not applied: it is not an option a pod reads`,
      );
  }

  /** What a debugger is given in a file: a person's own processes can be traced in a pod without either. */
  capability(value: string, refused: string[], flag = "capAdd"): void {
    if (!/^(?:CAP_)?SYS_PTRACE$/i.test(value)) refused.push(`${flag} ${value}`);
  }

  security(value: string, refused: string[], flag = "securityOpt"): void {
    if (
      !/^(?:seccomp[=:]unconfined|label[=:].*|no-new-privileges.*)$/.test(value)
    )
      refused.push(`${flag} ${value}`);
  }

  refuse(field: string, what: readonly string[]): void {
    this.warnings.push(
      `\`${field}\`: ${what.map((r) => `\`${r}\``).join(", ")} is not granted: ${NOT_GRANTED}. Docker inside the container is the \`docker-in-docker\` Feature`,
    );
  }

  read(): ContainerRead {
    const extras: ContainerExtras = {
      ...(this.volumes.size ? { volumes: [...this.volumes.values()] } : {}),
      ...(this.tmpfs.size ? { tmpfs: [...this.tmpfs.values()] } : {}),
      ...(this.shmMib !== undefined ? { shmMib: this.shmMib } : {}),
      ...(Object.keys(this.ulimits).length ? { ulimits: this.ulimits } : {}),
    };
    return { extras, env: this.env, warnings: this.warnings };
  }
}

/** The options of `docker run` that are one word. */
const WITH_NO_VALUE = new Set([
  "--privileged",
  "--init",
  "--rm",
  "--interactive",
  "--tty",
  "--detach",
  "-i",
  "-t",
  "-d",
  "-it",
  "-ti",
  "--no-healthcheck",
  "--publish-all",
  "-P",
]);

const strings = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String);

/** The dev-container file's own container, with what its compose file says of the service. */
export function readContainer(
  raw: Record<string, unknown>,
  service: Record<string, unknown> | undefined,
  o: ConstructorParameters<typeof ContainerReader>[0],
): ContainerRead {
  const c = new ContainerReader(o);
  if (service) {
    for (const v of Array.isArray(service.volumes) ? service.volumes : [])
      if (!isObject(v) || v.repo === undefined)
        c.mount(v, "dockerComposeFile", true);
    for (const t of strings(service.tmpfs)) c.memory(t, "dockerComposeFile");
    c.shared(service.shm_size);
    if (isObject(service.ulimits))
      for (const [name, value] of Object.entries(service.ulimits))
        c.limit(name, value);
    const refused: string[] = [];
    for (const v of strings(service.cap_add))
      c.capability(v, refused, "cap_add");
    for (const v of strings(service.security_opt))
      c.security(v, refused, "security_opt");
    for (const k of ["privileged", "devices", "pid", "gpus", "runtime"])
      if (service[k] !== undefined && service[k] !== false) refused.push(k);
    if (refused.length) c.refuse("dockerComposeFile", refused);
  }
  for (const m of Array.isArray(raw.mounts) ? raw.mounts : [])
    c.mount(m, "mounts");
  if (Array.isArray(raw.runArgs)) c.runArgs(raw.runArgs.map(String));
  const refused: string[] = [];
  for (const v of strings(raw.capAdd)) c.capability(v, refused);
  for (const v of strings(raw.securityOpt)) c.security(v, refused);
  if (raw.privileged === true) refused.push("privileged");
  if (refused.length) c.refuse("devcontainer.json", refused);
  return c.read();
}
