import { spawn } from "node:child_process";
import { engineArgv } from "../runtime/compose/engine.js";
import * as os from "node:os";
import { projectName } from "../plan.js";
import { assertRuntimeBuilt } from "../runtime/index.js";
import type { HostSpec } from "../schema/host.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import { containerName } from "../runtime/compose/render.js";
import * as path from "node:path";
import { webOrigin } from "../schema/origin.js";
import type { KubeIo, PodRef } from "../transport/kube.js";
import { kubeTargetOf } from "../transport/kubeconfig.js";
import { kubeTransport, type KubeTransport } from "../transport/kube.js";
import { podNamespace } from "../runtime/kubernetes/names.js";
import type { PodInput, VerbInput } from "./lifecycle.js";
import type { Reach } from "./summary.js";

const isPod = (input: VerbInput): input is PodInput =>
  "kind" in input && input.kind === "pod";

/**
 * `container shell`: a login shell in a developer's container, on a host that is this machine. There
 * the owner is at the machine itself (`transport.provider: local`), so there is no tailnet and no ssh:
 * the shell is `docker exec` on the container, as the repository's user, in the clone. On any other
 * host a container is reached over ssh on its tailnet name, which the provision printed.
 */
export interface ShellTarget {
  /** The Docker name of the container (`dev-<user>-<service>-1`). */
  container: string;
  /** The unix user the clone and every window run as (`repo.user`). */
  user: string;
  /** The clone (`repo.path`). */
  dir: string;
  /** `owner/name` of the member, or the repository's name. */
  label: string;
}

/** The member of a pod a shell opens in: the one `entry` names, else the pod's selected one, else the only one. */
function selectMember(input: PodInput, entry?: string) {
  const wanted = entry ?? input.entry ?? input.pod.selected;
  const member =
    input.members.find((m) => m.plan.slug === wanted) ??
    (input.members.length === 1 ? input.members[0] : undefined);
  if (!member)
    throw new Error(
      `container shell: ${wanted ? `${wanted} is not a container member of the pod` : "the pod has several members"}; name one with --entry <owner/name> (${input.members.map((m) => m.plan.slug).join(", ")})`,
    );
  return member;
}

/** The container a shell opens in: the member `entry` names, else the pod's selected one, else the only one. */
export function shellTarget(input: VerbInput, entry?: string): ShellTarget {
  return shellMember(input, entry).target;
}

/** `shellTarget`, with the manifest of the member it names (its env file, its hooks). */
export function shellMember(
  input: VerbInput,
  entry?: string,
): { target: ShellTarget; manifest: ResolvedManifest } {
  if (!isPod(input)) {
    return {
      target: {
        container: containerName(projectName(input.manifest, input.user)),
        user: input.manifest.repo.user,
        dir: input.manifest.repo.path,
        label: input.manifest.repo.name,
      },
      manifest: input.manifest,
    };
  }
  const member = selectMember(input, entry);
  return {
    target: {
      container: member.plan.container,
      user: member.manifest.repo.user,
      dir: member.manifest.repo.path,
      label: member.plan.slug,
    },
    manifest: member.manifest,
  };
}

/**
 * The command that opens the shell. Docker is run as the host's scripts run (`transport.local.runAs`):
 * through `sudo -n` when that is root and this process is not. A command given after `--` runs in
 * place of the login shell; an interactive one gets a terminal only when this process has one.
 */
export function shellArgv(
  spec: HostSpec,
  t: ShellTarget,
  opts: { command?: readonly string[]; tty: boolean; uid?: number },
): string[] {
  assertRuntimeBuilt(spec);
  if (spec.transport.provider !== "local")
    throw new Error(
      `container shell opens a container on a host that is this machine; host ${spec.id} is reached over ${spec.transport.provider}: use the ssh line the provision printed`,
    );
  const uid = opts.uid ?? os.userInfo().uid;
  const sudo =
    spec.transport.local?.runAs === "root" && uid !== 0 ? ["sudo", "-n"] : [];
  const command = opts.command?.length ? [...opts.command] : ["bash", "-l"];
  return [
    ...sudo,
    ...engineArgv(spec, [
      "exec",
      opts.tty ? "-it" : "-i",
      "--user",
      t.user,
      "--workdir",
      t.dir,
      t.container,
      ...command,
    ]),
  ];
}

/** Runs the shell with this terminal, and answers its exit code. */
export function runShell(argv: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1)),
    );
  });
}

/**
 * How the cards of a verb name what they print (container/summary.ts): every name by the host's
 * origin rule, and on a host that is this machine the `container shell` line in place of ssh.
 */
export function reachFor(input: VerbInput, cwd: string = process.cwd()): Reach {
  const { spec } = input;
  const origin = (h: string) => webOrigin(spec, h);
  if (spec.transport.provider !== "local") return { origin };
  const file = isPod(input) ? input.fleetPath : input.manifestPath;
  const rel = path.relative(cwd, file);
  const repo = rel && !rel.startsWith("..") ? rel : file;
  return {
    origin,
    shell: (entry) =>
      `pnpm hq container shell --host ${spec.id} --user ${input.user} --repo ${repo}${isPod(input) ? ` --entry ${entry}` : ""}`,
  };
}

/** A shell on a host that is a cluster: the container's address on the API, and who works in it, where. */
export interface KubeShellTarget {
  ref: PodRef;
  user: string;
  dir: string;
  label: string;
}

/**
 * Where a developer's container is on a cluster (runtime/kubernetes/render.ts): the namespace of the
 * pod's stage, the container named for its service, in the Pod of the container that owns the network
 * namespace: `net` for a member that shares the pod's, the member's own for an isolated one, and `app`
 * for a lone container (which owns its own). A Pod of a StatefulSet is `<name>-0`.
 */
export function kubeShellTarget(
  input: VerbInput,
  entry?: string,
): KubeShellTarget {
  const host = input.spec.id;
  if (!isPod(input)) {
    return {
      ref: {
        namespace: podNamespace(host, projectName(input.manifest, input.user)),
        pod: "app-0",
        container: "app",
      },
      user: input.manifest.repo.user,
      dir: input.manifest.repo.path,
      label: input.manifest.repo.name,
    };
  }
  const member = selectMember(input, entry);
  const service = member.plan.service;
  return {
    ref: {
      namespace: podNamespace(host, input.pod.project),
      pod: member.plan.netns === "isolated" ? `${service}-0` : "net-0",
      container: service,
    },
    user: member.manifest.repo.user,
    dir: member.manifest.repo.path,
    label: member.plan.slug,
  };
}

const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * The command the shell runs in the container. An exec on a cluster has no `--user` and no `--workdir`,
 * so the command runs as the repository's user, in the clone, through `runuser -l`; a command after
 * `--` replaces the login shell, its words quoted so no shell of ours rewrites them.
 */
export function kubeShellCommand(
  t: Pick<KubeShellTarget, "user" | "dir">,
  command: readonly string[] | undefined,
): string[] {
  const words = command?.length ? command : ["bash", "-l"];
  return [
    "runuser",
    "-l",
    t.user,
    "-c",
    `cd ${quote(t.dir)} && exec ${words.map(quote).join(" ")}`,
  ];
}

/**
 * Runs the shell on the cluster with this process's terminal and answers its exit code. On a terminal
 * the keyboard is raw for the length of the shell, so the remote end sees each key, and is restored.
 */
export async function runKubeShell(
  spec: HostSpec,
  t: KubeShellTarget,
  opts: { command?: readonly string[]; tty: boolean },
  deps: {
    env: NodeJS.ProcessEnv;
    kube?:
      | ((target: ReturnType<typeof kubeTargetOf>) => KubeTransport)
      | undefined;
  },
  io: Pick<KubeIo, "stdin" | "stdout" | "stderr"> = process,
): Promise<number> {
  const transport = (deps.kube ?? kubeTransport)(kubeTargetOf(spec, deps.env));
  const stdin = io.stdin as NodeJS.ReadStream;
  const raw = opts.tty && stdin.isTTY === true;
  if (raw) stdin.setRawMode(true);
  try {
    return await transport.shell(t.ref, kubeShellCommand(t, opts.command), {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      tty: opts.tty,
    });
  } finally {
    if (raw) stdin.setRawMode(false);
  }
}
