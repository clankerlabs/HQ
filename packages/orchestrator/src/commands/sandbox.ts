import * as fs from "node:fs";
import * as path from "node:path";
import { hqRepoDir } from "../fleet/hq.ts";
import { resolveFleetFile } from "../fleet/fleet-file.ts";
import { WORKSPACE_ROOT_FLAG } from "../fleet/layout.ts";
import { loadHqFleet, selectTargets, type HqFleet } from "../fleet/list.ts";
import { resolveFleetHost } from "../fleet/read.ts";
import { parseHostRef } from "../fleet/host-ref.ts";
import { replicaRoot } from "../replica/replica.ts";
import { shellQuote } from "../host/shell.ts";
import { flagString, UsageError, type VerbContext } from "./context.ts";
import { buildInPlaceModel } from "../runtime/in-place/model.ts";
import { servicePins } from "../runtime/in-place/pins.ts";
import { sandboxHosts, sandboxSecrets } from "../runtime/in-place/network.ts";
import {
  ANTIGRAVITY_FILE,
  antigravityEnvironment,
  platformGuidance,
  renderLimits,
  renderSetupScript,
  SANDBOX_PLATFORMS,
  type SandboxPlatform,
} from "../runtime/in-place/render.ts";

/**
 * The Cloudflare account of the fleet's one host spec, read from a file beside the fleet or inline:
 * no network. A fleet of several hosts, a host named by a URL, or a spec that does not read gives none,
 * and the values that need it are listed as not written.
 */
async function accountOfFleetHost(
  loaded: HqFleet,
  fleetPath: string,
): Promise<string | undefined> {
  const { host } = loaded.fleet;
  if (host === undefined) return undefined;
  if (typeof host === "string" && parseHostRef(host).kind !== "file")
    return undefined;
  try {
    const { spec } = await resolveFleetHost(loaded.fleet, {
      baseDir: path.dirname(fleetPath),
      label: fleetPath,
    });
    return "accountId" in spec.ingress ? spec.ingress.accountId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `sandbox setup [--fleet <file>] [--workspace-root <dir>] [--platform <name>] [--out <file>] [--json]`:
 * the setup script of a sandbox that has no container runtime (Codex cloud, a locked-down CI, a plain
 * VM): the fleet's repositories, the Features they ask for, Postgres, the env files and the hooks, as
 * one idempotent script (`render.ts`). It reads the fleet file and each repository's checkout and
 * nothing else: no host, no GitHub, no credential; and it never writes a platform's settings: it says
 * where the script goes on each, and what it does not do.
 *
 * The script is on stdout (or in `--out`); the guidance and the limits are on stderr (or on stdout
 * after `--out`), so `hq sandbox setup > .hq/sandbox-setup.sh` is the whole command.
 */
export async function sandboxSetupVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  if (ctx.args.length > 0)
    throw new UsageError(
      `sandbox setup takes no words (got ${ctx.args.map((a) => `\`${a}\``).join(" ")}); the fleet is --fleet <file>`,
    );
  const platformFlag = flagString(flags, "platform");
  if (
    platformFlag !== undefined &&
    !(SANDBOX_PLATFORMS as readonly string[]).includes(platformFlag)
  )
    throw new UsageError(
      `--platform is one of ${SANDBOX_PLATFORMS.join(", ")}, got \`${platformFlag}\``,
    );
  // What the script asks while it runs: the images and the release its services are (no fleet is read).
  if (flags.pins === true) {
    for (const [name, value] of servicePins())
      io.out(`${name}=${shellQuote(value)}`);
    return 0;
  }
  const platforms: readonly SandboxPlatform[] = platformFlag
    ? [platformFlag as SandboxPlatform]
    : SANDBOX_PLATFORMS;

  const fleetPath = resolveFleetFile(flagString(flags, "fleet"));
  const load = loadHqFleet(fleetPath, undefined, {
    flag: flagString(flags, WORKSPACE_ROOT_FLAG),
    env: io.env,
  });
  if (load.status === "missing") {
    io.err(load.message);
    return 2;
  }
  if (load.status === "invalid") {
    for (const e of load.errors) io.err(`error: ${e}`);
    return 1;
  }
  const { targets } = selectTargets(load.value, {});
  const hostAccountId = await accountOfFleetHost(load.value, fleetPath);
  const model = buildInPlaceModel({
    hqRoot: hqRepoDir(load.value.hq.root),
    targets,
    readDevcontainerText: (t) => {
      if (t.devcontainer === null) return undefined;
      const file = path.join(t.dir, t.devcontainer);
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    },
    root: replicaRoot(),
    env: io.env,
    hostAccountId,
    grants: new Map(
      load.value.fleet.repos.flatMap((r) =>
        r.allow ? [[r.url, r.allow] as const] : [],
      ),
    ),
  });
  const script = renderSetupScript(model);
  // Antigravity reads a file of its own, so `--out` with that platform writes it, not the script.
  const adapter = antigravityEnvironment(model);
  const writesAdapter = platformFlag === "antigravity";
  const out = flagString(flags, "out");
  const scriptFile = writesAdapter ? undefined : out;
  const needs = {
    hosts: sandboxHosts(model, replicaRoot()),
    secrets: sandboxSecrets(model),
  };
  const guidance = platforms.flatMap((p, i) => [
    ...(i > 0 ? [""] : []),
    ...platformGuidance(p, scriptFile, needs),
  ]);
  const limits = renderLimits(model);
  if (out !== undefined) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, writesAdapter ? adapter : script, {
      mode: writesAdapter ? 0o644 : 0o755,
    });
  }
  if (flags.json === true) {
    io.out(
      JSON.stringify(
        {
          ...(out !== undefined ? { out } : {}),
          script,
          repositories: model.repos.map((r) => r.name),
          features: model.steps.map((s) => ({
            name: s.name,
            options: s.words,
          })),
          skipped: model.skipped,
          limits: model.limits,
          platforms: Object.fromEntries(
            platforms.map((p) => [p, platformGuidance(p, scriptFile, needs)]),
          ),
          hosts: needs.hosts,
          secrets: needs.secrets,
          adapters: { [ANTIGRAVITY_FILE]: adapter },
        },
        null,
        2,
      ),
    );
    return 0;
  }
  // The script alone on stdout without --out, so a redirect is the whole command.
  const say = out === undefined ? io.err : io.out;
  if (out === undefined) io.out(script.replace(/\n$/, ""));
  else io.out(`wrote ${out}`);
  say("");
  for (const l of limits) say(l);
  say("");
  for (const l of guidance) say(l);
  return 0;
}
