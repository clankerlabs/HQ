import * as path from "node:path";
import * as yaml from "yaml";
import { containerProxy, machineEgress } from "./pod/egress.js";
import {
  NODE_ARCH,
  type ExecResult,
  type ReadinessProbes,
} from "./readiness.js";
import { runtimeOf } from "./runtime/index.js";
import type { ProfileId } from "./profiles.js";

/**
 * `hq where`: ONE PROBE that says what this place can do. A probe, not a guess: it asks the container
 * engines and runs a container to learn whether containers run (an image already on this machine, no
 * network, removed at once); it reads the kubeconfig and asks the cluster's API one anonymous question; it
 * reads the proxy and the CA the engine itself runs with and asks each host of `egress hosts` whether it
 * answers; it reads the markers a sandbox leaves in its environment. It never changes anything: nothing is
 * pulled, written, started that stays, or signed in to, and it prints no value of a variable, no credential
 * of a proxy or of a kubeconfig and nothing of a CA but its path.
 *
 * The facts are discriminated unions, not flags that must agree: an engine is `absent`, `down` or `answers`,
 * a cluster `none`, `unreadable`, `unreachable` or `reachable`, a host's answer one of seven. The
 * recommendation (`recommend`) is a pure function of the facts, which is what the golden reports hold; the
 * probes (`WhereProbes`) are the only door to the world, and the tests inject fakes through it.
 *
 * What it recommends is one of the places of the portability matrix: `docker` (Docker on this machine,
 * the `docker` profile), `kind` (a kind cluster HQ makes here), `kubernetes` (a cluster from the kubeconfig),
 * `in-place` (no container runtime: the sandbox is the environment, `hq sandbox setup`). Each is stated with
 * whether this release builds it; only a place that fits AND is built is recommended. In a cloud sandbox that is
 * `in-place` first (`sandboxOf`), so the answer is the same before and after the setup script starts Docker there.
 */

/** A program of this machine, and everything else the probe reads, as one seam. */
export interface WhereProbes {
  exec: ReadinessProbes["exec"];
  /** The engine's own environment (`HTTPS_PROXY`, `SSL_CERT_FILE`, `KUBECONFIG`, the sandbox markers). */
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** The processor as Node names it (`process.arch`). */
  arch: string;
  /** A text file's content, or undefined when it cannot be read. What is read is parsed for what the report names (a kubeconfig's current server, a CA file's presence) and never printed. */
  readText(file: string): string | undefined;
  /** Does `host` (a DNS name) answer on 443, through `route`? One anonymous TLS handshake, nothing sent. */
  reach(host: string, route: Route, timeoutMs: number): Promise<HostAnswer>;
  /** Does a cluster's API answer at `server` (`https://host:port`)? One anonymous `GET /version`. */
  reachApi(server: string, route: Route, timeoutMs: number): Promise<ApiAnswer>;
}

/** How a probe leaves this machine: the proxy (a URL; never printed with its credentials) and the CA file (a path). */
export interface Route {
  proxy?: string | undefined;
  noProxy?: string | undefined;
  caFile?: string | undefined;
}

/** What one host answered. */
export type HostAnswer =
  | { state: "answers"; via: "direct" | "proxy" }
  | { state: "refused"; status: number }
  | { state: "unresolved" }
  | { state: "unreachable"; reason: string }
  | { state: "timeout" }
  | { state: "untrusted"; reason: string }
  | { state: "unprobed"; reason: string };

/** What a cluster's API answered: an HTTP status of any kind is an answer (401 and 403 are the usual). */
export type ApiAnswer =
  | { state: "answers"; status: number }
  | { state: "unreachable"; reason: string };

type Engine = "docker" | "podman";

/** Whether a container started: from an image that was already here. */
type RunProof =
  | { state: "ran"; image: string }
  | { state: "failed"; image: string; reason: string }
  | { state: "untried"; reason: string };

type EngineFact =
  | { engine: Engine; status: "absent" }
  | { engine: Engine; status: "down"; reason: string }
  | {
      engine: Engine;
      status: "answers";
      version: string;
      rootless: boolean;
      cgroup: "1" | "2" | "unknown";
      /** The version of its compose, or null when it has none. */
      compose: string | null;
      run: RunProof;
    };

type KubeFact =
  | { status: "none"; reason: string }
  | { status: "unreadable"; file: string; reason: string }
  | {
      status: "unreachable";
      file: string;
      context: string;
      server: string;
      reason: string;
    }
  | {
      status: "reachable";
      file: string;
      context: string;
      server: string;
      answered: number;
    };

type EgressFact =
  | { status: "invalid"; reason: string }
  | {
      status: "ok";
      /** The proxy, as a URL without its credentials. */
      proxy: { url: string; from: string; onLoopback: boolean } | null;
      /** A `NO_PROXY` is set (its content is not printed: it can name private hosts). */
      noProxy: boolean;
      ca: {
        file: string;
        from: string;
        status: "readable" | "missing";
      } | null;
    };

type HostsFact =
  | { status: "skipped"; reason: string }
  | {
      status: "probed";
      /** The host the list is of: its id. */
      of: string;
      /** `host-file`: `--host`'s file; `profile-default`: no file was named, so the host `hq init host --profile docker` writes. */
      from: "host-file" | "profile-default";
      answering: number;
      /** The names that were asked (wildcard lines are not). */
      asked: number;
      results: { host: string; why: string[]; answer: HostAnswer }[];
    };

export type HomeFact =
  | { survives: "yes"; marker: null }
  | { survives: "no" | "unknown"; marker: SandboxMarker; evidence: string };

type SandboxMarker = "claude-code-cloud" | "github-actions" | "ci";

type BrowserFact =
  | { status: "here"; why: string }
  | { status: "none"; why: string };

interface MachineFact {
  os: string;
  /** Node's name for the processor. */
  arch: string;
  /** The architecture the images are built for, or null when they are not built for this processor. */
  imageArch: "amd64" | "arm64" | null;
  /** `/etc/os-release`'s `ID` and `VERSION_ID`, or null. */
  distribution: {
    id: string;
    version: string | null;
    debianLike: boolean;
  } | null;
  /** `net.ipv4.ip_unprivileged_port_start`, or null when it cannot be read. */
  unprivilegedPortStart: number | null;
}

type Place = "docker" | "kind" | "kubernetes" | "in-place";

/** One place, as these facts see it. `recommended` is at most one. */
interface Option {
  place: Place;
  status: "recommended" | "fits" | "not-built" | "not-here";
  reason: string;
}

type Recommendation =
  | {
      place: Place;
      /** The profile `hq init host` writes for it; null for `in-place`, which is a script, not a host. */
      profile: ProfileId | null;
      why: string;
      next: string[];
      notes: string[];
      options: Option[];
    }
  | {
      place: "none";
      why: string;
      next: string[];
      notes: string[];
      options: Option[];
    };

/**
 * Whether this place is a cloud sandbox whose environment is the setup script's: the platform says so (a home
 * folder that does not survive), or the script has run here (its record is on the disk, whatever the platform).
 * It does not change while a session runs, where a daemon the script starts does: so it decides the place.
 */
export type SandboxFact =
  | { is: "no" }
  /** `evidence`: the platform's variable or the record's path. `setUp`: the setup script has run here. */
  | { is: "yes"; evidence: string; setUp: boolean };

export interface WhereReport {
  machine: MachineFact;
  engines: EngineFact[];
  kubernetes: KubeFact;
  egress: EgressFact;
  hosts: HostsFact;
  home: HomeFact;
  sandbox: SandboxFact;
  browser: BrowserFact;
  recommendation: Recommendation;
}

/** How long one probe may take. */
const PROBE_MS = 10_000;
/** How long a container may take to start and end. */
const RUN_MS = 30_000;
/** How long one host may take to answer. */
const HOST_MS = 6_000;
/** How many hosts are asked at once. */
const HOSTS_AT_ONCE = 8;
/** How many local images are tried before saying a container did not run. */
const IMAGES_TRIED = 3;

const firstLine = (s: string): string =>
  s.trim().split("\n")[0]?.trim() || "(no output)";

// ---------------------------------------------------------------------------------------------------
// The machine

function machineFact(p: WhereProbes): MachineFact {
  const release =
    p.platform === "linux" ? p.readText("/etc/os-release") : undefined;
  const field = (name: string): string | undefined => {
    const m = new RegExp(`^${name}=(.*)$`, "m").exec(release ?? "");
    return m?.[1]?.trim().replace(/^["']|["']$/g, "") || undefined;
  };
  const id = field("ID");
  const like = `${id ?? ""} ${field("ID_LIKE") ?? ""}`.split(/\s+/);
  const start = Number(
    p.readText("/proc/sys/net/ipv4/ip_unprivileged_port_start")?.trim(),
  );
  return {
    os: p.platform,
    arch: p.arch,
    imageArch: NODE_ARCH[p.arch] ?? null,
    distribution: id
      ? {
          id,
          version: field("VERSION_ID") ?? null,
          debianLike: like.includes("debian") || like.includes("ubuntu"),
        }
      : null,
    unprivilegedPortStart: Number.isInteger(start) ? start : null,
  };
}

// ---------------------------------------------------------------------------------------------------
// The container engines

/** `15kB`, `597 MB`, `1.2GB` as bytes; undefined for anything else. */
function sizeBytes(text: string): number | undefined {
  const m = /^([\d.]+)\s*([kKMGT]?)i?B$/.exec(text.trim());
  if (!m) return undefined;
  const unit = { "": 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2]!]!;
  return Number(m[1]) * unit;
}

/** The images already on this machine, smallest first (a tag-less one cannot be named, and is left out). */
async function localImages(p: WhereProbes, engine: Engine): Promise<string[]> {
  const r = await p.exec(
    engine,
    ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}\t{{.Size}}"],
    PROBE_MS,
  );
  if (r.code !== 0) return [];
  return r.out
    .split("\n")
    .map((l) => l.split("\t"))
    .filter(
      (c): c is [string, string] =>
        c.length === 2 && !c[0]!.includes("<none>") && c[0]!.trim() !== "",
    )
    .map(([ref, size]) => ({
      ref: ref.trim(),
      bytes: sizeBytes(size) ?? Infinity,
    }))
    .sort((a, b) => a.bytes - b.bytes || a.ref.localeCompare(b.ref))
    .map((i) => i.ref);
}

/**
 * The engine's report that the probe's own entrypoint is absent from the image: runc says
 * `exec: "/bin/sh": stat /bin/sh: no such file or directory`, crun says
 * ``executable file `/bin/sh` not found in $PATH``. The docker CLI maps EVERY daemon error that holds
 * "no such file or directory" or "executable file not found" to 127 (a missing device, a missing
 * `runc`, a broken shim), and those start nothing, so only a message that names `/bin/sh` counts.
 */
const SHELL_MISSING =
  /exec: "?\/bin\/sh"?|stat \/bin\/sh|\/bin\/sh[`'"]? not found/i;

/**
 * Did the engine start a container? Exit 0 is yes. An image that holds no shell makes the engine
 * report the missing `/bin/sh` (126 or 127) AFTER it has made and started the container, which is
 * the proof asked for; anything else (a refused cgroup, a mount, a missing device or OCI runtime, a
 * foreign-architecture image, the daemon) is a failure with its first line.
 */
function ranContainer(r: ExecResult): "ran" | { failed: string } {
  if (r.timedOut) return { failed: `did not finish in ${RUN_MS / 1000} s` };
  if (r.code === 0) return "ran";
  const text = r.err;
  if ((r.code === 126 || r.code === 127) && SHELL_MISSING.test(text))
    return "ran";
  return { failed: firstLine(text) };
}

async function runProof(p: WhereProbes, engine: Engine): Promise<RunProof> {
  const images = (await localImages(p, engine)).slice(0, IMAGES_TRIED);
  if (images.length === 0)
    return {
      state: "untried",
      reason: `no image is on this machine to start a container from, and the probe pulls nothing (\`${engine} pull\` one, or \`hq host images\`, then run it again)`,
    };
  let last: RunProof = { state: "untried", reason: "" };
  for (const image of images) {
    const r = await p.exec(
      engine,
      [
        "run",
        "--rm",
        "--pull=never",
        "--network",
        "none",
        "--entrypoint",
        "/bin/sh",
        image,
        "-c",
        "true",
      ],
      RUN_MS,
    );
    const outcome = ranContainer(r);
    if (outcome === "ran") return { state: "ran", image };
    last = { state: "failed", image, reason: outcome.failed };
  }
  return last;
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function engineFact(p: WhereProbes, engine: Engine): Promise<EngineFact> {
  const info = await p.exec(
    engine,
    engine === "docker"
      ? ["info", "--format", "{{json .}}"]
      : ["info", "--format", "json"],
    PROBE_MS,
  );
  if (info.code === 127) return { engine, status: "absent" };
  if (info.timedOut)
    return {
      engine,
      status: "down",
      reason: `\`${engine} info\` did not answer in ${PROBE_MS / 1000} s`,
    };
  const doc = info.code === 0 ? parseJson(info.out) : undefined;
  if (!doc)
    return {
      engine,
      status: "down",
      reason:
        info.code === 0
          ? `\`${engine} info\` printed no JSON`
          : firstLine(info.err || info.out),
    };
  let version: string;
  let rootless: boolean;
  let cgroup: "1" | "2" | "unknown";
  if (engine === "docker") {
    version = String(doc.ServerVersion ?? "unknown");
    const options = Array.isArray(doc.SecurityOptions)
      ? doc.SecurityOptions.map(String)
      : [];
    rootless = options.some((o) => o.includes("rootless"));
    cgroup =
      doc.CgroupVersion === "1" || doc.CgroupVersion === "2"
        ? doc.CgroupVersion
        : "unknown";
  } else {
    const host = (doc.host ?? {}) as Record<string, unknown>;
    const security = (host.security ?? {}) as Record<string, unknown>;
    const v = (doc.version ?? {}) as Record<string, unknown>;
    version = String(v.Version ?? "unknown");
    rootless = security.rootless === true;
    cgroup =
      host.cgroupVersion === "v1"
        ? "1"
        : host.cgroupVersion === "v2"
          ? "2"
          : "unknown";
  }
  const compose = await p.exec(
    engine,
    engine === "docker"
      ? ["compose", "version", "--short"]
      : ["compose", "version"],
    PROBE_MS,
  );
  return {
    engine,
    status: "answers",
    version,
    rootless,
    cgroup,
    compose: compose.code === 0 ? firstLine(compose.out || compose.err) : null,
    run: await runProof(p, engine),
  };
}

// ---------------------------------------------------------------------------------------------------
// The cluster

interface Kubeconfig {
  "current-context"?: string;
  contexts?: { name: string; context?: { cluster?: string } }[];
  clusters?: { name: string; cluster?: { server?: string } }[];
}

async function kubeFact(p: WhereProbes, route: Route): Promise<KubeFact> {
  const listed = (p.env.KUBECONFIG ?? "")
    .split(path.delimiter)
    .filter((f) => f.trim() !== "");
  const files =
    listed.length > 0
      ? listed
      : p.env.HOME
        ? [path.join(p.env.HOME, ".kube", "config")]
        : [];
  if (files.length === 0)
    return {
      status: "none",
      reason: "no kubeconfig: set KUBECONFIG, or write ~/.kube/config",
    };
  // kubectl merges the files: the first to set the current context wins, and a name is found in any of them.
  const docs: Kubeconfig[] = [];
  let first: string | undefined;
  for (const file of files) {
    const text = p.readText(file);
    if (text === undefined) continue;
    first ??= file;
    try {
      docs.push((yaml.parse(text) ?? {}) as Kubeconfig);
    } catch {
      return {
        status: "unreadable",
        file,
        reason: "the file is not YAML",
      };
    }
  }
  if (first === undefined)
    return {
      status: "none",
      reason: `no kubeconfig: ${files.join(path.delimiter)} does not exist`,
    };
  const file = first;
  const context = docs.map((d) => d["current-context"]).find((c) => !!c);
  if (!context)
    return {
      status: "unreadable",
      file,
      reason: "the kubeconfig has no current context",
    };
  const cluster = docs
    .flatMap((d) => d.contexts ?? [])
    .find((c) => c.name === context)?.context?.cluster;
  const server = docs
    .flatMap((d) => d.clusters ?? [])
    .find((c) => c.name === cluster)?.cluster?.server;
  if (!server)
    return {
      status: "unreadable",
      file,
      reason: `the context ${context} names no cluster with a server`,
    };
  let origin: string;
  try {
    const u = new URL(server);
    origin = `${u.protocol}//${u.host}`;
  } catch {
    return {
      status: "unreadable",
      file,
      reason: `the context ${context}'s server is not a URL`,
    };
  }
  const answer = await p.reachApi(origin, route, PROBE_MS);
  return answer.state === "answers"
    ? {
        status: "reachable",
        file,
        context,
        server: origin,
        answered: answer.status,
      }
    : {
        status: "unreachable",
        file,
        context,
        server: origin,
        reason: answer.reason,
      };
}

// ---------------------------------------------------------------------------------------------------
// The egress

/** The proxy as a URL with no credentials. */
function withoutCredentials(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "(not a URL)";
  }
}

/** What the engine's own environment holds, and the route a probe takes from it. */
function egressOf(env: NodeJS.ProcessEnv): {
  fact: EgressFact;
  route: Route;
} {
  let e: ReturnType<typeof machineEgress>;
  try {
    e = machineEgress(
      { id: "this machine", transport: { provider: "local" } },
      env,
    );
  } catch (err) {
    return {
      fact: { status: "invalid", reason: (err as Error).message },
      route: {},
    };
  }
  const via = containerProxy(e);
  const from = (names: readonly string[]): string =>
    names.find((n) => env[n]?.trim() === e.caFile) ?? names[0]!;
  return {
    fact: {
      status: "ok",
      proxy: e.proxy
        ? {
            url: withoutCredentials(e.proxy.url),
            from: e.proxy.from,
            onLoopback: via?.viaMachine === true,
          }
        : null,
      noProxy: e.noProxy !== undefined,
      ca: e.caFile
        ? {
            file: e.caFile,
            from: from(["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]),
            status: "readable",
          }
        : null,
    },
    route: {
      ...(e.proxy ? { proxy: e.proxy.url } : {}),
      ...(e.noProxy ? { noProxy: e.noProxy } : {}),
      ...(e.caFile ? { caFile: e.caFile } : {}),
    },
  };
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++)
      out[i] = await fn(items[i]!);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

/** Ask each host of the list whether it answers: wildcard lines are not names, and are not asked. */
async function hostsFact(
  p: WhereProbes,
  route: Route,
  of: string,
  from: "host-file" | "profile-default",
  list: readonly { host: string; why: string[] }[],
): Promise<HostsFact> {
  const results = await mapLimit(list, HOSTS_AT_ONCE, async (h) => ({
    host: h.host,
    why: h.why,
    answer: h.host.startsWith("*.")
      ? ({
          state: "unprobed",
          reason: "a wildcard line: ask a name under it",
        } as HostAnswer)
      : await p.reach(h.host, route, HOST_MS),
  }));
  const asked = results.filter((r) => r.answer.state !== "unprobed");
  return {
    status: "probed",
    of,
    from,
    asked: asked.length,
    answering: asked.filter((r) => r.answer.state === "answers").length,
    results,
  };
}

// ---------------------------------------------------------------------------------------------------
// The sandbox, and a browser

const truthy = (v: string | undefined): boolean =>
  v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";

/**
 * Where the home folder does not survive: a sandbox says so in its environment. The markers are the ones
 * checked against a real platform (a Claude Code cloud session sets `CLAUDE_CODE_REMOTE`; GitHub Actions sets
 * `GITHUB_ACTIONS`, and `RUNNER_ENVIRONMENT` tells a runner it hosts from one you run); the generic `CI` says
 * a CI service runs this, and not whether the machine is kept. A platform with no marker the probe knows
 * reads as none.
 */
export function homeOf(env: NodeJS.ProcessEnv): HomeFact {
  if (truthy(env.CLAUDE_CODE_REMOTE))
    return {
      survives: "no",
      marker: "claude-code-cloud",
      evidence: "CLAUDE_CODE_REMOTE",
    };
  if (truthy(env.GITHUB_ACTIONS))
    return env.RUNNER_ENVIRONMENT === "github-hosted"
      ? {
          survives: "no",
          marker: "github-actions",
          evidence: "GITHUB_ACTIONS, RUNNER_ENVIRONMENT=github-hosted",
        }
      : {
          survives: "unknown",
          marker: "github-actions",
          evidence: "GITHUB_ACTIONS",
        };
  if (truthy(env.CI))
    return { survives: "unknown", marker: "ci", evidence: "CI" };
  return { survives: "yes", marker: null };
}

/** The folder the sandbox's setup script keeps its record in (`HQ_SANDBOX_STATE` moves it). */
const SANDBOX_STATE = "/var/lib/hq-sandbox";

/** Is this a cloud sandbox? The platform's own marker first, else the record the setup script leaves. */
export function sandboxOf(
  p: Pick<WhereProbes, "env" | "readText">,
): SandboxFact {
  const home = homeOf(p.env);
  const record = path.join(
    p.env.HQ_SANDBOX_STATE || SANDBOX_STATE,
    "last.json",
  );
  const setUp = p.readText(record) !== undefined;
  // A CI runner's marker says how long the machine lives, not that a script set it up: Docker there is the job's own.
  if (home.marker === "claude-code-cloud")
    return { is: "yes", evidence: home.evidence, setUp };
  return setUp ? { is: "yes", evidence: record, setUp } : { is: "no" };
}

/** Can a person's browser open an address of this machine? A desktop session, and no sandbox or remote shell. */
function browserFact(p: WhereProbes, home: HomeFact): BrowserFact {
  if (home.marker !== null && home.survives === "no")
    return {
      status: "none",
      why: `${home.marker} is a sandbox with no screen of its own`,
    };
  if (p.env.SSH_CONNECTION || p.env.SSH_TTY)
    return {
      status: "none",
      why: "this is a remote shell: the browser is on the other end",
    };
  if (p.platform === "darwin" || p.platform === "win32")
    return { status: "here", why: `a ${p.platform} desktop` };
  if (p.env.DISPLAY || p.env.WAYLAND_DISPLAY)
    return {
      status: "here",
      why: "DISPLAY or WAYLAND_DISPLAY is set",
    };
  return { status: "none", why: "no display is set" };
}

// ---------------------------------------------------------------------------------------------------
// The recommendation

/** The default id of the profile on this machine (`hq init host --profile docker` writes `.hq/hosts/local.yml`). */
export const THIS_MACHINE_HOST = "local";

const answering = (
  e: EngineFact,
): e is Extract<EngineFact, { status: "answers" }> => e.status === "answers";

function describeEngine(e: EngineFact): string {
  switch (e.status) {
    case "absent":
      return `no \`${e.engine}\` command`;
    case "down":
      return `\`${e.engine}\` does not answer (${e.reason})`;
    case "answers":
      return `${e.engine} ${e.version} answers`;
  }
}

function recommend(f: Omit<WhereReport, "recommendation">): Recommendation {
  const docker = f.engines.find((e) => e.engine === "docker");
  const podman = f.engines.find((e) => e.engine === "podman");
  const options: Option[] = [];

  // docker: Docker Engine with compose, and a container that started (or none tried, which is said).
  let dockerFits = false;
  if (docker && answering(docker)) {
    if (docker.run.state === "failed")
      options.push({
        place: "docker",
        status: "not-here",
        reason: `Docker ${docker.version} answers and a container did not start from ${docker.run.image} (${docker.run.reason})`,
      });
    else if (docker.compose === null)
      options.push({
        place: "docker",
        status: "not-here",
        reason: `Docker ${docker.version} answers, with no compose plugin (\`docker compose\`): install it`,
      });
    else {
      dockerFits = true;
      options.push({
        place: "docker",
        status: runtimeOf({ runtime: "compose" }).built ? "fits" : "not-built",
        reason:
          docker.run.state === "ran"
            ? `Docker ${docker.version} with compose ${docker.compose} started a container (${docker.run.image})`
            : `Docker ${docker.version} with compose ${docker.compose} answers; a container was not tried: ${docker.run.reason}`,
      });
    }
  } else {
    options.push({
      place: "docker",
      status: "not-here",
      reason:
        podman && answering(podman)
          ? `no Docker (${docker ? describeEngine(docker) : "no engine probed"}); Podman ${podman.version} answers, and this release runs pods with Docker Engine only`
          : docker
            ? `${describeEngine(docker)}, and no other container engine answers`
            : "no container engine was probed",
    });
  }

  // kind: HQ makes a cluster in Docker; the node's kubelet runs only on cgroup v2.
  const kubeRuntime = runtimeOf({ runtime: "kubernetes" });
  if (!docker || !answering(docker) || !dockerFits)
    options.push({
      place: "kind",
      status: "not-here",
      reason:
        "a kind cluster is made in Docker, and Docker does not run containers here",
    });
  else if (docker.cgroup !== "2")
    options.push({
      place: "kind",
      status: "not-here",
      reason: `a kind node's kubelet runs only on cgroup v2, and Docker here is on cgroup ${docker.cgroup === "1" ? "v1" : "of an unknown version"}`,
    });
  else
    options.push({
      place: "kind",
      status: kubeRuntime.built ? "fits" : "not-built",
      reason: kubeRuntime.built
        ? "Docker is on cgroup v2: a kind cluster can be made here"
        : `Docker is on cgroup v2, so kind could run; ${kubeRuntime.notBuilt}`,
    });

  // kubernetes: a cluster from the kubeconfig that answers.
  const kube = f.kubernetes;
  options.push(
    kube.status === "reachable"
      ? {
          place: "kubernetes",
          status: kubeRuntime.built ? "fits" : "not-built",
          reason: kubeRuntime.built
            ? `the context ${kube.context} answers at ${kube.server}`
            : `the context ${kube.context} answers at ${kube.server}; ${kubeRuntime.notBuilt}`,
        }
      : {
          place: "kubernetes",
          status: "not-here",
          reason:
            kube.status === "unreachable"
              ? `the context ${kube.context} does not answer at ${kube.server} (${kube.reason})`
              : kube.reason,
        },
  );

  // in-place: the sandbox itself; its script needs apt.
  const dist = f.machine.distribution;
  options.push(
    f.machine.os === "linux" && dist?.debianLike
      ? {
          place: "in-place",
          status: "fits",
          reason: `${dist.id}${dist.version ? ` ${dist.version}` : ""} has apt: the sandbox itself can be the environment, with no isolation between repositories`,
        }
      : {
          place: "in-place",
          status: "not-here",
          reason: `the setup script needs a Debian or Ubuntu system with apt, and this is ${dist ? dist.id : f.machine.os}`,
        },
  );

  const notes = notesOf(f, docker);
  // In a sandbox the environment is the setup script's, whether or not its daemon is up at the moment of asking.
  const order: readonly Exclude<Place, "kind">[] =
    f.sandbox.is === "yes"
      ? ["in-place", "docker", "kubernetes"]
      : ["docker", "kubernetes", "in-place"];
  const pick = order
    .map((place) => options.find((o) => o.place === place)!)
    .find((o) => o.status === "fits");
  if (!pick) {
    return {
      place: "none",
      why: "nothing here fits a place this release builds",
      next: [
        "use a server you have: `hq init host --id <id> --profile ssh --address <ip> --email <contact> --zone <zone>`",
        "or a machine with Docker Engine and its compose plugin, or a Debian or Ubuntu sandbox for `hq sandbox setup`",
      ],
      notes,
      options,
    };
  }
  pick.status = "recommended";
  switch (pick.place) {
    case "docker":
      return {
        place: "docker",
        profile: "docker",
        why: pick.reason,
        next: [
          `\`hq init host --profile docker${f.home.survives === "no" ? " --state ephemeral" : ""}\` writes .hq/hosts/${THIS_MACHINE_HOST}.yml`,
          `\`hq doctor --host ${THIS_MACHINE_HOST}\` checks this machine against it`,
        ],
        notes,
        options,
      };
    case "in-place":
      return {
        place: "in-place",
        profile: null,
        why:
          f.sandbox.is === "yes"
            ? `this is a cloud sandbox (${f.sandbox.evidence}); ${pick.reason}`
            : `${pick.reason}; no container engine here runs containers`,
        next:
          f.sandbox.is === "yes" && f.sandbox.setUp
            ? [
                "`hq status --brief` says what the setup script left for later here",
                "`bash .hq/sandbox-setup.sh --in <repository> <command>` runs a command there, with its env file",
              ]
            : [
                "`hq sandbox setup --out .hq/sandbox-setup.sh` renders the sandbox's setup script (the platform runs it)",
              ],
        notes,
        options,
      };
    default:
      // kubernetes: reached only when its runtime is built, which no release has said yet.
      return {
        place: "kubernetes",
        profile: "kubernetes",
        why: pick.reason,
        next: ["`hq profiles` shows the profile"],
        notes,
        options,
      };
  }
}

function notesOf(
  f: Omit<WhereReport, "recommendation">,
  docker: EngineFact | undefined,
): string[] {
  const notes: string[] = [];
  if (f.egress.status === "ok" && f.egress.proxy) {
    const p = f.egress.proxy;
    notes.push(
      `the network is reached through ${p.url} (${p.from})${
        p.onLoopback
          ? ": it is on this machine's loopback, so a container reaches it as host.docker.internal"
          : ""
      }${f.egress.ca ? `, with the CA file ${f.egress.ca.file} (${f.egress.ca.from})` : ""}; builds and pods are given both`,
    );
  }
  if (f.egress.status === "ok" && f.egress.ca?.status === "missing")
    notes.push(`the CA file ${f.egress.ca.file} does not exist`);
  if (f.egress.status === "invalid") notes.push(f.egress.reason);
  if (f.hosts.status === "probed") {
    const down = f.hosts.results.filter(
      (r) => r.answer.state !== "answers" && r.answer.state !== "unprobed",
    );
    if (down.length > 0) {
      const names = down.slice(0, 5).map((r) => r.host);
      const more = down.length > 5 ? ", …" : "";
      const list =
        f.hosts.from === "host-file"
          ? `\`hq egress hosts --host ${f.hosts.of}\``
          : `\`hq egress hosts --host ${f.hosts.of}\` (once \`hq init host --profile docker\` has written that host)`;
      notes.push(
        `${down.length} of ${f.hosts.asked} hosts of \`${f.hosts.of}\` do not answer (${names.join(", ")}${more}): ${list} prints the list for an allowlist`,
      );
    }
  }
  if (f.sandbox.is === "yes" && docker && answering(docker))
    notes.push(
      `Docker answers here too: a \`docker\` host can be tried in this sandbox (\`hq init host --profile docker --state ephemeral\`), and it ends with the sandbox`,
    );
  if (f.home.survives === "no")
    notes.push(
      `the home folder does not survive here (${f.home.marker}): a host's state is \`ephemeral\` here (it ends with the run: \`--state ephemeral\`), and what is not pushed is lost with the sandbox`,
    );
  if (
    docker &&
    answering(docker) &&
    docker.rootless &&
    f.machine.unprivilegedPortStart !== null &&
    f.machine.unprivilegedPortStart > 80
  )
    notes.push(
      `Docker is rootless and this machine lets only ports from ${f.machine.unprivilegedPortStart} be published: the host's names answer on port 80, so write the host with \`--port <port>\`, or lower \`net.ipv4.ip_unprivileged_port_start\``,
    );
  if (f.browser.status === "none")
    notes.push(
      `no browser here, since ${f.browser.why}: the GitHub App's link opens on any other device, and its sealed code comes back here`,
    );
  return notes;
}

// ---------------------------------------------------------------------------------------------------
// The report

export interface WhereInput {
  probes: WhereProbes;
  /** The hosts to ask, from `egress hosts`; null: none are asked (and the reason says why). */
  hosts:
    | {
        of: string;
        from: "host-file" | "profile-default";
        list: readonly { host: string; why: string[] }[];
      }
    | { skipped: string };
}

export async function gatherWhere(input: WhereInput): Promise<WhereReport> {
  const p = input.probes;
  const { fact: egress, route } = egressOf(p.env);
  const [engines, kubernetes] = await Promise.all([
    Promise.all((["docker", "podman"] as const).map((e) => engineFact(p, e))),
    kubeFact(p, route),
  ]);
  // The CA file's own path is checked here, where the probes' reader is (a path of this machine).
  const checked: EgressFact =
    egress.status === "ok" && egress.ca
      ? {
          ...egress,
          ca: {
            ...egress.ca,
            status:
              p.readText(egress.ca.file) === undefined ? "missing" : "readable",
          },
        }
      : egress;
  const hosts: HostsFact =
    "skipped" in input.hosts
      ? { status: "skipped", reason: input.hosts.skipped }
      : checked.status === "invalid"
        ? {
            status: "skipped",
            reason:
              "the proxy or the CA of this machine's environment is refused (see egress)",
          }
        : await hostsFact(
            p,
            route,
            input.hosts.of,
            input.hosts.from,
            input.hosts.list,
          );
  const home = homeOf(p.env);
  const facts = {
    machine: machineFact(p),
    engines,
    kubernetes,
    egress: checked,
    hosts,
    home,
    sandbox: sandboxOf(p),
    browser: browserFact(p, home),
  };
  return { ...facts, recommendation: recommend(facts) };
}

// ---------------------------------------------------------------------------------------------------
// The words

function answerWords(a: HostAnswer): string {
  switch (a.state) {
    case "answers":
      return `answers${a.via === "proxy" ? " through the proxy" : ""}`;
    case "refused":
      return `the proxy refused it (HTTP ${a.status})`;
    case "unresolved":
      return "the name does not resolve";
    case "unreachable":
      return `unreachable (${a.reason})`;
    case "timeout":
      return `no answer in ${HOST_MS / 1000} s`;
    case "untrusted":
      return `its certificate is not trusted (${a.reason})`;
    case "unprobed":
      return a.reason;
  }
}

function engineWords(e: EngineFact): string {
  switch (e.status) {
    case "absent":
      return `${e.engine}: not installed`;
    case "down":
      return `${e.engine}: installed, and it does not answer (${e.reason})`;
    case "answers": {
      const run =
        e.run.state === "ran"
          ? `started a container (${e.run.image})`
          : e.run.state === "failed"
            ? `a container did not start from ${e.run.image} (${e.run.reason})`
            : `a container was not tried (${e.run.reason})`;
      return `${e.engine} ${e.version}: answers, ${e.rootless ? "rootless" : "rootful"}, cgroup v${e.cgroup === "unknown" ? "?" : e.cgroup}, ${e.compose ? `compose ${e.compose}` : "no compose"}; ${run}`;
    }
  }
}

export function renderWhere(r: WhereReport): string {
  const out: string[] = [];
  const m = r.machine;
  out.push(
    `this machine: ${m.os} ${m.arch}${m.distribution ? ` (${m.distribution.id}${m.distribution.version ? ` ${m.distribution.version}` : ""})` : ""}, ${m.imageArch ? `images are built for ${m.imageArch}` : "images are not built for this processor"}`,
  );
  for (const e of r.engines) out.push(`  ${engineWords(e)}`);
  out.push(
    `kubernetes: ${
      r.kubernetes.status === "reachable"
        ? `context ${r.kubernetes.context} answers at ${r.kubernetes.server} (HTTP ${r.kubernetes.answered})`
        : r.kubernetes.status === "unreachable"
          ? `context ${r.kubernetes.context} does not answer at ${r.kubernetes.server} (${r.kubernetes.reason})`
          : r.kubernetes.reason
    }`,
  );
  if (r.egress.status === "invalid") out.push(`egress: ${r.egress.reason}`);
  else {
    const e = r.egress;
    out.push(
      `egress: ${
        e.proxy
          ? `proxy ${e.proxy.url} (${e.proxy.from})${e.proxy.onLoopback ? ", on this machine's loopback" : ""}${e.noProxy ? ", with a NO_PROXY" : ""}`
          : "no proxy"
      }; ${e.ca ? `CA file ${e.ca.file} (${e.ca.from}${e.ca.status === "missing" ? ", missing" : ""})` : "no CA file"}`,
    );
  }
  if (r.hosts.status === "skipped")
    out.push(`  hosts: not asked (${r.hosts.reason})`);
  else {
    const h = r.hosts;
    out.push(
      `  hosts of \`${h.of}\`${h.from === "profile-default" ? " (the host `hq init host --profile docker` writes)" : ""}: ${h.answering} of ${h.asked} answer`,
    );
    for (const x of h.results)
      if (x.answer.state !== "answers" && x.answer.state !== "unprobed")
        out.push(`    ${x.host}: ${answerWords(x.answer)}`);
  }
  out.push(
    `home folder: ${
      r.home.survives === "yes"
        ? "kept (no sandbox marker)"
        : r.home.survives === "no"
          ? `does not survive (${r.home.marker}: ${r.home.evidence})`
          : `unknown (${r.home.marker}: ${r.home.evidence})`
    }`,
  );
  if (r.sandbox.is === "yes")
    out.push(
      `sandbox: yes (${r.sandbox.evidence}), ${r.sandbox.setUp ? "and its setup script has run" : "and no setup script has run here"}`,
    );
  out.push(
    `browser: ${r.browser.status === "here" ? "can open this machine's addresses" : "none here"}: ${r.browser.why}`,
  );
  out.push("");
  const rec = r.recommendation;
  out.push(
    rec.place === "none"
      ? `recommended: nothing yet (${rec.why})`
      : `recommended: ${rec.place}${rec.profile ? `, profile ${rec.profile}` : ""} (${rec.why})`,
  );
  rec.next.forEach((n, i) => out.push(`  ${i + 1}. ${n}`));
  if (rec.notes.length > 0) {
    out.push("to know:");
    for (const n of rec.notes) out.push(`  - ${n}`);
  }
  out.push("the other places:");
  for (const o of rec.options)
    if (o.status !== "recommended")
      out.push(`  ${o.place}: ${o.status}, ${o.reason}`);
  return out.join("\n");
}
