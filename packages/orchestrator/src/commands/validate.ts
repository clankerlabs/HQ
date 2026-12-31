import * as path from "node:path";
import { fetchTextVia } from "../container/fleet-sync.ts";
import {
  describeCollision,
  findCollisions,
  readFleetFacts,
  type FleetFacts,
} from "../fleet/collisions.ts";
import { renderDiscoveryLine } from "../fleet/discover.ts";
import { FLEET_FILE, resolveFleetFile } from "../fleet/fleet-file.ts";
import { stateFor } from "../infra/index.ts";
import { specDirOf } from "../providers/custom.ts";
import { terraformPrograms } from "../providers/terraform.ts";
import { validateFile } from "../validate/validate.ts";
import { containerDeps, engineDeps, hostOption } from "./shared.ts";
import { flagString, flagValues, type VerbContext } from "./context.ts";

/** `orchestrator validate`: a fleet file or a dev-container file; with `--against`, several teams' fleet files. */
export async function validateVerb(ctx: VerbContext): Promise<number> {
  if (ctx.flags.against !== undefined) return validateAgainst(ctx);
  const { flags, io } = ctx;
  const manifest = resolveFleetFile(ctx.args[0]);
  const siblings = flags.siblings === true;
  if (siblings && flags.offline === true) {
    io.err(
      "error: --siblings reads each repository from its checkout next to the fleet file and --offline reads none: use one of them",
    );
    return 2;
  }
  const host = hostOption(io, flagString(flags, "host"));
  if (host === null) return 1;
  const workspaceRoot = flagString(flags, "workspace-root");
  const report = await validateFile(manifest, {
    ...host,
    offline: flags.offline === true,
    siblings,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    // The same one fetch seam `plan` reads through (a fake in tests).
    resolvers: {
      env: io.env,
      fetchText: fetchTextVia(containerDeps(io).fetch),
    },
  });
  if (flags.json) {
    // `stack` is what the reusable workflow logs into and
    // reads back after the verb: the NON-SECRET half of the state backend
    // (name + URL), computed without consulting any credential — the
    // backend's `env()` is what needs those, and it is not called here.
    // The same keys for both file kinds, so the workflow's reader needs
    // no second shape; a fleet adds `repos` (ref → sha per entry).
    const state = report.host ? stateFor(report.host, io.env) : undefined;
    io.out(
      JSON.stringify(
        {
          kind: report.kind,
          pod: report.kind === "fleet" && Boolean(report.fleet?.pod),
          ok: report.ok,
          errors: report.errors,
          warnings: report.warnings,
          notes: report.notes ?? [],
          host: report.host?.id ?? null,
          zone: report.kind === "fleet" ? null : (report.zone ?? null),
          stack: state
            ? {
                provider: state.kind,
                name: state.stackName,
                backendUrl: state.backendUrl,
              }
            : null,
          // What the workflow installs before the verb.
          terraform: report.host
            ? terraformPrograms(
                report.host,
                specDirOf(report.host, engineDeps(io).root),
              )
            : [],
          ...(report.kind === "fleet"
            ? {
                repos: report.repos ?? [],
                skipped: report.skipped ?? [],
                ...(report.discovery ? { discovery: report.discovery } : {}),
              }
            : {}),
        },
        null,
        2,
      ),
    );
  } else {
    for (const w of report.warnings) io.err(`warning: ${w}`);
    for (const n of report.notes ?? []) io.err(`note: ${n}`);
    for (const e of report.errors) io.err(`error: ${e}`);
    if (report.ok && report.kind === "fleet") {
      const lines = (report.repos ?? []).map(
        (r) =>
          `  ${r.slug}@${r.ref}${r.sha && r.sha !== r.ref ? ` → ${r.sha}` : ""} (${r.kind === "workspace" ? "workspace" : r.devcontainerPath}${r.sshPort !== null ? `, ssh :${r.sshPort}` : ""}${r.sha ? "" : ", not fetched"}${r.source === "discovered" ? ", discovered" : ""})`,
      );
      for (const s of report.skipped ?? [])
        lines.push(`  ${s} (enabled: false, skipped)`);
      for (const d of report.discovery ?? []) {
        lines.push(`  ${renderDiscoveryLine(d)}`);
        for (const f of d.found)
          if (f.skipped === "pending")
            lines.push(`    ${f.slug}@${f.ref} (pending: not joined)`);
      }
      io.out(
        `${manifest}: fleet OK${report.host ? ` (host ${report.host.id} from ${report.hostSource})` : ""}, ${(report.repos ?? []).length} repo(s)${siblings ? " read from the checkouts next to it" : ""}${lines.length ? `:\n${lines.join("\n")}` : ""}`,
      );
    } else if (report.ok && report.kind !== "fleet") {
      io.out(
        `${manifest}: ${report.kind === "devcontainer" ? "dev-container OK" : "OK"}${report.host ? ` (host ${report.host.id} from ${report.hostSource}, zone ${report.zone})` : ""}`,
      );
    }
  }
  return report.ok ? 0 : 1;
}

/** `validate --against`: the cross-fleet check, two teams on one account (fleet/collisions.ts). */
async function validateAgainst(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const against = flagValues(flags, "against");
  if (against.length === 0) {
    io.err(
      `error: --against needs a fleet file: validate [${FLEET_FILE}] --against <other ${FLEET_FILE}> [--against <another>] [--json]`,
    );
    return 2;
  }
  const conflicting = ["siblings", "offline", "host"].filter(
    (f) => flags[f] !== undefined,
  );
  if (conflicting.length) {
    io.err(
      `error: --against compares fleet files with each other and reads no repository from GitHub: --${conflicting.join(", --")} do not go with it`,
    );
    return 2;
  }
  const files = [
    resolveFleetFile(ctx.args[0]),
    ...against.map((f) => resolveFleetFile(f)),
  ];
  const distinct = new Set(files.map((f) => path.resolve(f)));
  if (distinct.size !== files.length) {
    io.err(
      "error: --against names one fleet file twice: a file compared with itself clashes with everything it says",
    );
    return 2;
  }
  const facts: FleetFacts[] = [];
  const notes: string[] = [];
  for (const file of files) {
    try {
      const read = await readFleetFacts(file, {
        resolvers: {
          env: io.env,
          fetchText: fetchTextVia(containerDeps(io).fetch),
        },
      });
      facts.push(read.facts);
      notes.push(...read.notes);
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
  }
  const collisions = findCollisions(facts);
  if (flags.json) {
    io.out(
      JSON.stringify(
        { ok: collisions.length === 0, files, collisions, notes },
        null,
        2,
      ),
    );
  } else {
    for (const n of notes) io.err(`note: ${n}`);
    for (const c of collisions) io.err(`error: ${describeCollision(c)}`);
    if (collisions.length === 0)
      io.out(
        `${files.join(", ")}: no collisions between ${files.length} fleet files`,
      );
  }
  return collisions.length === 0 ? 0 : 1;
}
