import * as path from "node:path";
import { fetchTextVia } from "../container/fleet-sync.ts";
import {
  applyStrict,
  doctor,
  renderDoctor,
  type DoctorReport,
} from "../doctor/doctor.ts";
import { FLEET_FILE, resolveFleetFile } from "../fleet/fleet-file.ts";
import { defaultTailscaleCli } from "../host/tailnet.ts";
import { defaultProbeTcp } from "../host/probe.ts";
import { defaultProbes } from "../doctor/readiness.ts";
import { openRepoInfra } from "../infra/repo.ts";
import { heldSecretNames } from "../infra/secrets-schema.ts";
import { CONFIG_FILE } from "../fleet/repo-files.ts";
import { fleetDoctor, repoDoctor } from "../doctor/repo-doctor.ts";
import { containerDeps, engineDeps, hostOption } from "./shared.ts";
import { flagString, type VerbContext } from "./context.ts";

/**
 * `orchestrator doctor`: with `--dir`/`--fleet`, do a repository's files agree
 * (repo-doctor.ts); else the offline SKEW report of a fleet (doctor.ts).
 */
export async function doctorVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const render = (r: DoctorReport) =>
    flags.json === true
      ? JSON.stringify(r, null, 2)
      : renderDoctor(r).replace(/\n$/, "");
  if (flags.dir !== undefined || flags.fleet !== undefined) {
    const dir = flagString(flags, "dir");
    const fleetFile = flagString(flags, "fleet");
    if (
      (flags.dir !== undefined && !dir) ||
      (flags.fleet !== undefined && !fleetFile)
    ) {
      io.err(
        `error: doctor --dir <repo> and --fleet <${FLEET_FILE}> each take a path`,
      );
      return 2;
    }
    const reports: DoctorReport[] = [];
    // `--stage <stage>` lets the replicas report read the stage's stored NAMES (never a value).
    const doctorStage = flagString(flags, "stage");
    if (dir)
      reports.push(
        await repoDoctor({
          dir,
          env: io.env,
          ...(doctorStage
            ? {
                storedNames: async () =>
                  heldSecretNames(
                    await openRepoInfra({
                      config: path.resolve(dir, CONFIG_FILE),
                      stage: doctorStage,
                      env: io.env,
                      log: () => {},
                      ...(io.infra ? { io: io.infra } : {}),
                    }),
                  ),
              }
            : {}),
        }),
      );
    if (fleetFile)
      reports.push(
        await fleetDoctor({
          file: fleetFile,
          env: io.env,
          fetchText: fetchTextVia(containerDeps(io).fetch),
        }),
      );
    const merged = applyStrict(
      {
        findings: reports.flatMap((r) => r.findings),
        ok: reports.every((r) => r.ok),
      },
      flags.strict === true,
    );
    io.out(render(merged));
    return merged.ok ? 0 : 1;
  }
  const deps = engineDeps(io);
  const h = hostOption(io, flagString(flags, "host"));
  if (h === null) return 1;
  // This device's own Tailscale client: the connection to the pod's device is read from it, and so is the
  // tailscale line of a host's readiness.
  const tailscale = io.tailscale ?? defaultTailscaleCli(io.env);
  const report = applyStrict(
    await doctor({
      file: resolveFleetFile(ctx.args[0]),
      root: deps.engineRoot ?? deps.root,
      tailscale,
      // With a host, its readiness: the checks of its profile (readiness.ts).
      ...(h.hostSpec || h.hostRef
        ? {
            readiness:
              io.readiness ??
              defaultProbes({
                env: io.env,
                tailscale,
                probeTcp: deps.probeTcp ?? defaultProbeTcp,
              }),
          }
        : {}),
      ...h,
    }),
    flags.strict === true,
  );
  io.out(render(report));
  return report.ok ? 0 : 1;
}
