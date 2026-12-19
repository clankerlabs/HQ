import { spawn } from "node:child_process";
import type { HostSpec } from "./schema/host.js";
import { secretName } from "./schema/refs.js";
import type { TailscaleCli } from "./host/tailnet.js";
import type { ProbeTcp } from "./host/probe.js";
import type { FetchLike } from "./providers/ingress/cloudflare-tunnel.js";
import { signV4 } from "./providers/secrets/aws-sigv4.js";
import { FactorySecrets } from "./providers/secrets/factory-secrets.js";
import { hostSecretNames } from "./host/engine.js";
import { runtimeOf } from "./runtime/index.js";
import {
  engineProblems,
  engineRequirement,
  infoFormat,
  parseInfo,
  publishedPorts,
} from "./runtime/compose/engine.js";
import { usesPrivateNetwork } from "./providers/access/index.js";
import { kindClusterOf, kindNodeContainer } from "./providers/machine/kind.js";
import { kubeTargetOf } from "./transport/kubeconfig.js";
import {
  READINESS_CHECKS,
  profilesOf,
  type Arch,
  type ProfileId,
  type ReadinessCheckId,
} from "./profiles.js";

/**
 * The readiness section of `doctor --host <id>`: what the host's profile needs from the machine `hq` runs on
 * and from the accounts it names, checked before a verb would need it. The checks are the profile's
 * (`profiles.ts`, `checks`), one line each:
 *
 *   ok       it answers
 *   missing  a program or a credential is not there
 *   failed   it is there, and the probe failed
 *   warning  it answers, with something to know
 *   skip     not checked, and why
 *
 * Never a billed call: the only network reads are a TCP connect to a server you run, one read of the Hetzner
 * API (its locations) and AWS's GetCallerIdentity, which neither vendor charges for. No store is opened (a
 * bucket read is a metered request, and the store on this machine needs the infrastructure binary): the
 * secret names are checked only where they are already in this process (`secrets.provider: factory-secrets`),
 * and `setup plan` opens the store otherwise. Every probe has 10 seconds.
 */

type ReadinessStatus = "ok" | "missing" | "failed" | "warning" | "skip";

interface ReadinessLine {
  check: ReadinessCheckId;
  status: ReadinessStatus;
  /** A `missing` or `failed` line of a required check makes the host not ready (exit 1). */
  required: boolean;
  message: string;
}

export interface ReadinessReport {
  host: string;
  /** The profiles the host spec is (`kind` is the one whose machine is `kind`). */
  profiles: ProfileId[];
  lines: ReadinessLine[];
  ok: boolean;
}

export interface ExecResult {
  /** 127 when the program is not installed. */
  code: number;
  out: string;
  err: string;
  timedOut?: boolean;
}

/** What the checks reach the world through. Tests inject fakes; `defaultProbes` binds the real ones. */
export interface ReadinessProbes {
  /** A program on this machine, killed after `timeoutMs`. */
  exec(
    cmd: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<ExecResult>;
  tailscale: TailscaleCli;
  probeTcp: ProbeTcp;
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
  /** This machine's processor, as Node names it (`process.arch`). */
  arch: string;
  now: () => Date;
  /** How long one probe may take. Default `PROBE_TIMEOUT_MS`; tests shorten it. */
  timeoutMs?: number;
}

/** How long one probe may take. */
const PROBE_TIMEOUT_MS = 10_000;

const TIMED_OUT = Symbol("timed out");

/** `p`, or `TIMED_OUT` once `ms` has passed. */
async function within<T>(
  p: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

const limit = (p: ReadinessProbes) => p.timeoutMs ?? PROBE_TIMEOUT_MS;
const secs = (p: ReadinessProbes) => limit(p) / 1000;

const firstLine = (s: string) =>
  s.trim().split("\n")[0]?.trim() || "(no output)";

/** Node's names for the processors the images know. */
export const NODE_ARCH: Record<string, Arch> = {
  x64: "amd64",
  arm64: "arm64",
};

type Check = (
  spec: HostSpec,
  p: ReadinessProbes,
  supported: readonly Arch[],
) => Promise<Omit<ReadinessLine, "check">>;

const engine: Check = async (spec, p) => {
  const e = engineRequirement(spec.containerEngine);
  // `runAs: root` reaches the engine through sudo, as the converge does.
  const root = spec.transport.local?.runAs === "root";
  const [cmd, ...pre] = root ? ["sudo", "-n", e.binary] : [e.binary];
  const info = await p.exec(
    cmd!,
    [...pre, "info", "--format", infoFormat(spec.containerEngine)],
    limit(p),
  );
  if (info.code === 127) {
    const other = e.other;
    const there = await p.exec(other, ["--version"], limit(p));
    return {
      status: "missing",
      required: true,
      message:
        there.code === 0
          ? `no \`${e.binary}\` command on this machine, which has \`${other}\`: set \`containerEngine: ${other}\` in the host spec, or install ${e.install}`
          : `no \`${e.binary}\` command on this machine: install ${e.install}`,
    };
  }
  if (info.timedOut)
    return {
      status: "failed",
      required: true,
      message: `\`${e.binary} info\` did not answer in ${secs(p)} s: is the container engine running?`,
    };
  if (info.code !== 0)
    return {
      status: "failed",
      required: true,
      message: `\`${e.binary} info\` fails (${firstLine(info.err)}): start the container engine and make this user able to use it ${e.access}`,
    };
  const { version, rootless, socket } = parseInfo(info.out);
  // A kind cluster runs in Docker with no compose; its node's kubelet needs cgroup v2.
  if (kindClusterOf(spec)) {
    const cgroup = await p.exec(
      cmd!,
      [...pre, "info", "--format", "{{.CgroupVersion}}"],
      limit(p),
    );
    const v = cgroup.code === 0 ? firstLine(cgroup.out) : "";
    return v === "2"
      ? {
          status: "ok",
          required: true,
          message: `${e.label} ${version} answers, on cgroup v2 (what the kind node's kubelet needs)`,
        }
      : {
          status: "failed",
          required: true,
          message: `${e.label} ${version} answers on cgroup ${v || "version unknown"}, and the kind node's kubelet runs only on cgroup v2: use a machine whose kernel mounts cgroup v2 (the default of every current Linux distribution), or \`--profile docker\` here`,
        };
  }
  const compose = await p.exec(
    cmd!,
    [...pre, "compose", "version", "--short"],
    limit(p),
  );
  if (compose.code !== 0)
    return {
      status: "missing",
      required: true,
      message: `${e.label} ${version} answers, with ${e.composeMissing}`,
    };
  // The facts, read with this check's own probes; the judgement is the engine's one (`engineProblems`),
  // the same `host up` and `host converge` apply to this machine before they create anything.
  let provider: string | undefined;
  for (const candidate of e.composeProviders) {
    const r = await p.exec(candidate, ["version"], limit(p));
    if (r.code === 0) {
      provider = candidate;
      break;
    }
  }
  let portStart: number | undefined;
  if (rootless) {
    // A rootless engine binds a port below 1024 only when the kernel lets any user: read the sysctl, once.
    const start = await p.exec(
      "cat",
      ["/proc/sys/net/ipv4/ip_unprivileged_port_start"],
      limit(p),
    );
    if (start.code === 0 && /^\d+$/.test(start.out.trim()))
      portStart = Number(start.out.trim());
  }
  const problems = engineProblems(
    {
      engine: e.id,
      present: [e.id],
      answers: true,
      version,
      rootless,
      compose: true,
      socket,
      provider,
      portStart,
    },
    { ports: publishedPorts(spec) },
  );
  if (problems.length > 0)
    return { status: "failed", required: true, message: problems.join("; ") };
  return {
    status: "ok",
    required: true,
    message: `${e.label} ${version}${rootless ? " (rootless)" : ""} answers, with compose ${firstLine(compose.out)}`,
  };
};

const kube: Check = async (spec, p) => {
  const c = kindClusterOf(spec);
  if (!c) {
    // A cluster from your kubeconfig: the file, the context and who signs in are read from disk (the
    // transport's own reader refuses what it would refuse); nothing is asked of the cluster's API here.
    try {
      const t = kubeTargetOf(spec, p.env);
      return {
        status: "ok",
        required: true,
        message: `${t.kubeconfig} has the context ${t.context ?? "it is set to (its current one)"}${t.allowExecPlugins ? ", whose user may sign in by running a program (`transport.kube.allowExecPlugins`)" : ""}`,
      };
    } catch (e) {
      return {
        status: "failed",
        required: true,
        message: (e as Error).message,
      };
    }
  }
  // The cluster HQ makes on this machine: its node is a container of this machine's Docker.
  const node = kindNodeContainer(c);
  const r = await p.exec(
    engineRequirement(spec.containerEngine).binary,
    ["inspect", "--format", "{{.State.Running}} {{.Config.Image}}", node],
    limit(p),
  );
  if (r.code !== 0)
    return {
      status: "skip",
      required: false,
      message: `the cluster ${c.name} is not made yet: \`hq host up --host ${spec.id}\` makes it in this machine's Docker`,
    };
  const [running, image] = firstLine(r.out).split(" ");
  if (running !== "true")
    return {
      status: "failed",
      required: true,
      message: `the cluster ${c.name}'s node (${node}) is stopped: \`docker start ${node}\` starts it again`,
    };
  if (image !== c.nodeImage)
    return {
      status: "warning",
      required: false,
      message: `the cluster ${c.name} runs ${image ?? "an unknown node image"}, and host ${spec.id} makes it with ${c.nodeImage}: \`host up\` refuses it until \`hq host down --host ${spec.id}\` deletes it`,
    };
  return {
    status: "ok",
    required: true,
    message: `the cluster ${c.name}'s node runs (${node}), its kubeconfig ${c.kubeconfig}`,
  };
};

const arch: Check = async (_spec, p, supported) => {
  const a = NODE_ARCH[p.arch];
  if (a && supported.includes(a))
    return {
      status: "ok",
      required: false,
      message: `this machine is ${a}, which the images are built for`,
    };
  return {
    status: "warning",
    required: false,
    message: `this machine is ${a ?? p.arch}, and the images are built for ${supported.join(", ")} only: building or running them here is not proved`,
  };
};

const ssh: Check = async (spec, p) => {
  const client = await p.exec("ssh", ["-V"], limit(p));
  if (client.code === 127)
    return {
      status: "missing",
      required: true,
      message:
        "no `ssh` client on this machine: the engine logs in to the server with it (install OpenSSH)",
    };
  const address = spec.transport.ssh?.address;
  if (usesPrivateNetwork(spec))
    return {
      status: "ok",
      required: true,
      message: `the ssh client is here; host ${spec.id} is reached over its tailnet (the tailscale line)`,
    };
  if (!address)
    return {
      status: "ok",
      required: true,
      message: `the ssh client is here; the server's address is in host ${spec.id}'s state (\`hq host diagnostics --host ${spec.id}\` logs in)`,
    };
  const open = await within(p.probeTcp(address, 22, limit(p)), limit(p));
  if (open === true)
    return {
      status: "ok",
      required: true,
      message: `the ssh client is here, and ${address}:22 answers`,
    };
  return {
    status: "failed",
    required: true,
    message: `${address}:22 does not answer in ${secs(p)} s: is sshd running, and does the server's firewall open TCP/22?`,
  };
};

const tailscale: Check = async (spec, p) => {
  const required = usesPrivateNetwork(spec);
  const why = required
    ? `host ${spec.id} is reached over its tailnet, \`access.provider: tailscale\``
    : `optional: host ${spec.id} has no tailnet, \`access.provider: none\`; Tailscale is how other people would reach its pods`;
  const version = await within(p.tailscale.run(["version"]), limit(p));
  if (version === TIMED_OUT)
    return {
      status: "failed",
      required,
      message: `\`tailscale version\` did not answer in ${secs(p)} s (${why})`,
    };
  if (version.code === 127)
    return {
      status: "missing",
      required,
      message: `not installed on this machine (${why})`,
    };
  const status = await within(p.tailscale.run(["status", "--json"]), limit(p));
  let state: { BackendState?: string; Self?: { DNSName?: string } } = {};
  if (status !== TIMED_OUT && status.code === 0)
    try {
      state = JSON.parse(status.out) as typeof state;
    } catch {
      state = {};
    }
  if (state.BackendState === "Running")
    return {
      status: "ok",
      required,
      message: `connected${state.Self?.DNSName ? ` as ${state.Self.DNSName.replace(/\.$/, "")}` : ""}, version ${firstLine(version.out)}`,
    };
  return {
    status: required ? "failed" : "warning",
    required,
    message: `installed, not connected (${state.BackendState ?? "no status"}): \`tailscale up\` (${why})`,
  };
};

/** The store's values, when they are already in this process: the `factory-secrets` map. Else undefined. */
function inProcessStore(
  spec: HostSpec,
  env: NodeJS.ProcessEnv,
): FactorySecrets | Error | undefined {
  if (spec.secrets.provider !== "factory-secrets") return undefined;
  try {
    return new FactorySecrets(env);
  } catch (e) {
    return e as Error;
  }
}

const secrets: Check = async (spec, p) => {
  const names = hostSecretNames(spec);
  const plan = `\`hq setup plan --host ${spec.id}\` says where each comes from`;
  if (names.length === 0)
    return {
      status: "ok",
      required: true,
      message: "the host reads no stored secret",
    };
  const store = inProcessStore(spec, p.env);
  if (store instanceof Error)
    return {
      status: "missing",
      required: true,
      message: `${store.message}; the host reads ${names.length}: ${names.join(", ")}`,
    };
  if (!store)
    return {
      status: "skip",
      required: true,
      message: `the host reads ${names.length}: ${names.join(", ")}. The doctor does not open the store (\`secrets.provider: ${spec.secrets.provider}\`); ${plan} and which are stored`,
    };
  const held = new Set(await store.list());
  const absent = names.filter((n) => !held.has(n));
  if (absent.length)
    return {
      status: "missing",
      required: true,
      message: `${absent.length} of ${names.length} not stored: ${absent.join(", ")} (${plan})`,
    };
  return {
    status: "ok",
    required: true,
    message: `all ${names.length} stored: ${names.join(", ")}`,
  };
};

/** One read the vendor does not bill: Hetzner's locations. */
async function hetznerRead(
  spec: HostSpec,
  p: ReadinessProbes,
): Promise<Omit<ReadinessLine, "check">> {
  const name = secretName(spec.machine.hetzner?.tokenFrom ?? "hetznerToken");
  const store = inProcessStore(spec, p.env);
  if (!(store instanceof FactorySecrets))
    return {
      status: "skip",
      required: true,
      message: `its token (\`${name}\`) is in the store, which the doctor does not open: \`hq plan host ${spec.id}\` uses it`,
    };
  const token = (await store.list()).includes(name)
    ? (await store.resolve([name]))[name]
    : undefined;
  if (!token)
    return {
      status: "missing",
      required: true,
      message: `no \`${name}\` in the store: the Hetzner API cannot be read`,
    };
  const res = await within(
    p.fetch("https://api.hetzner.cloud/v1/locations", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    }),
    limit(p),
  );
  if (res === TIMED_OUT)
    return {
      status: "failed",
      required: true,
      message: `the Hetzner API did not answer in ${secs(p)} s`,
    };
  if (res.ok)
    return {
      status: "ok",
      required: true,
      message: `the Hetzner API accepts \`${name}\` (a read of its locations)`,
    };
  return {
    status: "failed",
    required: true,
    message:
      res.status === 401 || res.status === 403
        ? `the Hetzner API refuses \`${name}\` (HTTP ${res.status}): store a read and write token of the project`
        : `the Hetzner API answered HTTP ${res.status}`,
  };
}

/** AWS's GetCallerIdentity, which needs no permission and is not billed. */
async function awsRead(
  spec: HostSpec,
  p: ReadinessProbes,
): Promise<Omit<ReadinessLine, "check">> {
  const region = spec.machine.aws!.region;
  const from = spec.machine.aws!.credentialsFrom;
  let credentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined;
  let source = "this environment's AWS keys";
  if (from) {
    const store = inProcessStore(spec, p.env);
    if (!(store instanceof FactorySecrets))
      return {
        status: "skip",
        required: true,
        message: `its keys (\`machine.aws.credentialsFrom\`) are in the store, which the doctor does not open: \`hq plan host ${spec.id}\` uses them`,
      };
    const names = [from.accessKeyId, from.secretAccessKey].map(secretName);
    const held = new Set(await store.list());
    const absent = names.filter((n) => !held.has(n));
    if (absent.length)
      return {
        status: "missing",
        required: true,
        message: `not stored: ${absent.join(", ")}`,
      };
    const v = await store.resolve(names);
    credentials = {
      accessKeyId: v[names[0]!]!,
      secretAccessKey: v[names[1]!]!,
    };
    source = `the stored keys ${names.join(", ")}`;
  } else if (p.env.AWS_ACCESS_KEY_ID && p.env.AWS_SECRET_ACCESS_KEY)
    credentials = {
      accessKeyId: p.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: p.env.AWS_SECRET_ACCESS_KEY,
      ...(p.env.AWS_SESSION_TOKEN
        ? { sessionToken: p.env.AWS_SESSION_TOKEN }
        : {}),
    };
  if (!credentials)
    return {
      status: "skip",
      required: true,
      message:
        "no AWS keys in this environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`): a profile or a role the AWS tools find is not read by the doctor",
    };
  const url = `https://sts.${region}.amazonaws.com/`;
  const body = "Action=GetCallerIdentity&Version=2011-06-15";
  const { headers } = signV4({
    method: "POST",
    url,
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    body,
    region,
    service: "sts",
    credentials,
    now: p.now(),
  });
  const res = await within(
    p.fetch(url, { method: "POST", headers, body }),
    limit(p),
  );
  if (res === TIMED_OUT)
    return {
      status: "failed",
      required: true,
      message: `AWS did not answer in ${secs(p)} s`,
    };
  const text = await res.text();
  if (res.ok) {
    const account = /<Account>(\d+)<\/Account>/.exec(text)?.[1];
    return {
      status: "ok",
      required: true,
      message: `AWS accepts ${source}${account ? ` as account ${account}` : ""} (GetCallerIdentity)`,
    };
  }
  const why = /<Message>([^<]*)<\/Message>/.exec(text)?.[1];
  return {
    status: "failed",
    required: true,
    message: `AWS refuses ${source} (HTTP ${res.status}${why ? `: ${why}` : ""})`,
  };
}

const provider: Check = async (spec, p) => {
  switch (spec.machine.provider) {
    case "hetzner":
      return hetznerRead(spec, p);
    case "aws":
      return awsRead(spec, p);
    default:
      return {
        status: "skip",
        required: false,
        message: `\`machine.provider: ${spec.machine.provider}\` has no vendor API the engine reads`,
      };
  }
};

const CHECKS: Record<ReadinessCheckId, Check> = {
  engine,
  kube,
  arch,
  ssh,
  tailscale,
  secrets,
  provider,
};

/** The readiness section for one host: its profiles' checks, in the table's order, each bounded by 10 s. */
export async function readiness(
  spec: HostSpec,
  p: ReadinessProbes,
): Promise<ReadinessReport> {
  const profiles = profilesOf(spec);
  const ids = READINESS_CHECKS.filter((c) =>
    profiles.some((pr) => (pr.checks as readonly string[]).includes(c)),
  );
  const supported = [
    ...new Set(profiles.flatMap((pr) => pr.features.arch)),
  ] as Arch[];
  // A runtime this release does not build (`kind` and `kubernetes`, a cluster) has nothing to be ready for: one
  // skip line per check, naming why, and no probe is run. Running the checks of the shapes it shares would
  // demand Docker of a cluster host, and its secret names are the runtime's refusal.
  const runtime = runtimeOf(spec);
  if (!runtime.built)
    return {
      host: spec.id,
      profiles: profiles.map((pr) => pr.id as ProfileId),
      lines: ids.map((check) => ({
        check,
        status: "skip",
        required: false,
        message: runtime.notBuilt!,
      })),
      ok: true,
    };
  const lines: ReadinessLine[] = [];
  for (const id of ids) {
    // The checks run one after another: their lines come out in a stable order, and the probes are few.
    let line: Omit<ReadinessLine, "check">;
    try {
      const r = await within(CHECKS[id](spec, p, supported), limit(p) * 2);
      line =
        r === TIMED_OUT
          ? {
              status: "failed",
              required: true,
              message: `no answer in ${secs(p) * 2} s`,
            }
          : r;
    } catch (e) {
      line = {
        status: "failed",
        required: true,
        message: firstLine(e instanceof Error ? e.message : String(e)),
      };
    }
    lines.push({ check: id, ...line });
  }
  return {
    host: spec.id,
    profiles: profiles.map((pr) => pr.id as ProfileId),
    lines,
    ok: !lines.some(
      (l) => l.required && (l.status === "missing" || l.status === "failed"),
    ),
  };
}

export function renderReadiness(r: ReadinessReport): string {
  const head = `readiness of host ${r.host} (profile ${r.profiles.join(" or ")}):`;
  return [
    head,
    ...r.lines.map((l) => `${l.status.padEnd(8)} ${l.check}: ${l.message}`),
  ].join("\n");
}

/** The real probes: programs on this machine, its Tailscale client, a TCP connect, `fetch` with a deadline. */
export function defaultProbes(o: {
  env: NodeJS.ProcessEnv;
  tailscale: TailscaleCli;
  probeTcp: ProbeTcp;
}): ReadinessProbes {
  return {
    env: o.env,
    tailscale: o.tailscale,
    probeTcp: o.probeTcp,
    arch: process.arch,
    now: () => new Date(),
    fetch: async (url, init) => {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      return res;
    },
    exec: execProgram(o.env),
  };
}

/** A program on this machine, killed after its deadline: what `ReadinessProbes.exec` is, with `env` as the program's environment. */
export function execProgram(env: NodeJS.ProcessEnv): ReadinessProbes["exec"] {
  return (cmd, args, timeoutMs) =>
    new Promise((resolve) => {
      // Our own deadline, not spawn's `timeout`: that timer outlives a program that is not installed (no
      // `exit` follows the ENOENT), which would hold the doctor's process open for the probe's limit.
      let timedOut = false;
      const child = spawn(cmd, [...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      timer.unref?.();
      let out = "";
      let err = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
      child.on("error", (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        resolve({
          code: e.code === "ENOENT" ? 127 : 1,
          out,
          err: err || e.message,
        });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code: code ?? 1,
          out,
          err,
          ...(timedOut ? { timedOut: true } : {}),
        });
      });
    });
}
