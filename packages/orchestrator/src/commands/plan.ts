import * as fs from "node:fs";
import * as path from "node:path";
import { sizePods } from "../container/admission.ts";
import { podFixedMemoryMib } from "../pod/build.ts";
import { fetchTextVia } from "../container/fleet-sync.ts";
import { renderDiscoveryLine } from "../fleet/discover.ts";
import { FLEET_FILE, resolveFleetFile } from "../fleet/fleet-file.ts";
import { parseFleetText } from "../fleet/read.ts";
import { hostPlan } from "../host/up.ts";
import { loadHostSpec } from "../host/spec-file.ts";
import {
  planContainer,
  planPod,
  podOutline,
  renderPlanText,
  renderPodOutlineText,
} from "../plan/plan.ts";
import { isWorkspaceEntry } from "../schema/fleet.ts";
import { validateFile } from "../validate/validate.ts";
import { containerDeps, engineDeps, hostOption } from "./shared.ts";
import { emit, flagString, type VerbContext } from "./context.ts";

/** `orchestrator plan`: what provision would do for one developer's container or pod. */
export async function planVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const manifest = resolveFleetFile(ctx.args[0]);
  const user = flagString(flags, "user") ?? io.env.GITHUB_ACTOR;
  if (!user) {
    io.err("error: plan needs --user <login> (or GITHUB_ACTOR)");
    return 2;
  }
  const host = hostOption(io, flagString(flags, "host"));
  if (host === null) return 1;
  // One reader for every file kind (validate's): a standard
  // devcontainer.json renders the developer's container; a POD fleet
  // reads every enabled member's file through the engine's
  // one fetch seam (a fake in tests, `FACTORY_GITHUB_TOKEN` for a private
  // repo) and renders the pod. `--offline` never fetches: the outline the
  // fleet file alone decides, with a note naming what is missing.
  const report = await validateFile(manifest, {
    ...host,
    offline: flags.offline === true,
    resolvers: {
      env: io.env,
      fetchText: fetchTextVia(containerDeps(io).fetch),
    },
  });
  for (const w of report.warnings) io.err(`warning: ${w}`);
  for (const e of report.errors) io.err(`error: ${e}`);
  if (!report.ok || !report.host) return 1;
  const json = flags.json === true;
  if (report.kind === "fleet") {
    // A fleet without a `pod:` block lists repos, and `plan` renders ONE
    // developer's container or pod.
    if (!report.fleet?.pod) {
      io.err(
        `error: ${path.resolve(manifest)} is a fleet file (\`version: 1\`) without a \`pod:\` block — it lists repos, one container per developer per repo, and \`plan\` renders ONE developer's container or pod. Plan an entry's own .devcontainer/devcontainer.json with --host, or add \`pod:\` (docs/fleet.md) to plan the developer's pod`,
      );
      return 1;
    }
    const entry = flagString(flags, "entry");
    const hostId = report.host.id;
    if (!report.read) {
      const outline = podOutline(
        report.fleet.pod,
        report.repos ?? [],
        user,
        report.host,
        { entry, skipped: report.skipped },
      );
      emit(io, json, outline, (o) => renderPodOutlineText(o, hostId));
      return 0;
    }
    const pod = planPod(report.read, user, report.host, { entry });
    const discovery = report.discovery ?? [];
    io.out(
      json
        ? JSON.stringify(
            discovery.length ? { ...pod, discovery } : pod,
            null,
            2,
          )
        : discovery.length
          ? [
              renderPlanText(pod, hostId).replace(/\n+$/, ""),
              ...discovery.map((d) => renderDiscoveryLine(d)),
            ].join("\n")
          : renderPlanText(pod, hostId),
    );
    return 0;
  }
  if (!report.manifest) return 1;
  const plan = planContainer(report.manifest, report.host, user, report.zone);
  const hostId = report.host.id;
  emit(io, json, plan, (p) => renderPlanText(p, hostId));
  return 0;
}

/** `orchestrator plan host <id>`: the gated preview of the host stack, or with `--pods <n>` what n pods need. */
export async function planHostVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const id = ctx.args[0] ?? flagString(flags, "host");
  if (!id) {
    io.err("error: plan host needs <id>");
    return 2;
  }
  const deps = engineDeps(io);
  const spec = loadHostSpec(id, deps.root);
  // `--pods <n>`: what n pods of this fleet's shape need against the host
  // (a sum of memory ceilings; nothing is planned or applied).
  const podsFlag = flagString(flags, "pods");
  if (podsFlag !== undefined) {
    const n = Number(podsFlag);
    if (!Number.isInteger(n) || n < 1) {
      io.err("error: --pods needs a whole number of at least 1");
      return 2;
    }
    const fleetPath = path.resolve(
      resolveFleetFile(flagString(flags, "fleet")),
    );
    if (!fs.existsSync(fleetPath)) {
      io.err(
        `error: --pods reads the fleet's pod shape and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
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
    const members = parsed.fleet.repos.filter(
      (r) => r.enabled !== false && !isWorkspaceEntry(r),
    ).length;
    for (const line of sizePods(
      spec,
      {
        members,
        memberMemory: parsed.fleet.pod?.limits?.memory,
        memberCpus: parsed.fleet.pod?.limits?.cpus,
        fixedMib: podFixedMemoryMib([], true),
      },
      n,
    ))
      io.out(line);
    return 0;
  }
  const steps = await hostPlan(spec, deps);
  emit(
    io,
    flags.json === true,
    steps,
    (s) => `${s.length} planned step(s) for host ${spec.id}; DNS gate passed`,
  );
  return 0;
}
