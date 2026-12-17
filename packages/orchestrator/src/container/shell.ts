import { spawn } from "node:child_process";
import * as os from "node:os";
import { computeProvider } from "../providers/compute/index.js";
import { projectName } from "../plan.js";
import type { HostSpec } from "../schema/host.js";
import { containerName } from "./compose.js";
import * as path from "node:path";
import { webOrigin } from "../schema/origin.js";
import type { PodInput, VerbInput } from "./lifecycle.js";
import type { Reach } from "./summary.js";

const isPod = (input: VerbInput): input is PodInput =>
  "kind" in input && input.kind === "pod";

/**
 * `container shell`: a login shell in a developer's container, on a host that is this machine. There
 * the owner is at the machine itself (`access.provider: local`), so there is no tailnet and no ssh:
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

/** The container a shell opens in: the member `entry` names, else the pod's selected one, else the only one. */
export function shellTarget(input: VerbInput, entry?: string): ShellTarget {
  if (!isPod(input)) {
    return {
      container: containerName(projectName(input.manifest, input.user)),
      user: input.manifest.repo.user,
      dir: input.manifest.repo.path,
      label: input.manifest.repo.name,
    };
  }
  const wanted = entry ?? input.entry ?? input.pod.selected;
  const member =
    input.members.find((m) => m.plan.slug === wanted) ??
    (input.members.length === 1 ? input.members[0] : undefined);
  if (!member)
    throw new Error(
      `container shell: ${wanted ? `${wanted} is not a container member of the pod` : "the pod has several members"}; name one with --entry <owner/name> (${input.members.map((m) => m.plan.slug).join(", ")})`,
    );
  return {
    container: member.plan.container,
    user: member.manifest.repo.user,
    dir: member.manifest.repo.path,
    label: member.plan.slug,
  };
}

/**
 * The command that opens the shell. Docker is run as the host's scripts run (`compute.local.runAs`):
 * through `sudo -n` when that is root and this process is not. A command given after `--` runs in
 * place of the login shell; an interactive one gets a terminal only when this process has one.
 */
export function shellArgv(
  spec: HostSpec,
  t: ShellTarget,
  opts: { command?: readonly string[]; tty: boolean; uid?: number },
): string[] {
  if (computeProvider(spec).transport !== "local")
    throw new Error(
      `container shell opens a container on a host that is this machine; host ${spec.id} is reached over ssh: use the ssh line the provision printed`,
    );
  const uid = opts.uid ?? os.userInfo().uid;
  const sudo =
    spec.compute.local?.runAs === "root" && uid !== 0 ? ["sudo", "-n"] : [];
  const command = opts.command?.length ? [...opts.command] : ["bash", "-l"];
  return [
    ...sudo,
    "docker",
    "exec",
    opts.tty ? "-it" : "-i",
    "--user",
    t.user,
    "--workdir",
    t.dir,
    t.container,
    ...command,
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
  if (computeProvider(spec).transport !== "local") return { origin };
  const file = isPod(input) ? input.fleetPath : input.manifestPath;
  const rel = path.relative(cwd, file);
  const repo = rel && !rel.startsWith("..") ? rel : file;
  return {
    origin,
    shell: (entry) =>
      `pnpm hq container shell --host ${spec.id} --user ${input.user} --repo ${repo}${isPod(input) ? ` --entry ${entry}` : ""}`,
  };
}
