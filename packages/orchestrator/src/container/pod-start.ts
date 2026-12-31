import { shellQuote } from "../host/converge.ts";
import type { PodPlan } from "../plan/plan.ts";
import type { ContainerDeps } from "./deps.ts";
import { lockPreamble } from "./host-scripts.ts";
import type { PodPaths } from "./layout.ts";
import { podMemberStartEffects } from "./pod-member-start-lifecycle.ts";
import type { PodContext } from "./pod-open.ts";
import {
  type AnyContainerRecord,
  isPodRecord,
  startingFromRecord,
} from "./pod-record.ts";
import { replanForHost } from "./pod-state.ts";
import { dq } from "./script-text.ts";
import { verifySelect } from "./verify.ts";

/**
 * The workflow's half of the public switch:
 * `factory-pod-select <slug>` inside `net` — the ONE applier, which takes
 * the pod's flock itself (the same file the engine's verbs take on the
 * host), so this script carries no lock preamble. The applier's exit code
 * travels as `select-rc=` (the ssh seam rejects on non-zero, and the code
 * is what maps to a verdict), its lines as they are. A `net` that is not
 * running is answered with `select-rc=4` — a code the applier never uses —
 * before any exec, so docker's own exit 1 is never read as "applied".
 */
export function selectScript(net: string, slug: string): string {
  return `set -u
if [ "$(docker container inspect -f '{{.State.Running}}' ${shellQuote(net)} 2>/dev/null)" != true ]; then
  echo "${dq(net)} is not running — run provision first"
  echo "select-rc=4"
  exit 0
fi
OUT=$(docker exec ${shellQuote(net)} factory-pod-select ${shellQuote(slug)} 2>&1); RC=$?
printf '%s\\n' "$OUT"
echo "select-rc=$RC"
`;
}

/**
 * The ONE record write that finishes a start (pod-member-start-lifecycle.ts), under the pod's flock
 * and only while the record still holds that start's intent (`pod.starting.slug`), in place (the
 * inode every member's read-only mount follows). `promote` drops the intent. `revert` drops the
 * member from `pod.started`, drops the intent and, when the name is on the member, puts it back on
 * the member selected before the start (else the first other container member) in the same edit;
 * it prints that member as `pod-start-reselect=`, for the applier in `net` to load its routes and
 * front door. `pod-start=none`: no such intent, nothing was written.
 */
function podStartOutcomeScript(c: {
  paths: Pick<PodPaths, "dir" | "routes" | "lock" | "record">;
  slug: string;
  outcome: "promote" | "revert";
  /** ISO time a revert stamps as the new `selectedAt`. */
  at: string;
}): string {
  const q = shellQuote;
  const { paths } = c;
  const tmp = `${paths.record}.tmp.start`;
  const edit =
    c.outcome === "promote"
      ? "del(.pod.starting)"
      : `(.pod.starting.previous // "") as $p
  | .pod.started = ((.pod.started // []) - [$s])
  | (if (.pod.started | length) == 0 then del(.pod.started) else . end)
  | del(.pod.starting)
  | if .selected == $s then
      [.repos[] | select(.kind == "container" and .slug != $s)] as $c
      | ((($c | map(select(.slug == $p)))[0]) // $c[0]) as $m
      | if $m == null then . else .selected = $m.slug | .selectedAt = $at | .repo = {url: $m.url, slug: $m.slug, name: $m.name} | .pod.frontDoor.target = $m.sshPort end
    else . end`;
  return `${lockPreamble(paths, "select")}if [ ! -f ${q(paths.record)} ] || [ "$(jq -r '.pod.starting.slug // ""' ${q(paths.record)} 2>/dev/null)" != ${q(c.slug)} ]; then
  echo "pod-start=none"
  exit 0
fi
BEFORE=$(jq -r '.selected // ""' ${q(paths.record)})
jq --arg s ${q(c.slug)} --arg at ${q(c.at)} '${edit}' ${q(paths.record)} > ${q(tmp)} \
  && cat ${q(tmp)} > ${q(paths.record)} || { rm -f ${q(tmp)}; exit 1; }
rm -f ${q(tmp)}
echo "pod-start=${c.outcome === "promote" ? "promoted" : "reverted"}"
AFTER=$(jq -r '.selected // ""' ${q(paths.record)})
if [ "$BEFORE" != "$AFTER" ]; then echo "pod-start-reselect=$AFTER"; fi
`;
}

/**
 * Finish a start: `verified` promotes it, `failed` reverts it (the record first, in one write,
 * then the applier in `net` for the name it put back). Best effort when `strict` is off: the
 * start's own run calls it on its way out and never masks the failure that called it; a write that
 * did not land leaves the intent for the next verb. `strict`: a verb finishing a LEFTOVER start
 * does not go on over an intent it could not finish.
 */
export async function finishStart(c: {
  ctx: Pick<PodContext, "paths" | "target"> & { pod: Pick<PodPlan, "net"> };
  slug: string;
  event: "verified" | "failed";
  deps: ContainerDeps;
  strict?: boolean;
}): Promise<void> {
  const { ctx, slug, deps } = c;
  const effects = podMemberStartEffects("starting", c.event);
  const outcome = effects.includes("promote") ? "promote" : "revert";
  const unfinished = (msg: string): void => {
    if (c.strict) throw new Error(`${msg} — run the verb again`);
    deps.log(`${msg} (the next verb finishes it)`);
  };
  let out: string;
  try {
    out = await deps.ssh.run(
      ctx.target,
      podStartOutcomeScript({
        paths: ctx.paths,
        slug,
        outcome,
        at: deps.now().toISOString(),
      }),
      { log: deps.log },
    );
  } catch (error) {
    const msg =
      outcome === "promote"
        ? `select: ${slug} came up but could not be recorded as started: ${(error as Error).message}`
        : `select: could not drop ${slug} from the started members: ${(error as Error).message}`;
    return unfinished(msg);
  }
  const done = /^pod-start=(promoted|reverted|none)$/m.exec(out)?.[1];
  if (done !== (outcome === "promote" ? "promoted" : "reverted")) {
    if (done === "none") return;
    const msg = `select: the record did not take the ${outcome} of ${slug}`;
    return unfinished(msg);
  }
  if (outcome === "promote") return;
  deps.log(`select: ${slug} is no longer recorded as started`);
  const back = /^pod-start-reselect=(\S+)$/m.exec(out)?.[1];
  if (!back || !effects.includes("reselect")) return;
  // The record names it already; the applier loads its routes and moves the front door.
  try {
    const res = await deps.ssh.run(
      ctx.target,
      selectScript(ctx.pod.net, back),
      {
        log: deps.log,
      },
    );
    const { rc, message } = parseSelectOutput(res);
    deps.log(
      rc === 0
        ? `select: ${slug} did not come up — the pod's name is back on ${back}`
        : `select: ${slug} did not come up and ${back} could not be selected again (exit ${rc ?? "?"}: ${message || "no detail"})`,
    );
  } catch (error) {
    deps.log(
      `select: ${slug} did not come up and ${back} could not be selected again: ${(error as Error).message}`,
    );
  }
}

/**
 * A start a run that did not finish left in the record: verified (the name is on it and the
 * pod's routes and front door reach it) and promoted, else reverted, before the verb's own work.
 * Returns whether there was one. Throws when it could not be finished.
 */
export async function finishLeftoverStart(
  ctx: PodContext,
  record: AnyContainerRecord | undefined,
  deps: ContainerDeps,
  verb: string,
): Promise<boolean> {
  const intent = startingFromRecord(record);
  if (!intent || !record || !isPodRecord(record)) return false;
  const { slug } = intent;
  deps.log(
    `${verb}: ${slug} was left starting by a run that did not finish — verifying it first`,
  );
  const replanned = replanForHost(ctx, record, deps);
  const member = replanned.members.find((m) => m.plan.slug === slug);
  let ok = false;
  if (member && record.selected === slug) {
    try {
      await verifySelect({
        spec: ctx.input.spec,
        pod: { ...replanned.pod, selected: slug },
        member: { plan: member.plan, manifest: member.manifest },
        paths: { routes: ctx.paths.routes },
        target: ctx.target,
        deps: {
          ssh: deps.ssh,
          fetch: deps.fetch,
          sleep: deps.sleep,
          log: deps.log,
        },
      });
      ok = true;
    } catch (error) {
      deps.log(`${verb}: ${slug} did not verify: ${(error as Error).message}`);
    }
  } else {
    deps.log(
      `${verb}: ${slug} ${member ? "is not the pod's selection any more" : "is no longer a member of the pod"}, so it cannot be verified — its start is undone`,
    );
  }
  await finishStart({
    ctx,
    slug,
    event: ok ? "verified" : "failed",
    deps,
    strict: true,
  });
  if (ok) deps.log(`${verb}: ${slug} is up and recorded as started`);
  return true;
}

export function parseSelectOutput(output: string): {
  rc: number | undefined;
  message: string;
} {
  const rc = /^select-rc=(\d+)$/m.exec(output)?.[1];
  const message = output
    .split("\n")
    .filter((l) => l.length > 0 && !/^select-rc=/.test(l))
    .join("\n");
  return { rc: rc === undefined ? undefined : Number(rc), message };
}
