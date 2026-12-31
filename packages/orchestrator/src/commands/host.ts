import * as fs from "node:fs";
import * as path from "node:path";
import { infraForHost, rootOutputs } from "../infra/index.ts";
import { manualDnsRecords } from "../init/init-host.ts";
import { containerDeps, engineDeps, hostVerb } from "./shared.ts";
import {
  commaList,
  flagString,
  UsageError,
  type VerbContext,
} from "./context.ts";
import { readGatewayOptions } from "../host/gateway-options.ts";
import {
  describeInventory,
  gatewayBackup,
  gatewayRestore,
  keyBoundNote,
  toolsNote,
} from "../host/gateway-data.ts";
import { budgetVerdict, costLines } from "../host/cost.ts";
import { hasExpiry, parseTtl } from "../host/expiry.ts";
import { hostImages } from "../host/images.ts";
import { MoveError, realMoveSteps, renderMove, runMove } from "../host/move.ts";
import { describeStep } from "../runtime/compose/stage.ts";
import { hostConverge } from "../host/converge-run.ts";
import { hostDiagnostics } from "../host/diagnostics.ts";
import { hostTrust } from "../host/trust.ts";
import { hostDown } from "../host/down.ts";
import { hostUp } from "../host/up.ts";
import { loadHostSpec } from "../host/spec-file.ts";
import { openState } from "../host/state.ts";
import { resourcesDestroy } from "../host/resources-destroy.ts";
import { tailnetCleanup } from "../host/tailnet-admin.ts";
import type { HostVerbOptions } from "../host/deps.ts";

/**
 * The host verbs (`host up|converge|down|outputs|diagnostics|trust|images|cost`,
 * `gateway backup|restore`, `resources destroy`, `tailnet cleanup`): each reads `--host <id>` and runs
 * the host engine.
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
  const read = await readGatewayOptions(
    spec,
    deps,
    flagString(flags, "fleet"),
    (w) => io.err(`warning: ${w}`),
  );
  if (!read.ok) {
    for (const e of read.errors) io.err(`error: ${e}`);
    return read.code;
  }
  const { fleet, connect } = read.options;
  if (flags.ttl !== undefined && !hasExpiry(spec))
    throw new UsageError(
      `--ttl is the life of an ephemeral host, one that is this machine with \`state.backend: ephemeral\`: host ${spec.id} is not, so it has no end of its own`,
    );
  const opts: HostVerbOptions = {
    sysbox: flags.sysbox === true,
    ...(typeof flags.ttl === "string"
      ? { ttlSeconds: parseTtl(flags.ttl) }
      : {}),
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
      ? `host ${spec.id} down --dry-run: ${steps.length} step(s):\n${steps.map((s) => `  ${describeStep(s)}`).join("\n")}`
      : `host ${spec.id} is down`,
  );
  return 0;
}

/** The stack's outputs as an independent reader sees them (never decrypted), for the workflow's outputs gate. */
export async function hostOutputsVerb(ctx: VerbContext): Promise<number> {
  const { deps, spec } = hostVerb(ctx, "host outputs needs --host <id>");
  const state = await openState(spec, deps);
  const exported = await infraForHost(state).exportState();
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

/**
 * `host cost`: what the host's machine may cost in a month and the budget's verdict (host/cost.ts).
 * Reads the spec only. Exit 1 when `plan host` and `host up` would refuse the spec over its budget.
 */
export async function hostCostVerb(ctx: VerbContext): Promise<number> {
  const { spec } = hostVerb(ctx, "host cost needs --host <id> [--json]");
  const verdict = budgetVerdict(spec);
  if (ctx.flags.json === true)
    ctx.io.out(JSON.stringify({ host: spec.id, ...verdict }, null, 2));
  else for (const line of costLines(spec)) ctx.io.out(line);
  return verdict.refused ? 1 : 0;
}

/** `host images`: build the images of a host that is this machine (host/images.ts). */
export async function hostImagesVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(ctx, "host images needs --host <id>");
  const built = await hostImages(spec, deps);
  ctx.io.out(`host ${id}: built ${built.join(", ")}`);
  return 0;
}

/** `gateway-<id>-<UTC time>.tar.gz`: a name that sorts by time and never repeats within a second. */
function archiveName(id: string, now: Date, suffix = ""): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/:/g, "");
  return `gateway-${id}-${stamp}${suffix}.tar.gz`;
}

/** Writes `bytes` to a NEW file only its owner reads: an archive holds every sign-in. */
function writePrivate(file: string, bytes: Buffer): void {
  fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
}

/** `gateway backup`: the host's gateway data into a new file (host/gateway-data.ts). */
export async function gatewayBackupVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(
    ctx,
    "gateway backup needs --host <id> [--file <archive.tar.gz>]",
  );
  const file = path.resolve(
    flagString(ctx.flags, "file") ?? archiveName(id, deps.now()),
  );
  if (fs.existsSync(file))
    throw new UsageError(
      `gateway backup: ${file} exists; name a new file with --file`,
    );
  const { archive, inventory, tools } = await (
    ctx.io.gatewayData?.backup ?? gatewayBackup
  )(spec, deps);
  writePrivate(file, archive);
  ctx.io.out(
    `host ${id}: the gateway's data (${describeInventory(inventory)}) is in ${file}, ${archive.length} bytes.\nIt holds every sign-in: keep it where only you can read it, and a copy off this machine.`,
  );
  if (tools)
    ctx.io.out(
      "The connected accounts, connectors and automations are in it too. They open only on a gateway of the same name that holds the same GATEWAY_TOOLS_SECRET.",
    );
  const note = keyBoundNote(inventory);
  if (note) ctx.io.out(note);
  return 0;
}

/** `gateway restore`: an archive `gateway backup` wrote, in place of the host's gateway data. */
export async function gatewayRestoreVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(
    ctx,
    "gateway restore needs --host <id> --file <archive.tar.gz> [--replace]",
  );
  const given = flagString(ctx.flags, "file");
  if (!given)
    throw new UsageError(
      "gateway restore needs --file <archive.tar.gz> (the file `hq gateway backup` wrote)",
    );
  const file = path.resolve(given);
  if (!fs.existsSync(file))
    throw new UsageError(`gateway restore: ${file} does not exist`);
  const replace = ctx.flags.replace === true;
  // Where the replaced data goes, decided before anything is touched: a name that is taken stops here.
  const keep = path.join(
    path.dirname(file),
    archiveName(id, deps.now(), "-replaced"),
  );
  if (replace && fs.existsSync(keep))
    throw new UsageError(`gateway restore: ${keep} exists; try again`);
  const r = await (ctx.io.gatewayData?.restore ?? gatewayRestore)(
    spec,
    deps,
    fs.readFileSync(file),
    {
      replace,
      // Written before the restore starts: a restore that fails still leaves this copy.
      keep: (current, inventory) => {
        writePrivate(keep, current);
        ctx.io.out(
          `host ${id}: the data it replaces (${describeInventory(inventory)}) is in ${keep}; keep it until the restored gateway works`,
        );
      },
    },
  );
  ctx.io.out(
    `host ${id}: the gateway's data is the archive's (${describeInventory(r.after)}); the gateway is ${r.health}`,
  );
  const tools = toolsNote(spec, r.tools);
  if (tools)
    if (r.tools === "restored") ctx.io.out(tools);
    else ctx.io.err(`warning: ${tools}`);
  const note = keyBoundNote(r.after);
  if (note) ctx.io.err(`warning: ${note}`);
  if (r.health !== "healthy" && r.health !== "stopped") {
    ctx.io.err(
      `error: host ${id}'s gateway did not report healthy (${r.health}): \`hq host diagnostics --host ${id}\` shows its logs`,
    );
    return 1;
  }
  if (r.toolsNotReady) {
    ctx.io.err(
      `error: host ${id}'s gateway is back, and its tools server is not: \`hq host converge --host ${id}\` starts it again and shows what it said`,
    );
    return 1;
  }
  return 0;
}

/**
 * `host move --from <id> --to <id>`: the pods and the gateway of one host on another (host/move.ts).
 * It stops the source, so it asks for `--yes`; `--dry-run` reads both hosts and changes nothing.
 */
export async function hostMoveVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const from = flagString(flags, "from");
  const to = flagString(flags, "to");
  if (!from || !to)
    throw new UsageError(
      "host move needs --from <id> --to <id> (--yes | --dry-run), or --unfreeze to start the source again",
    );
  const dryRun = flags["dry-run"] === true;
  const unfreeze = flags.unfreeze === true;
  if (!dryRun && flags.yes !== true)
    throw new UsageError(
      unfreeze
        ? `host move --unfreeze starts what the move stopped on ${from}: add --yes to do it, or --dry-run to read the plan`
        : `host move stops host ${from}'s gateway and pods while it copies them to ${to}: add --yes to do it, or --dry-run to read the plan`,
    );
  const deps = containerDeps(io);
  const json = flags.json === true;
  const log = (line: string) => (json ? io.err(line) : io.out(line));
  let report;
  try {
    const steps = realMoveSteps({
      from: loadHostSpec(from, deps.root),
      to: loadHostSpec(to, deps.root),
      deps: { ...deps, log },
      fleetFlag: flagString(flags, "fleet"),
      withoutDockerData: flags["without-docker-data"] === true,
    });
    report = await runMove({
      root: deps.root,
      from,
      to,
      steps,
      log,
      dryRun,
      unfreeze,
    });
  } catch (e) {
    if (e instanceof MoveError) throw new UsageError(e.message);
    throw e;
  }
  if (json) io.out(JSON.stringify(report, null, 2));
  else io.out(renderMove(report));
  return report.ok ||
    (dryRun && !report.problems.length) ||
    (unfreeze && !report.problems.length)
    ? 0
    : 1;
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
