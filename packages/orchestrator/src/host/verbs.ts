import * as fs from "node:fs";
import * as path from "node:path";
import { fetchTextVia } from "../container/fleet-sync.js";
import { FLEET_FILE, resolveFleetFile } from "../fleet/fleet-file.js";
import { parseFleetText } from "../fleet/read.js";
import { infraForHost, rootOutputs } from "../infra/index.js";
import { manualDnsRecords } from "../init-host.js";
import { engineDeps, hostVerb } from "../verb-deps.js";
import {
  commaList,
  flagString,
  UsageError,
  type VerbContext,
} from "../verb-io.js";
import { readGatewayConnect } from "./connect.js";
import { hostImages } from "./images.js";
import {
  hostConverge,
  hostDiagnostics,
  hostDown,
  hostTrust,
  hostUp,
  loadHostSpec,
  openState,
  resourcesDestroy,
  tailnetCleanup,
  type HostVerbOptions,
} from "./engine.js";

/**
 * The host verbs (`host up|converge|down|outputs|diagnostics|trust|images`,
 * `resources destroy`, `tailnet cleanup`): each reads `--host <id>` and runs
 * the host engine (host/engine.ts).
 */

/**
 * `host up` and `host converge`: gateway admits the people who can push the
 * FLEET's repositories, so a host carrying a `gateway:` block converges from
 * the fleet file too.
 */
async function hostUpOrConverge(
  ctx: VerbContext,
  key: "host up" | "host converge",
): Promise<number> {
  const { flags, io } = ctx;
  const { deps, spec } = hostVerb(ctx, `${key} needs --host <id>`);
  // Its repository list is read offline (no ref resolved); the ONE
  // online read is each enabled entry's dev-container file, for the
  // connect-capable MCP servers the gateway is the OAuth client of
  // (host/connect.ts) — a file that does not resolve is a warning (that
  // member's problem), a file that cannot be read stops the verb.
  const fleetPath = path.resolve(resolveFleetFile(flagString(flags, "fleet")));
  let fleet: HostVerbOptions["fleet"];
  let connect: HostVerbOptions["connect"];
  if (spec.gateway && !spec.gateway.remote) {
    if (!fs.existsSync(fleetPath)) {
      io.err(
        `error: host ${spec.id} has a \`gateway:\` block, which admits people by push access to the fleet's repositories, and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
      );
      return 2;
    }
    const parsed = parseFleetText(
      fs.readFileSync(fleetPath, "utf8"),
      fleetPath,
    );
    if (!parsed.fleet) {
      for (const e of parsed.errors) io.err(`error: ${e}`);
      return 1;
    }
    const read = await readGatewayConnect(parsed.fleet, {
      baseDir: path.dirname(fleetPath),
      label: fleetPath,
      host: { spec, source: `hosts/${spec.id}.yml` },
      resolvers: { env: io.env, fetchText: fetchTextVia(deps.fetch) },
    });
    for (const w of read.warnings) io.err(`warning: ${w}`);
    if (read.errors.length) {
      for (const e of read.errors) io.err(`error: ${e}`);
      return 1;
    }
    fleet = read.fleet;
    connect = read.connect;
  }
  const opts: HostVerbOptions = {
    sysbox: flags.sysbox === true,
    ...(fleet ? { fleet } : {}),
    ...(connect ? { connect } : {}),
  };
  if (key === "host up") {
    const outputs = await hostUp(spec, deps, opts);
    io.out(
      `host ${spec.id} is up: serverIp=${String(outputs.serverIp)}${outputs.tunnelId ? ` tunnelId=${String(outputs.tunnelId)}` : ""}`,
    );
    const records = manualDnsRecords(spec, String(outputs.serverIp));
    if (records.length)
      io.out(
        `dns: you manage the names, so create ${records.length > 1 ? "these records" : "this record"} at your DNS host (a certificate is requested the first time each name is visited):\n${records.map((r) => `  ${r}`).join("\n")}`,
      );
  } else {
    await hostConverge(spec, deps, opts);
    io.out(`host ${spec.id} converged`);
  }
  return 0;
}

export const hostUpVerb = (ctx: VerbContext): Promise<number> =>
  hostUpOrConverge(ctx, "host up");

export const hostConvergeVerb = (ctx: VerbContext): Promise<number> =>
  hostUpOrConverge(ctx, "host converge");

export async function hostDownVerb(ctx: VerbContext): Promise<number> {
  const { deps, spec } = hostVerb(ctx, "host down needs --host <id>");
  const dryRun = ctx.flags["dry-run"] === true;
  if (!dryRun && ctx.flags.yes !== true)
    throw new UsageError(
      `host down destroys host ${spec.id}: add --yes to do it, or --dry-run to list the steps`,
    );
  const steps = await hostDown(spec, deps, { dryRun });
  ctx.io.out(
    dryRun
      ? `host ${spec.id} down --dry-run: ${steps.length} step(s):\n${steps.map((s) => `  ${s[0]} ${s[2]}`).join("\n")}`
      : `host ${spec.id} is down`,
  );
  return 0;
}

/** The stack's outputs as an independent reader sees them (never decrypted), for the workflow's outputs gate. */
export async function hostOutputsVerb(ctx: VerbContext): Promise<number> {
  const { deps, spec } = hostVerb(ctx, "host outputs needs --host <id>");
  const state = await openState(spec, deps);
  const exported = await infraForHost(spec, state).exportState();
  ctx.io.out(JSON.stringify(rootOutputs(exported)));
  return 0;
}

export async function hostDiagnosticsVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(
    ctx,
    "host diagnostics needs --host <id>",
  );
  await hostDiagnostics(spec, deps);
  ctx.io.out(`host ${id} diagnostics complete`);
  return 0;
}

export async function hostTrustVerb(ctx: VerbContext): Promise<number> {
  const id = flagString(ctx.flags, "host");
  if (!id)
    throw new UsageError(
      "host trust needs --host <id> [--fingerprint SHA256:…]",
    );
  const fingerprint = flagString(ctx.flags, "fingerprint");
  const deps = engineDeps(ctx.io);
  const r = await hostTrust(loadHostSpec(id, deps.root), deps, {
    ...(fingerprint ? { fingerprint } : {}),
  });
  ctx.io.out(
    `host ${id}: trusted host key ${r.fingerprint} (reached ${r.via})`,
  );
  return 0;
}

/** `host images`: build the images of a host that is this machine (host/images.ts). */
export async function hostImagesVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(ctx, "host images needs --host <id>");
  const built = await hostImages(spec, deps);
  ctx.io.out(`host ${id}: built ${built.join(", ")}`);
  return 0;
}

/** The ONLY path that empties and deletes a bucket. */
export async function resourcesDestroyVerb(ctx: VerbContext): Promise<number> {
  const id = flagString(ctx.flags, "host");
  const name = flagString(ctx.flags, "name");
  if (!id || !name)
    throw new UsageError(
      "resources destroy needs --host <id> --name <resource>",
    );
  const deps = engineDeps(ctx.io);
  await resourcesDestroy(loadHostSpec(id, deps.root), name, deps);
  return 0;
}

/** Exact operator-selected tailnet registrations only. */
export async function tailnetCleanupVerb(ctx: VerbContext): Promise<number> {
  const { io } = ctx;
  const id = flagString(ctx.flags, "host");
  const names = commaList(ctx.flags.names);
  if (!id || !names.length)
    throw new UsageError(
      "tailnet cleanup needs --host <id> --names <name,...>",
    );
  const result = await tailnetCleanup(
    loadHostSpec(id, engineDeps(io).root),
    names,
    engineDeps(io),
  );
  for (const name of result.removed) io.out(`removed tailnet device ${name}`);
  for (const name of result.failed)
    io.err(`warning: failed to remove tailnet device ${name}`);
  if (result.failed.length) return 1;
  io.out(
    result.removed.length
      ? `tailnet cleanup removed ${result.removed.length} device(s)`
      : "tailnet cleanup found no matching devices",
  );
  return 0;
}
