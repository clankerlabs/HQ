import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import type { ContainerEngineId, HostSpec } from "../../schema/host.js";
import { engineRequirement } from "../../runtime/compose/engine.js";
import type { ProviderContext } from "../context.js";
import type { HostCapacity } from "./capacity.js";

/**
 * `machine.provider: existing` with `transport.provider: local` — the host is this machine, the one the
 * engine runs on. No cloud resource and no address: the engine reaches it with no ssh
 * (transport/local.ts), so `host down` can never delete anything but what the engine itself put in the
 * host's folder and its containers.
 *
 * Unlike an existing server, nothing is installed: the machine is someone's own, so the engine checks
 * that the container engine is there and stops with one line when it is not.
 */
export const LOCAL_ADDRESS = "127.0.0.1";

export function declareLocalHost(ctx: ProviderContext): {
  serverIp: pulumi.Output<string>;
} {
  if (ctx.spec.transport.provider !== "local")
    throw new Error("declareLocalHost needs `transport.provider: local`");
  return { serverIp: pulumi.output(LOCAL_ADDRESS) };
}

/** Who the host's scripts run as: root, or the user who runs the verbs. */
export function localUser(
  spec: HostSpec,
  self: () => string = () => os.userInfo().username,
): string {
  return spec.transport.local?.runAs === "root" ? "root" : self();
}

/**
 * The host's folder on this machine. As root it is the server's `/opt/factory`; as the user it is
 * under their data folder (`$XDG_DATA_HOME`, else the `share` folder of `~/.local`), one folder per host spec, so
 * nothing outside it is written and removing the folder removes the host's files.
 */
export function localHostDir(
  spec: HostSpec,
  env: NodeJS.ProcessEnv = process.env,
  home: () => string = () => os.homedir(),
): string {
  if (spec.transport.local?.runAs === "root") return "/opt/factory";
  const data =
    env.XDG_DATA_HOME?.trim() || path.join(home(), ".local", "share");
  const dir = path.join(data, "hq", "hosts", spec.id);
  if (!path.isAbsolute(dir) || !/^[A-Za-z0-9._/-]+$/.test(dir)) {
    throw new Error(
      `this machine: the host's folder would be ${JSON.stringify(dir)}, and it must be an absolute path of letters, digits, '.', '_', '-' and '/': set XDG_DATA_HOME to such a folder, or transport.local.runAs: root (the folder is then /opt/factory)`,
    );
  }
  return dir;
}

/** What this machine holds, read from it: its processors, its memory, and the free disk under the user's home. */
export function localCapacity(): HostCapacity | undefined {
  try {
    const disk = fs.statfsSync(os.homedir());
    const gib = 1024 ** 3;
    return {
      size: {
        cpus: os.cpus().length,
        memory: Math.floor(os.totalmem() / gib),
        storage: Math.floor((disk.blocks * disk.bsize) / gib),
      },
      label: "this machine",
    };
  } catch {
    return undefined;
  }
}

/** Run ahead of the converge on a host that is this machine: checks, installs nothing. */
export function localHostCheck(engine: ContainerEngineId | undefined): string {
  const e = engineRequirement(engine);
  const how =
    e.binary === "docker"
      ? "the \\\`docker\\\` group), or set transport.local.runAs: root"
      : "a rootless Podman needs the user's range in /etc/subuid and /etc/subgid), or set transport.local.runAs: root";
  const compose =
    e.binary === "docker"
      ? "this machine's Docker has no compose plugin (\\\`docker compose\\\`): install it, then run the verb again"
      : "this machine's Podman runs no docker-compose (\\\`podman compose\\\` runs an external provider): install docker-compose, then run the verb again";
  const have =
    e.binary === "docker"
      ? "install Docker Engine (Linux) or Docker Desktop, then run the verb again"
      : "install Podman, or set containerEngine to the engine this machine has, then run the verb again";
  return `
# ── this machine's check (the engine installs nothing on it) ─────────────────
if ! command -v ${e.binary} >/dev/null 2>&1; then
  echo "this machine has no \\\`${e.binary}\\\` command: ${have}" >&2
  exit 1
fi
if ! ${e.binary} info >/dev/null 2>&1; then
  echo "\\\`${e.binary} info\\\` fails for $(id -un): start the container engine, and make this user able to use it (${how}" >&2
  exit 1
fi
if ! ${e.binary} compose version >/dev/null 2>&1; then
  echo "${compose}" >&2
  exit 1
fi
`;
}
