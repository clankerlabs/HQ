import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";
import type { HostCapacity } from "./capacity.js";

/**
 * `compute.provider: local` — the host is the machine the engine runs on. No cloud resource and no
 * address: the engine reaches it with no ssh (host/local-runner.ts), so `host down` can never delete
 * anything but what the engine itself put in the host's folder and its containers.
 *
 * Unlike `existing-host`, nothing is installed: the machine is someone's own, so the engine checks
 * that the container engine is there and stops with one line when it is not.
 */
export const LOCAL_ADDRESS = "127.0.0.1";

export function declareLocalHost(ctx: ProviderContext): {
  serverIp: pulumi.Output<string>;
} {
  if (ctx.spec.compute.provider !== "local")
    throw new Error("declareLocalHost needs `compute.provider: local`");
  return { serverIp: pulumi.output(LOCAL_ADDRESS) };
}

/** Who the host's scripts run as: root, or the user who runs the verbs. */
export function localUser(
  spec: HostSpec,
  self: () => string = () => os.userInfo().username,
): string {
  return spec.compute.local?.runAs === "root" ? "root" : self();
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
  if (spec.compute.local?.runAs === "root") return "/opt/factory";
  const data =
    env.XDG_DATA_HOME?.trim() || path.join(home(), ".local", "share");
  const dir = path.join(data, "hq", "hosts", spec.id);
  if (!path.isAbsolute(dir) || !/^[A-Za-z0-9._/-]+$/.test(dir)) {
    throw new Error(
      `local: the host's folder would be ${JSON.stringify(dir)}, and it must be an absolute path of letters, digits, '.', '_', '-' and '/': set XDG_DATA_HOME to such a folder, or compute.local.runAs: root (the folder is then /opt/factory)`,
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

/** Run ahead of the converge on a `local` host: checks, installs nothing. */
export const LOCAL_HOST_CHECK = `
# ── local host check (the engine installs nothing on this machine) ───────────
if ! command -v docker >/dev/null 2>&1; then
  echo "this machine has no \\\`docker\\\` command: install Docker Engine (Linux) or Docker Desktop, then run the verb again" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "\\\`docker info\\\` fails for $(id -un): start the container engine, and make this user able to use it (the \\\`docker\\\` group), or set compute.local.runAs: root" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "this machine's Docker has no compose plugin (\\\`docker compose\\\`): install it, then run the verb again" >&2
  exit 1
fi
`;
