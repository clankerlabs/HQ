import { transition } from "@clankerlabs/common/core/lifecycle";
import {
  exposureLifecycle,
  type ExposureEvent,
  type ExposureState,
} from "./exposure-lifecycle.ts";
import { registrationWaits } from "../schema/host.ts";
import type { ProbeTcp } from "./probe.ts";

/**
 * The public TCP/22 of a host whose spec says it is closed, reconciled.
 *
 * `host up` on a host the tailnet cannot reach yet applies the firewall TWICE (22 open for the
 * one converge that joins it, then the committed spec). Between the two applies the runner can
 * die, and the second apply can be skipped because the tailnet path is broken; either way 22 is
 * left open and the old run ended green. The exposure is therefore never remembered: every verb
 * that touches the host LOOKS (does the public 22 answer? can this runner reach the host over the
 * tailnet?) and `exposure-lifecycle.ts` decides what follows:
 *   - closed: nothing to do;
 *   - open, reachable over the tailnet: apply the committed (closed) spec, wait for the cloud's
 *     firewall to take it, and fail if 22 still answers;
 *   - open, not reachable: closing would strand the host, so the run FAILS loudly instead.
 */

/**
 * How long the cloud's firewall gets to take an apply: `attempts` probes of the public 22, the pause
 * between them `delayMs`, then twice that and so on (`registrationWaits`, the registration check's
 * own backoff, capped at 30 s).
 */
export interface ExposureSettle {
  attempts: number;
  delayMs: number;
}

export const DEFAULT_EXPOSURE_SETTLE: ExposureSettle = {
  attempts: 8,
  delayMs: 5_000,
};

/** 22 is open from the internet and this run could not close it. A verb that throws this exits non-zero. */
export class ExposureError extends Error {
  readonly state: ExposureState;
  constructor(message: string, state: ExposureState) {
    super(message);
    this.name = "ExposureError";
    this.state = state;
  }
}

export interface ReconcileExposureInput {
  /** What the run is doing, for the log: `host up`, `host converge`, `host diagnostics`. */
  verb: string;
  hostId: string;
  serverIp: string;
  /** The tailnet tag the ACL must let reach itself on 22 (named in the failure). */
  tag?: string;
  probeTcp: ProbeTcp;
  settle: ExposureSettle;
  log: (line: string) => void;
  /** Evaluated only when 22 answers: can this runner reach the host over the tailnet right now? */
  tailnetReachable: () => Promise<boolean>;
  /** Apply the committed (closed) spec. Absent: observe only, warn, never fail (diagnostics). */
  close?: () => Promise<void>;
  /** The committed spec was applied just before this call: wait for the cloud, do not apply again. */
  justApplied?: boolean;
  /** This run applied the bootstrap firewall and nothing closed it since: 22 is open whatever one probe says. */
  knownOpen?: boolean;
  /** Tests shorten the wait. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ExposureReport {
  state: ExposureState;
  /** An apply closed it in this call. */
  applied: boolean;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function reconcileExposure(
  input: ReconcileExposureInput,
): Promise<ExposureReport> {
  const { verb, hostId, serverIp, log } = input;
  const sleep = input.sleep ?? wait;
  let state: ExposureState = exposureLifecycle.initial;
  let effects: readonly string[] = [];
  const fire = (event: ExposureEvent) => {
    const r = transition(exposureLifecycle, state, event);
    if (!r.ok)
      throw new Error(
        `exposure: ${event} is not legal in ${state} (${r.reason})`,
      );
    state = r.state;
    effects = r.effects;
  };
  const answers = () => input.probeTcp(serverIp, 22);
  const fail = (message: string): never => {
    log(`::error::${message}`);
    throw new ExposureError(message, state);
  };
  const way = `fix the tailnet path${input.tag ? ` (the ACL must let ${input.tag} reach itself on 22)` : ""} and run \`hq host up --host ${hostId}\` to close it`;

  // 1. Look. A just-applied closing spec gives the cloud its first probe here too.
  const open = (await answers()) || input.knownOpen === true;
  if (!open) {
    fire("observe_closed");
    log(`firewall: TCP/22 on ${serverIp} is closed from the internet`);
    return { state, applied: false };
  }
  const reachable = input.justApplied ? true : await input.tailnetReachable();
  fire(reachable ? "observe_open_reachable" : "observe_open_unreachable");

  if (effects.includes("fail-loudly")) {
    const message = `${verb}: ${hostId} is not reachable over the tailnet, and TCP/22 on ${serverIp} is OPEN to the internet; ${way}`;
    if (!input.close) {
      // Observing only: say it, do not fail the read-only verb.
      log(`::warning::${message}`);
      return { state, applied: false };
    }
    return fail(message);
  }

  // 2. Open and the host is reachable: the committed spec closes it.
  if (!input.close) {
    log(
      `::warning::TCP/22 on ${serverIp} still answers from the internet — the firewall has not been closed; run \`hq host converge --host ${hostId}\` (it closes it when the host is reachable over the tailnet)`,
    );
    return { state, applied: false };
  }
  let applied = false;
  if (!input.justApplied) {
    log(
      `firewall: TCP/22 on ${serverIp} still answers (a bootstrap firewall left open) and ${hostId} is reachable over the tailnet — applying the committed firewall to close it`,
    );
    await input.close();
    applied = true;
  }

  // 3. The cloud's firewall lags an apply by seconds: probe for a while before the verdict.
  const attempts = Math.max(1, input.settle.attempts);
  const waits = registrationWaits({ ...input.settle, attempts });
  // A just-applied run already spent its first probe on the look above.
  let probes = input.justApplied ? 1 : 0;
  for (;;) {
    if (probes > 0 && probes >= attempts) break;
    if (probes > 0) await sleep(waits[probes - 1]!);
    probes += 1;
    if (!(await answers())) {
      fire("close_applied");
      log(`firewall: TCP/22 on ${serverIp} is closed from the internet`);
      return { state, applied };
    }
  }
  fire("close_failed");
  return fail(
    `${verb}: TCP/22 on ${serverIp} still answers from the internet after the committed firewall was applied (${probes} probes over ${Math.round(waits.slice(0, probes - 1).reduce((a, b) => a + b, 0) / 1000)} s); check the firewall in the cloud console and run \`hq host up --host ${hostId}\` again`,
  );
}
