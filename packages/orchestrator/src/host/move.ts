import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { messageOf } from "@clankerlabs/common/core/values";
import { transition } from "@clankerlabs/common/core/lifecycle";
import {
  discoverScript,
  fetchTextVia,
  parseDiscovery,
  type Discovered,
} from "../container/fleet-sync.ts";
import { loadContainerInput } from "../container/load-input.ts";
import { isPodInput, type PodInput } from "../container/container-input.ts";
import { isPodRecord } from "../container/pod-record.ts";
import { provisionPod } from "../container/pod-provision.ts";
import { pullTokenRef } from "../container/secrets.ts";
import type { Registry } from "../container/checkpoint.ts";
import {
  ensureReaderImage,
  exportVolume,
  hostHasImage,
  importVolume,
  ReaderImageMissing,
  VolumeInTheWay,
  isDockerData,
  observeHost,
  startContainers,
  stopContainers,
  volumeFate,
  type Observed,
  type ObservedPod,
} from "../container/volume-copy.ts";
import { podPerDeveloperSecrets } from "../container/egress.ts";
import type { ContainerDeps } from "../container/deps.ts";
import type { SshRunner, SshTarget } from "../transport/ssh.ts";
import { infraForHost, rootOutputs } from "../infra/index.ts";
import { manualDnsRecords } from "../init/init-host.ts";
import {
  gatewayFieldValue,
  gatewayRefEntriesFor,
  GATEWAY_DATA_VOLUME,
  TOOLS_CONTAINER,
} from "../schema/gateway-config.ts";
import { webOrigin } from "../schema/origin.ts";
import { servesOnTailnet, tailnetGatewayHost } from "../schema/tailnet.ts";
import { secretName } from "../schema/refs.ts";
import { registryHost } from "../schema/safe.ts";
import { requiredSecrets } from "../schema/preflight.ts";
import type { HostSpec } from "../schema/host.ts";
import { appCallbackUrl } from "../setup/github-app.ts";
import { setupPlan } from "../setup/plan.ts";
import { hostUp } from "./up.ts";
import { openState } from "./state.ts";
import { secretsProvider, secretStoreOf } from "./secrets.ts";
import { withHostShell } from "./host-shell.ts";
import { readGatewayOptions } from "./gateway-options.ts";
import {
  GATEWAY_DATA_MAX_BYTES,
  backupGatewayData,
  describeInventory,
  GatewayRestoreRefused,
  restoreGatewayData,
  toolsNote,
  type GatewayInventory,
} from "./gateway-data.ts";
import {
  hostMoveLifecycle,
  type MoveEvent,
  type MoveState,
} from "./move-lifecycle.ts";
import { UNPACKED_MAX_BYTES, sizeOf } from "./archive-wire.ts";

/**
 * `hq host move --from <id> --to <id>`: a host's people, their pods and its gateway moved to another
 * host of the same fleet, as the resumable machine of `move-lifecycle.ts`. The source is never deleted
 * from or changed beyond the stop of its containers: going back is starting it again (`--unfreeze`).
 *
 * What it copies: the stored credentials a second host needs (the gateway's broker key, connect key
 * and the GitHub App's values, so the connected services and the hook URLs keep working; each pod
 * owner's own `NAME__LOGIN` secrets; what a target already holds is left), the gateway's data with
 * that of the tools server beside it (`gateway backup|restore`, host/gateway-data.ts) and each pod's volumes (container/volume-copy.ts),
 * every one checked against what the source read. Then it provisions the pods on the target from the
 * same fleet file, on those volumes. What it prints for a person, with the exact values: the DNS
 * records when the target's names are kept by hand, the App's callback URL and the new `--server`.
 *
 * What it does not copy, and why, is in docs/moving-hosts.md: a pod's tailnet device (two devices
 * cannot hold one identity), its ssh keys (a provision writes them), the host's own state and stored
 * credentials beyond the list above, and the containers' bind-mounted files (a provision writes them).
 */

/** A host id as `--from` and `--to` take it (`hosts/<id>.yml`). */
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class MoveError extends Error {}

/**
 * Something is in the way, or a copy differs from what the source read: nothing is wrong with the
 * engine, and the record stays where it is. `kind` names the event the machine takes.
 */
export class MoveRefusal extends Error {
  readonly kind: "refused" | "mismatch";
  readonly problems: string[];

  constructor(kind: "refused" | "mismatch", problems: string[]) {
    super(problems.join("; "));
    this.kind = kind;
    this.problems = problems;
  }
}

/** What a gateway's data holds, as the move records it (counts only). */
type Counts = Pick<
  GatewayInventory,
  "workspaces" | "boards" | "signIns" | "connections" | "hooks"
>;

export interface MoveRecord {
  version: 1;
  from: string;
  to: string;
  /** A label's value: what a volume or a container the move made is marked with. */
  id: string;
  state: MoveState;
  /** The pods (compose projects) the move began with; any other on the source refuses the run. */
  pods?: string[];
  /** The containers the move stopped, or is about to, on the source: what `--unfreeze` starts. */
  frozen?: string[];
  progress: {
    gateway?: "started" | "done";
    inventory?: Counts;
    /** What the target's gateway held right after the restore: the move's own data, whatever it was. */
    restored?: Counts;
    /** A volume's name to the digest the target read: what is in place. */
    volumes: Record<string, string>;
  };
}

export function recordPath(root: string, from: string, to: string): string {
  return path.join(root, ".orchestrator", "move", `${from}--${to}.json`);
}

function serialise(r: MoveRecord): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

export function readRecord(
  file: string,
  from: string,
  to: string,
): MoveRecord | undefined {
  if (!fs.existsSync(file)) return undefined;
  let r: Partial<MoveRecord>;
  try {
    r = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MoveRecord>;
  } catch {
    throw new MoveError(
      `${file} is not JSON: delete it to start the move again (it holds names, counts and digests, nothing else; nothing on either host is undone by deleting it)`,
    );
  }
  if (
    r.version !== 1 ||
    r.from !== from ||
    r.to !== to ||
    typeof r.id !== "string" ||
    !/^[a-f0-9]{12}$/.test(r.id) ||
    !hostMoveLifecycle.stateNames.includes(r.state as MoveState) ||
    typeof r.progress?.volumes !== "object"
  )
    throw new MoveError(
      `${file} is not the record of this move: delete it to start again`,
    );
  return r as MoveRecord;
}

/** What a plan reads, for the report: the refusals, and one line per fact. */
export interface MovePlan {
  problems: string[];
  lines: string[];
  /** The compose projects of the source's pods. */
  pods: string[];
}

/** What the engine does for each step: the real ones read and change the hosts, a test's are fakes. */
export interface MoveSteps {
  /**
   * Reads both hosts (the second one when it is up) and the fleet, and the credentials the second host
   * lacks. Changes nothing, and stops nothing on the second host in a dry run.
   */
  plan(rec: MoveRecord, o: { dryRun: boolean }): Promise<MovePlan>;
  /** Copies the credentials, brings the target up, checks it holds nothing of the move's. */
  bringTargetUp(plan: MovePlan, rec: MoveRecord): Promise<void>;
  /** Stops the source's gateway and pods; `intent` gets the names BEFORE any is stopped. */
  freeze(
    plan: MovePlan,
    rec: MoveRecord,
    intent: (names: string[]) => void,
  ): Promise<void>;
  /** Puts the gateway's data and every volume on the target, noting each as it is in place. */
  copy(plan: MovePlan, rec: MoveRecord, progress: ProgressSink): Promise<void>;
  /** Provisions each pod on the target. */
  cutOver(plan: MovePlan, rec: MoveRecord): Promise<void>;
  /** Reads the target: every pod container runs. */
  verify(plan: MovePlan, rec: MoveRecord): Promise<void>;
  /** Starts the named containers on the source again. */
  unfreeze(
    names: string[],
  ): Promise<{ started: string[]; notStarted: string[] }>;
  /** What a person still does, with the values. */
  handover(plan: MovePlan, rec: MoveRecord): Promise<string[]>;
}

interface ProgressSink {
  /**
   * `started` is recorded once the target's gateway is known to hold nothing, or only what an earlier
   * run of this move put there, and BEFORE the restore; `done` after it. Undefined takes `started` back:
   * the restore was refused and changed nothing.
   */
  gateway(state: "started" | "done" | undefined, inventory?: Counts): void;
  /** What the target's gateway held right after the restore (before it is compared). */
  restored(counts: Counts): void;
  volume(name: string, digest: string): void;
}

export interface MoveReport {
  from: string;
  to: string;
  state: MoveState;
  previous: MoveState | null;
  /** The target serves: the only exit 0. */
  ok: boolean;
  dryRun: boolean;
  effects: string[];
  problems: string[];
  /** What the plan read, one line each. */
  lines: string[];
  /** What was done in this run. */
  done: string[];
  /** What a person does now that the move is verified. */
  handover: string[];
  next: string[];
}

export interface MoveRunDeps {
  /** The HQ folder: where the record is kept. */
  root: string;
  from: string;
  to: string;
  steps: MoveSteps;
  newId?: () => string;
  log?: (line: string) => void;
  dryRun?: boolean;
  unfreeze?: boolean;
}

/**
 * One run: the record says where the move is, the plan is read afresh, and each step the machine names
 * is done until one is refused or the move is verified. Run it again to resume.
 */
export async function runMove(deps: MoveRunDeps): Promise<MoveReport> {
  const { from, to } = deps;
  for (const [flag, id] of [
    ["--from", from],
    ["--to", to],
  ] as const)
    if (!HOST_ID.test(id))
      throw new MoveError(
        `${flag} takes a host id (hosts/<id>.yml), not \`${id}\``,
      );
  if (from === to)
    throw new MoveError(
      "--from and --to are the same host: there is nothing to move",
    );
  const log = deps.log ?? (() => {});
  const file = recordPath(deps.root, from, to);
  const held = readRecord(file, from, to);
  const previous = held?.state ?? null;
  const rec: MoveRecord = held ?? {
    version: 1,
    from,
    to,
    id: (deps.newId ?? (() => randomBytes(6).toString("hex")))(),
    state: hostMoveLifecycle.initial,
    progress: { volumes: {} },
  };
  let onDisk: string | undefined = held ? serialise(held) : undefined;
  const effects: string[] = [];
  const done: string[] = [];
  const report: MoveReport = {
    from,
    to,
    state: rec.state,
    previous,
    ok: false,
    dryRun: deps.dryRun === true,
    effects,
    problems: [],
    lines: [],
    done,
    handover: [],
    next: [],
  };

  /** ONE atomic write, refused when the file is not what this run last saw: another run moved it. */
  const persist = (): void => {
    const text = serialise(rec);
    if (text === onDisk) return;
    const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    if (now !== onDisk)
      throw new MoveError(
        `${file} changed while this run was working (another \`host move\` of the same pair?): run again`,
      );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The folder ignores itself: nothing in it is meant to be committed.
    const ignore = path.join(path.dirname(file), "..", ".gitignore");
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
    onDisk = text;
  };
  const feed = (event: MoveEvent): void => {
    const r = transition(hostMoveLifecycle, rec.state, event);
    if (!r.ok)
      throw new MoveError(`host move: ${rec.state} cannot take ${event}`);
    rec.state = r.state;
    effects.push(...r.effects);
  };
  const finish = (): MoveReport => {
    if (!report.dryRun) persist();
    report.state = rec.state;
    report.ok = rec.state === "verified";
    report.next = nextSteps(report, rec);
    return report;
  };

  // --unfreeze: the way back. It starts what the move stopped and changes nothing else.
  if (deps.unfreeze) {
    if (rec.state === "planned") {
      report.problems.push("the move has not stopped anything on " + from);
      report.state = rec.state;
      return report;
    }
    const names = rec.frozen ?? [];
    const r = report.dryRun
      ? { started: [], notStarted: [] }
      : await deps.steps.unfreeze(names);
    if (r.notStarted.length) {
      report.problems.push(
        `did not start again on ${from}: ${r.notStarted.join(", ")} (\`hq host diagnostics --host ${from}\` shows why)`,
      );
      return finish();
    }
    done.push(
      names.length
        ? `started again on ${from}: ${names.join(", ")}`
        : `nothing had been stopped on ${from}`,
    );
    if (!report.dryRun) {
      rec.frozen = [];
      if (rec.state === "verified") {
        done.push(
          `${to} serves the same people as ${from} now: take the pods of one of them down (\`hq container teardown\`) before anyone works`,
        );
        return finish();
      }
      // What was copied is a copy of a source that runs again: it is made again from a fresh stop.
      if (rec.state !== "cut_over")
        rec.progress = {
          ...(rec.progress.gateway ? { gateway: "started" as const } : {}),
          ...(rec.progress.restored ? { restored: rec.progress.restored } : {}),
          volumes: {},
        };
      feed("unfroze");
    }
    return finish();
  }

  if (rec.state === "verified") {
    report.handover = await deps.steps.handover(
      { problems: [], lines: [], pods: rec.pods ?? [] },
      rec,
    );
    return finish();
  }

  // The plan is read afresh every run: the hosts and the fleet may have moved since the last.
  const plan = await deps.steps.plan(rec, { dryRun: report.dryRun });
  report.lines = plan.lines;
  if (plan.problems.length) {
    report.problems.push(...plan.problems);
    if (!report.dryRun) feed("refused");
    return finish();
  }
  if (report.dryRun) return finish();

  try {
    for (;;) {
      const at = rec.state;
      if (at === "planned") {
        log(`host move ${from} -> ${to}: bringing ${to} up`);
        await deps.steps.bringTargetUp(plan, rec);
        rec.pods = plan.pods;
        feed("target_ready");
        done.push(
          `${to} is up and holds the stored credentials ${from} gave it`,
        );
      } else if (at === "target_up") {
        log(`host move: stopping ${from}'s gateway and pods`);
        await deps.steps.freeze(plan, rec, (names) => {
          rec.frozen = [...new Set([...(rec.frozen ?? []), ...names])];
          persist();
        });
        feed("froze");
        done.push(
          `stopped on ${from}: ${(rec.frozen ?? []).join(", ") || "nothing was running"}`,
        );
      } else if (at === "frozen") {
        log(
          `host move: copying the gateway's data and the pods' volumes to ${to}`,
        );
        await deps.steps.copy(plan, rec, {
          gateway: (state, inventory) => {
            if (state) rec.progress.gateway = state;
            else delete rec.progress.gateway;
            if (inventory) rec.progress.inventory = inventory;
            persist();
          },
          restored: (counts) => {
            rec.progress.restored = counts;
            persist();
          },
          volume: (name, digest) => {
            rec.progress.volumes[name] = digest;
            persist();
          },
        });
        feed("copied");
        done.push(
          `copied to ${to}: ${rec.progress.gateway === "done" ? "the gateway's data, " : ""}${Object.keys(rec.progress.volumes).length} volume(s)`,
        );
      } else if (at === "copied") {
        log(`host move: provisioning the pods on ${to}`);
        await deps.steps.cutOver(plan, rec);
        feed("cut_over");
        done.push(`provisioned on ${to}: ${plan.pods.join(", ") || "no pod"}`);
      } else if (at === "cut_over") {
        await deps.steps.verify(plan, rec);
        feed("verified");
        report.handover = await deps.steps.handover(plan, rec);
        done.push(`${to} serves what ${from} served`);
      } else break;
      persist();
    }
  } catch (e) {
    if (!(e instanceof MoveRefusal)) {
      persist();
      throw e;
    }
    report.problems.push(...e.problems);
    feed(e.kind);
  }
  return finish();
}

function nextSteps(r: MoveReport, rec: MoveRecord): string[] {
  const again = `hq host move --from ${r.from} --to ${r.to}`;
  if (r.state === "verified") return [];
  if (r.dryRun)
    return r.problems.length
      ? ["fix what is listed, then read the plan again"]
      : [`run \`${again}\` to do it`];
  if (r.problems.length) {
    const back =
      rec.state === "frozen" ||
      rec.state === "copied" ||
      rec.state === "cut_over" ||
      (rec.frozen ?? []).length
        ? [`to go back instead, start ${r.from} again: \`${again} --unfreeze\``]
        : [];
    return [
      `fix what is listed, then run \`${again}\` again: it resumes at ${rec.state}`,
      ...back,
    ];
  }
  return [`run \`${again}\` again: it resumes at ${rec.state}`];
}

export function renderMove(r: MoveReport): string {
  const out = [
    `host move ${r.from} -> ${r.to}${r.dryRun ? " (dry run)" : ""}: ${r.state}`,
  ];
  if (r.previous !== null && r.previous !== r.state)
    out.push(`  (was ${r.previous})`);
  for (const l of r.lines) out.push(`  ${l}`);
  for (const d of r.done) out.push(`  done: ${d}`);
  for (const p of r.problems) out.push(`  ${p}`);
  if (r.handover.length) {
    out.push("", "what you do now:");
    r.handover.forEach((h, i) => out.push(`  ${i + 1}. ${h}`));
  }
  for (const n of r.next) out.push("", `next: ${n}`);
  return out.join("\n");
}

// ── the real steps ───────────────────────────────────────────────────────────

export interface RealMoveOptions {
  from: HostSpec;
  to: HostSpec;
  deps: ContainerDeps;
  fleetFlag: string | undefined;
  /** The inner Docker's images are left on the source: the pods pull them again. */
  withoutDockerData: boolean;
}

/** A pod found on the source: its record, its containers and volumes as the host holds them. */
interface FoundPod {
  record: Discovered;
  observed: ObservedPod;
}

/** The stored name of a gateway row on `spec`: the field's `secret:` reference, else the row's default. */
function gatewayName(
  spec: HostSpec,
  row: ReturnType<typeof gatewayRefEntriesFor>[number],
): string | undefined {
  const v = spec.gateway
    ? gatewayFieldValue(spec.gateway, row.field!)
    : undefined;
  const ref = typeof v === "string" ? v : row.defaultRef;
  return ref ? secretName(ref) : undefined;
}

/**
 * The credentials the target reads that the source's store may hold: the gateway's (the same broker
 * key and connect key, so the data's connected services and the hook URLs stay valid; the App's id,
 * key and client), and each person's own `NAME__LOGIN`. Source name to target name; never the cluster
 * and identity rows (a row with a `when` of `clustered` or `identified`): they belong to one gateway's
 * place among others, so a second gateway signs with its own key and its peers pin that one.
 */
export function secretsToCarry(
  from: HostSpec,
  to: HostSpec,
  inputs: readonly PodInput[],
): { source: string; target: string }[] {
  const out = new Map<string, string>();
  const add = (source: string, target = source) => out.set(target, source);
  if (from.gateway && !from.gateway.remote && to.gateway && !to.gateway.remote)
    for (const row of gatewayRefEntriesFor(from.gateway)) {
      if (row.when === "clustered" || row.when === "identified") continue;
      const s = gatewayName(from, row);
      const t = gatewayName(to, row);
      if (s && t) add(s, t);
    }
  for (const input of inputs) {
    const perDeveloper = podPerDeveloperSecrets(
      input.members.map((m) => m.manifest),
      input.user,
    );
    for (const m of input.members) {
      for (const s of requiredSecrets(to, m.manifest)) {
        // The host's own (cloud, ssh) belong to the target's own place; a pod's are the person's.
        if (s.from !== "manifest" || perDeveloper.has(s.name)) continue;
        add(s.name);
      }
      for (const n of m.manifest.env.optionalSecrets)
        if (!perDeveloper.has(n)) add(n);
    }
    for (const stored of perDeveloper.values()) add(stored);
  }
  return [...out].map(([target, source]) => ({ source, target }));
}

/**
 * What a person does once the target serves, with the exact values: the DNS records (when the
 * target's names are kept by hand), the callback to add to the GitHub App, the new `--server`, and how
 * to go back. Pure, so a test reads every line.
 */
export function handoverLines(o: {
  from: HostSpec;
  to: HostSpec;
  address: string | undefined;
  hooks: number;
}): string[] {
  const { from, to } = o;
  const out: string[] = [];
  const records = o.address ? manualDnsRecords(to, o.address) : [];
  if (records.length)
    out.push(
      `create ${records.length > 1 ? "these DNS records" : "this DNS record"} where you keep the names of ${to.id} (a certificate is requested the first time each name is visited):\n     ${records.join("\n     ")}`,
    );
  if (to.gateway && !to.gateway.remote) {
    const callback = appCallbackUrl(to);
    const oldCallback = from.gateway ? appCallbackUrl(from) : undefined;
    if (callback !== oldCallback)
      out.push(
        `add this callback URL to the GitHub App (only the App's owner can change it: its settings, under Callback URL; keep the old one until ${from.id} is gone): ${callback}`,
      );
    const server = webOrigin(to, to.gateway.host);
    const oldServer = from.gateway
      ? webOrigin(from, from.gateway.host)
      : undefined;
    out.push(
      `everyone signs in again at the new name: \`hq login --server ${server}\`${server === oldServer ? "" : ` (it was ${oldServer ?? "none"})`}`,
    );
    if (o.hooks)
      out.push(
        `${o.hooks} incoming hook URL(s) carry the gateway's name: register the new URLs where they are used`,
      );
    if (servesOnTailnet(from) && tailnetGatewayHost(from))
      out.push(
        `${from.id}'s gateway device ${tailnetGatewayHost(from)} stays on your tailnet until you delete it there (the admin console, Machines), once ${from.id} is gone`,
      );
  }
  out.push(
    `${from.id} was only stopped: its data, volumes and records are as they were. Start it again with \`hq host move --from ${from.id} --to ${to.id} --unfreeze --yes\` (two hosts then hold the same people: take the target's pods down first), and remove it when you are sure (\`hq container teardown\` and \`hq host down --host ${from.id}\`)`,
  );
  return out;
}

const COUNT_KEYS = [
  "workspaces",
  "boards",
  "signIns",
  "connections",
  "hooks",
] as const;

/**
 * Whether the target's gateway may take the source's data, from what it holds now. A gateway that
 * holds nothing takes it. One that holds data takes it (and the data is replaced) ONLY when an earlier
 * run of this move began the restore (`started`) and what it holds is exactly what the source read:
 * that is the move's own, left by a restore that was cut short after the data was in. Any other data is
 * somebody's, and a move never replaces it (there is no `--replace` here: the person clears it, or
 * chooses another target).
 */
export function gatewayReplacement(o: {
  started: boolean;
  /** What an earlier run of this move read on the target right after its restore. */
  restored?: Counts | undefined;
  target: GatewayInventory;
  source: Counts;
  host: string;
}): { replace: boolean } | { refuse: string } {
  if (!o.target.holdsData) return { replace: false };
  const same = (c: Counts | undefined) =>
    c !== undefined && COUNT_KEYS.every((k) => o.target[k] === c[k]);
  if (o.started && (same(o.source) || same(o.restored)))
    return { replace: true };
  return {
    refuse: `host ${o.host}'s gateway holds data this move did not put there (${describeInventory(o.target)}), and a move replaces none: clear it (\`hq gateway backup --host ${o.host}\` keeps a copy first) or choose another target`,
  };
}

/** The reads and writes of a gateway's data the move makes: the real ones, or a test's. */
export interface GatewayDataIo {
  backup: typeof backupGatewayData;
  restore: typeof restoreGatewayData;
}

/**
 * The gateway's data from the source to the target, checked against what the source read. The target is
 * read FIRST: nothing is recorded as started, and nothing is replaced, unless it holds nothing or only
 * the move's own data (`gatewayReplacement`), so a restore that was refused leaves the record as it was.
 */
export async function moveGatewayData(
  o: {
    from: HostSpec;
    to: HostSpec;
    deps: { ssh: SshRunner; log: (line: string) => void };
    srcT: SshTarget;
    dstT: SshTarget;
    started: boolean;
    /** What an earlier run read on the target after its restore (`MoveRecord.progress.restored`). */
    restored?: Counts | undefined;
    progress: ProgressSink;
  },
  io: GatewayDataIo = {
    backup: backupGatewayData,
    restore: restoreGatewayData,
  },
): Promise<void> {
  const { from, to, deps, progress } = o;
  const backup = await io.backup(from, deps, o.srcT);
  const held = await io.backup(to, { ...deps, log: () => {} }, o.dstT);
  const verdict = gatewayReplacement({
    started: o.started,
    restored: o.restored,
    target: held.inventory,
    source: backup.inventory,
    host: to.id,
  });
  if ("refuse" in verdict) throw new MoveRefusal("refused", [verdict.refuse]);
  progress.gateway("started");
  const restored = await io
    .restore(to, deps, o.dstT, backup.archive, { replace: verdict.replace })
    .catch((e: unknown) => {
      if (!(e instanceof GatewayRestoreRefused)) throw e;
      // Changed nothing: it is not a restore that began, so the record does not say one did.
      if (!o.started) progress.gateway(undefined);
      throw new MoveRefusal("refused", [
        `host ${to.id}'s gateway took data between the check and the restore, and a move replaces none: clear it or choose another target; nothing was changed`,
      ]);
    });
  const tools = toolsNote(to, restored.tools);
  if (tools) deps.log(`host move: ${tools}`);
  const a = backup.inventory;
  const b = restored.after;
  progress.restored({
    workspaces: b.workspaces,
    boards: b.boards,
    signIns: b.signIns,
    connections: b.connections,
    hooks: b.hooks,
  });
  const differs = COUNT_KEYS.filter((k) => a[k] !== b[k]);
  if (differs.length)
    throw new MoveRefusal("mismatch", [
      `the gateway's data on ${to.id} differs from what ${from.id} read (${differs.map((k) => `${k}: ${a[k]} then ${b[k]}`).join(", ")}); run the move again, which replaces what this move put there`,
    ]);
  if (restored.health !== "healthy")
    throw new MoveRefusal("mismatch", [
      `the gateway on ${to.id} did not report healthy after the restore (${restored.health}): \`hq host diagnostics --host ${to.id}\` shows its logs`,
    ]);
  if (restored.toolsNotReady)
    throw new MoveRefusal("mismatch", [
      `the tools server on ${to.id} did not come back after the restore: \`hq host converge --host ${to.id}\` starts it again and shows what it said`,
    ]);
  progress.gateway("done", {
    workspaces: a.workspaces,
    boards: a.boards,
    signIns: a.signIns,
    connections: a.connections,
    hooks: a.hooks,
  });
  deps.log(
    `host move: the gateway's data (${describeInventory(a)}) is on ${to.id}`,
  );
}

/**
 * A host that is this machine (`transport.provider: local`) is the Docker daemon the engine runs on, so
 * two of them are ONE daemon: the gateway, the `traefik-public` network, the tailnet device and the
 * pods' project names are fixed there, and a target would find the source's own containers under the
 * names it is about to take. A move is between two machines, so the target is a server (`ssh`).
 */
export function assertTwoMachines(from: HostSpec, to: HostSpec): void {
  if (from.transport.provider === "local" && to.transport.provider === "local")
    throw new MoveError(
      `host ${from.id} and host ${to.id} are both this machine (\`transport.provider: local\`): they are one Docker daemon, with one gateway and one set of names, so there is nothing to move between them. Move to a host that is another machine (\`transport.provider: ssh\`)`,
    );
}

/** The gateway and the tools server beside it, the ones that run, in the order they start. */
const gatewayRunning = ({ gateway }: Observed): string[] => [
  ...(gateway?.running ? ["gateway"] : []),
  ...(gateway?.tools ? [TOOLS_CONTAINER] : []),
];

export function realMoveSteps(o: RealMoveOptions): MoveSteps {
  const { from, to, deps } = o;
  assertTwoMachines(from, to);
  const movesGateway = !!from.gateway && !from.gateway.remote;
  const inputs = new Map<string, PodInput>();
  let found: FoundPod[] = [];
  let sourceGateway: Observed["gateway"];
  const quiet = { ...deps, log: () => {} };

  /** Every pod record on the source, with what its host holds. */
  async function readSource(): Promise<{
    found: FoundPod[];
    records: Discovered[];
    gateway: Observed["gateway"];
  }> {
    return withHostShell(from, deps, "host move", async (t) => {
      const records = parseDiscovery(
        await deps.ssh.run(t, discoverScript(from), { log: () => {} }),
      );
      const projects = records
        .filter((d) => isPodRecord(d.record))
        .map((d) => d.project);
      const observed = await observeHost(deps, t, {
        projects,
        gatewayVolume: movesGateway ? GATEWAY_DATA_VOLUME : undefined,
      });
      return {
        records,
        found: records
          .filter((d) => isPodRecord(d.record))
          .map((d) => ({
            record: d,
            observed: observed.pods.find((p) => p.project === d.project) ?? {
              project: d.project,
              containers: [],
              volumes: [],
            },
          })),
        gateway: observed.gateway,
      };
    });
  }

  const copyFate = (key: string) => volumeFate(key, o.withoutDockerData);

  /** Runs `fn` on the second host when it is up; says why not when there is no host to reach yet. */
  async function reachTarget<T>(
    fn: (t: SshTarget) => Promise<T>,
  ): Promise<{ reached: true; value: T } | { reached: false; why: string }> {
    let entered = false;
    try {
      const value = await withHostShell(to, deps, "host move", async (t) => {
        entered = true;
        return fn(t);
      });
      return { reached: true, value };
    } catch (e) {
      if (entered) throw e;
      return {
        reached: false,
        why: messageOf(e).split("\n")[0]!,
      };
    }
  }

  /** The image each pod's volumes are read and written with: the pod's own, as the source runs it. */
  const readerImages = (): { project: string; image: string }[] =>
    found.flatMap((f) =>
      f.observed.image
        ? [{ project: f.record.project, image: f.observed.image }]
        : [],
    );

  /**
   * What the second host must not hold, read from it: a pod of the move, and (when `readData`) a gateway
   * that holds data, which is read by stopping that gateway for a moment. The images the volumes are read
   * with are looked for too. Reads only.
   */
  async function checkTarget(
    t: SshTarget,
    pods: readonly string[],
    rec: MoveRecord,
    c: { readData: boolean },
  ): Promise<{ problems: string[]; lines: string[] }> {
    const problems: string[] = [];
    const lines: string[] = [];
    const records = parseDiscovery(
      await deps.ssh.run(t, discoverScript(to), { log: () => {} }),
    );
    const there = records.filter((d) => pods.includes(d.project));
    if (there.length)
      problems.push(
        `host ${to.id} already holds ${there.map((d) => d.project).join(", ")}: a move never writes over a pod; take it down there (\`hq container purge\`) first`,
      );
    if (movesGateway && rec.progress.gateway === undefined) {
      const read = await observeHost(deps, t, {
        projects: [],
        gatewayVolume: GATEWAY_DATA_VOLUME,
      });
      if (!read.gateway)
        lines.push(`${to.id} runs no gateway yet: bringing it up starts one`);
      else if (c.readData) {
        const held = await backupGatewayData(to, quiet, t);
        if (held.inventory.holdsData)
          problems.push(
            `host ${to.id}'s gateway already holds data (${describeInventory(held.inventory)}), and a move replaces none of it: back it up and clear it, or choose another target`,
          );
      } else
        lines.push(
          `${to.id}'s gateway exists (${sizeOf(read.gateway.bytes)} of data): the run reads whether it is empty, which stops that gateway for a moment`,
        );
    }
    for (const { image } of new Map(
      readerImages().map((r) => [r.image, r]),
    ).values()) {
      if (await hostHasImage(deps, t, image)) continue;
      if (image.startsWith("localhost/"))
        problems.push(
          `the image ${image} that reads the volumes was built on ${from.id} and ${to.id} does not have it: build it there (\`hq host images --host ${to.id}\`), since a \`localhost/\` image cannot be pulled`,
        );
      else
        lines.push(
          `the image ${image} is not on ${to.id}: it is pulled there, with the pod's registry login, before anything is stopped`,
        );
    }
    return { problems, lines };
  }

  /**
   * The stored credentials the second host will hold from the first's store, and what a person still
   * gives it, from what both stores hold now. Writes nothing.
   */
  async function credentials(): Promise<{
    dst: ReturnType<typeof secretsProvider>;
    src: ReturnType<typeof secretsProvider>;
    carry: { source: string; target: string }[];
    problems: string[];
  }> {
    const problems: string[] = [];
    const srcState = await openState(from, deps);
    const dstState = await openState(to, deps);
    // What a Terraform folder answers for is not the store's to copy.
    const src = secretStoreOf(from, deps, srcState);
    const dst = secretsProvider(to, deps, dstState);
    const heldSrc = new Set(await src.list());
    const heldDst = new Set(await dst.list());
    const carry = secretsToCarry(from, to, [...inputs.values()]).filter(
      (c) => heldSrc.has(c.source) && !heldDst.has(c.target),
    );
    if (carry.length && !dst.set)
      problems.push(
        `${dst.describe()} has no write path the engine owns, so the credentials ${to.id} needs cannot be stored for it: store ${carry.map((c) => c.target).join(", ")} yourself, then run again`,
      );
    // What the target still lacks is a person's: its own cloud and ssh credentials.
    const grants = await setupPlan(to, deps);
    const carried = new Set(carry.map((c) => c.target));
    // The engine mints its own (host up does); a person gives the rest.
    const missing = grants.rows
      .filter(
        (r) =>
          r.required &&
          r.state !== "stored" &&
          r.method !== "engine" &&
          !carried.has(r.name),
      )
      .map((r) => r.name);
    const held = new Set([...heldDst, ...carried]);
    for (const input of inputs.values()) {
      const own = podPerDeveloperSecrets(
        input.members.map((m) => m.manifest),
        input.user,
      );
      for (const m of input.members)
        for (const s of requiredSecrets(to, m.manifest)) {
          if (s.from !== "manifest" || s.optional || own.has(s.name)) continue;
          if (!held.has(s.name) && !missing.includes(s.name))
            missing.push(s.name);
        }
      for (const stored of own.values())
        if (!held.has(stored) && !missing.includes(stored))
          missing.push(stored);
    }
    if (grants.storeError)
      problems.push(
        `the store of ${to.id} could not be read: ${grants.storeError}`,
      );
    if (missing.length)
      problems.push(
        `host ${to.id} still needs ${missing.join(", ")}, which only a person can give (\`hq setup plan --host ${to.id}\` says how)${carry.length ? `; the stored credentials ${from.id} would give it are not enough` : ""}`,
      );
    return { dst, src, carry, problems };
  }

  /** The login the provision uses for `image`'s registry, from the pod's own pull-token rule, or none. */
  async function registryFor(
    dst: ReturnType<typeof secretsProvider>,
    project: string,
    image: string,
  ): Promise<Registry | undefined> {
    const input = inputs.get(project);
    if (!input) return undefined;
    for (const m of input.members) {
      const ref = pullTokenRef(m.manifest, to, image, { member: true });
      if (!ref) continue;
      const name = secretName(ref);
      const token = (await dst.resolve([name]))[name];
      if (token) return { host: registryHost(image), user: input.user, token };
    }
    return undefined;
  }

  return {
    async plan(rec, run) {
      const problems: string[] = [];
      const lines: string[] = [];
      if (movesGateway) {
        if (from.gateway!.cluster)
          problems.push(
            `host ${from.id}'s gateway is a node of a cluster (\`gateway.cluster\`), whose data is spread over every node: copying one node is not built`,
          );
        if (!to.gateway)
          problems.push(
            `host ${to.id} has no \`gateway:\` block, and host ${from.id} runs a gateway: the gateway's data would have nowhere to go`,
          );
        else if (to.gateway.remote)
          problems.push(
            `host ${to.id}'s gateway is another host's (\`gateway.remote\`): move to a host that runs its own, or move the pods alone after the gateway is where you want it`,
          );
        else if (to.gateway.cluster)
          problems.push(
            `host ${to.id}'s gateway is a node of a cluster (\`gateway.cluster\`): copying the data into one node is not built`,
          );
      }
      const read = await readSource();
      found = read.found;
      sourceGateway = read.gateway;
      for (const d of read.records) {
        if (!isPodRecord(d.record))
          problems.push(
            `${d.project} (${d.user}) on ${from.id} is a single container, not a pod: \`hq host move\` moves pods; take it down there and provision it on ${to.id}`,
          );
        else if (d.record.phase === "tearing-down")
          problems.push(
            `${d.project} on ${from.id} is being torn down: finish that (\`hq container teardown\`) first`,
          );
      }
      const projects = found.map((f) => f.record.project);
      if (rec.pods) {
        for (const p of projects)
          if (!rec.pods.includes(p))
            problems.push(
              `${p} appeared on ${from.id} after this move began: take it down there, or delete ${recordPath(deps.root, from.id, to.id)} to plan the move again`,
            );
        for (const p of rec.pods)
          if (!projects.includes(p))
            problems.push(`${p} is gone from ${from.id} since this move began`);
      }
      if (movesGateway) {
        if (!sourceGateway)
          problems.push(
            `host ${from.id} has no gateway container: bring the host up first (\`hq host up --host ${from.id}\`)`,
          );
        else {
          lines.push(
            `gateway: ${sizeOf(sourceGateway.bytes)} of data on ${from.id}`,
          );
          if (sourceGateway.tools !== undefined) {
            const stays = !to.gateway?.tools
              ? "no-server"
              : to.gateway.host !== from.gateway?.host
                ? "other-name"
                : undefined;
            lines.push(
              stays
                ? `tools server: its accounts, connectors and automations stay on ${from.id}, ${stays === "no-server" ? `because ${to.id} runs none (\`gateway.tools\`)` : `because they belong to the people of ${from.gateway?.host}, and ${to.id}'s gateway is ${to.gateway?.host}`}`
                : "tools server: its accounts, connectors and automations go with the gateway's data",
            );
          }
          if (sourceGateway.bytes > GATEWAY_DATA_MAX_BYTES)
            problems.push(
              `host ${from.id}'s gateway data is ${sizeOf(sourceGateway.bytes)}, more than the ${sizeOf(GATEWAY_DATA_MAX_BYTES)} one copy carries; copy the volume \`${GATEWAY_DATA_VOLUME}\` on the host instead`,
            );
        }
      } else if (from.gateway?.remote)
        lines.push(
          `gateway: ${from.id}'s is another host's; nothing of it moves`,
        );
      // Each person's pod, read the way a provision on the target reads it.
      inputs.clear();
      for (const f of found) {
        const record = f.record.record;
        if (!isPodRecord(record)) continue;
        const loaded = await loadContainerInput({
          manifestPath: o.fleetFlag,
          host: to.id,
          user: record.user,
          ...(record.selected ? { entry: record.selected } : {}),
          verb: "provision",
          env: deps.env,
          root: deps.root,
          resolvers: { fetchText: fetchTextVia(deps.fetch) },
          deps,
        });
        for (const w of loaded.warnings) deps.log(`warning: ${w}`);
        if (!loaded.ok) {
          problems.push(
            ...loaded.errors.map(
              (e) => `${record.user}'s pod on ${to.id}: ${e}`,
            ),
          );
          continue;
        }
        if (!isPodInput(loaded.input)) {
          problems.push(
            `${record.user}: ${loaded.input.manifestPath} is not a fleet file with a \`pod:\` block, which is what moves`,
          );
          continue;
        }
        if (loaded.input.pod.project !== record.project) {
          problems.push(
            `${record.user}'s pod is ${record.project} on ${from.id} but would be ${loaded.input.pod.project} on ${to.id}: the volumes are named for the project, so the move would not find them`,
          );
          continue;
        }
        inputs.set(record.project, loaded.input);
        const copy = f.observed.volumes.filter(
          (v) => copyFate(v.key) === "copy",
        );
        const left = f.observed.volumes.filter(
          (v) => copyFate(v.key) !== "copy",
        );
        lines.push(
          `${record.user}: ${record.project}, ${f.observed.containers.length} container(s), ${copy.length} volume(s) to copy (${sizeOf(copy.reduce((n, v) => n + (Number.isFinite(v.bytes) ? v.bytes : 0), 0))})${left.length ? `, ${left.map((v) => v.key).join(", ")} left behind` : ""}`,
        );
        for (const v of f.observed.volumes) {
          if (copyFate(v.key) !== "copy") continue;
          if (!Number.isFinite(v.bytes))
            problems.push(
              `${v.name} on ${from.id} has no container of its pod to read it with`,
            );
          else if (v.bytes > UNPACKED_MAX_BYTES)
            problems.push(
              `${v.name} on ${from.id} holds ${sizeOf(v.bytes)}, more than one copy carries (${sizeOf(UNPACKED_MAX_BYTES)})${isDockerData(v.key) ? `: it is the inner Docker's images, which the pod pulls again; pass --without-docker-data to leave them` : `; copy the volume on the host instead`}`,
            );
        }
        if (f.observed.containers.length === 0)
          problems.push(
            `${record.project} on ${from.id} has a record and no container: \`hq container provision\` it there, or take it down`,
          );
      }
      if (!found.length) lines.push(`no pod on ${from.id}`);
      for (const f of found)
        if (f.observed.lacksTools)
          problems.push(
            `the image ${f.observed.image} of ${f.record.project} on ${from.id} lacks a tool the copy runs (GNU tar, find, sha256sum, sort): the volumes are read with the pod's own image, which must be a Debian or Ubuntu one`,
          );
      // What the second host must hold nothing of, when it is up to be read (a host that is not up yet
      // is read right after it is brought up, before anything is stopped on the first).
      if (rec.state === "planned") {
        const target = await reachTarget((t) =>
          checkTarget(t, projects, rec, { readData: !run.dryRun }),
        );
        if (target.reached) {
          problems.push(...target.value.problems);
          lines.push(...target.value.lines);
        } else
          lines.push(
            `${to.id} is not up to be read (${target.why}): it is read right after it is brought up, before anything is stopped on ${from.id}`,
          );
        const grants = await credentials();
        problems.push(...grants.problems);
        if (grants.carry.length)
          lines.push(
            `stored for ${to.id} from ${from.id}'s store: ${grants.carry.map((c) => c.target).join(", ")}`,
          );
      }
      return { problems, lines, pods: projects };
    },

    async bringTargetUp(plan, rec) {
      // 1. What stops the move is found before anything is written: the credentials only a person can give.
      const grants = await credentials();
      if (grants.problems.length)
        throw new MoveRefusal("refused", grants.problems);
      // 2. The stored credentials a second host needs, from the source's store; what it holds is left.
      const { src, dst, carry } = grants;
      if (carry.length) {
        const values = await src.resolve([
          ...new Set(carry.map((c) => c.source)),
        ]);
        for (const c of carry)
          await dst.set!(c.target, values[c.source]!, "host move");
        deps.log(
          `host move: stored on ${to.id}, from ${from.id}'s store: ${carry.map((c) => c.target).join(", ")}`,
        );
      }
      // 3. The target, up, with its gateway running (empty).
      const gw = await readGatewayOptions(to, deps, o.fleetFlag, (w) =>
        deps.log(`warning: ${w}`),
      );
      if (!gw.ok) throw new MoveRefusal("refused", gw.errors);
      await hostUp(to, deps, { ...gw.options });
      // 4. Nothing of the move's is on the target already, and the image that reads the volumes is.
      await withHostShell(to, deps, "host move", async (t) => {
        const read = await checkTarget(t, plan.pods, rec, { readData: true });
        if (read.problems.length)
          throw new MoveRefusal("refused", read.problems);
        const seen = new Set<string>();
        for (const { project, image } of readerImages()) {
          if (seen.has(image)) continue;
          seen.add(image);
          await ensureReaderImage(deps, t, {
            host: to.id,
            image,
            registry: await registryFor(dst, project, image),
          }).catch((e: unknown) => {
            if (e instanceof ReaderImageMissing)
              throw new MoveRefusal("refused", [e.message]);
            throw e;
          });
        }
      });
    },

    async freeze(_plan, _rec, intent) {
      await withHostShell(from, deps, "host move", async (t) => {
        const read = await observeHost(deps, t, {
          projects: found.map((f) => f.record.project),
          gatewayVolume: movesGateway ? GATEWAY_DATA_VOLUME : undefined,
        });
        const pods = read.pods.flatMap((p) => p.containers);
        const names = pods.map((c) => c.name);
        if (read.gateway) names.push("gateway");
        // Two tools servers on one data would each run its automations and spend its sign-ins.
        if (read.gateway?.tools !== undefined) names.push(TOOLS_CONTAINER);
        const running = [
          ...pods.filter((c) => c.running).map((c) => c.name),
          ...gatewayRunning(read),
        ];
        // Recorded before anything is stopped: a run that dies partway still knows what to start.
        intent(running);
        await stopContainers(deps, t, names);
        const after = await observeHost(deps, t, {
          projects: found.map((f) => f.record.project),
          gatewayVolume: movesGateway ? GATEWAY_DATA_VOLUME : undefined,
        });
        const still = [
          ...after.pods
            .flatMap((p) => p.containers)
            .filter((c) => c.running)
            .map((c) => c.name),
          ...gatewayRunning(after),
        ];
        if (still.length)
          throw new MoveRefusal("refused", [
            `${still.join(", ")} still run on ${from.id} after the stop (something restarts them): nothing was copied`,
          ]);
      });
    },

    async copy(_plan, rec, progress) {
      await withHostShell(from, deps, "host move", async (srcT) => {
        // Nothing may write to the data while it is read: a person's provision since the stop is refused.
        const now = await observeHost(deps, srcT, {
          projects: found.map((f) => f.record.project),
          gatewayVolume: movesGateway ? GATEWAY_DATA_VOLUME : undefined,
        });
        const running = [
          ...now.pods
            .flatMap((p) => p.containers)
            .filter((c) => c.running)
            .map((c) => c.name),
          ...gatewayRunning(now),
        ];
        if (running.length)
          throw new MoveRefusal("refused", [
            `${running.join(", ")} run on ${from.id} again since the stop, so what is read may be changing: run the move again (it stops them)`,
          ]);
        await withHostShell(to, deps, "host move", async (dstT) => {
          if (movesGateway && rec.progress.gateway !== "done")
            await moveGatewayData({
              from,
              to,
              deps,
              srcT,
              dstT,
              started: rec.progress.gateway === "started",
              restored: rec.progress.restored,
              progress,
            });
          for (const f of found) {
            const pod = f.observed;
            const image = pod.image;
            for (const v of pod.volumes) {
              if (copyFate(v.key) !== "copy" || rec.progress.volumes[v.name])
                continue;
              if (!image)
                throw new MoveRefusal("refused", [
                  `${pod.project} has no container to read ${v.name} with`,
                ]);
              const project = f.record.project;
              const exported = await exportVolume(deps, srcT, {
                host: from.id,
                volume: v.name,
                image,
              });
              const imported = await importVolume(deps, dstT, {
                host: to.id,
                volume: v.name,
                project,
                key: v.key,
                image,
                moveId: rec.id,
                archive: exported.archive,
              }).catch((e: unknown) => {
                if (e instanceof VolumeInTheWay)
                  throw new MoveRefusal("refused", [e.message]);
                throw e;
              });
              if (imported.digest !== exported.digest)
                throw new MoveRefusal("mismatch", [
                  `${v.name} on ${to.id} does not hold what ${from.id} read (its digest differs); run the move again, which makes it again`,
                ]);
              progress.volume(v.name, imported.digest);
              deps.log(
                `host move: ${v.name} (${sizeOf(exported.archive.length)} packed) is on ${to.id}`,
              );
            }
          }
        });
      });
    },

    async cutOver() {
      for (const [project, input] of inputs) {
        deps.log(`host move: provisioning ${project} on ${to.id}`);
        await provisionPod(input, deps);
      }
    },

    async verify(plan) {
      const problems: string[] = [];
      await withHostShell(to, deps, "host move", async (t) => {
        const read = await observeHost(deps, t, {
          projects: plan.pods,
          gatewayVolume: movesGateway ? GATEWAY_DATA_VOLUME : undefined,
        });
        for (const p of plan.pods) {
          const pod = read.pods.find((x) => x.project === p);
          if (!pod || !pod.containers.length)
            problems.push(`${p} has no container on ${to.id}`);
          else {
            const down = pod.containers.filter((c) => !c.running);
            if (down.length)
              problems.push(
                `${down.map((c) => c.name).join(", ")} of ${p} do not run on ${to.id}`,
              );
          }
        }
        if (movesGateway && !read.gateway?.running)
          problems.push(`the gateway does not run on ${to.id}`);
        if (movesGateway && to.gateway?.tools && !read.gateway?.tools)
          problems.push(`the tools server does not run on ${to.id}`);
      });
      if (problems.length) throw new MoveRefusal("mismatch", problems);
    },

    async unfreeze(names) {
      return withHostShell(from, deps, "host move --unfreeze", (t) =>
        startContainers(deps, t, names),
      );
    },

    async handover(_plan, rec) {
      const state = await openState(to, deps);
      const outputs = rootOutputs(await infraForHost(state).exportState());
      return handoverLines({
        from,
        to,
        address:
          typeof outputs.serverIp === "string" ? outputs.serverIp : undefined,
        hooks: rec.progress.inventory?.hooks ?? 0,
      });
    },
  };
}
