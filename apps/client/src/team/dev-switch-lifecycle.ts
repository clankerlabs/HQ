// src/team/dev-switch-lifecycle.ts -- switching which dev container the dev URL shows, as ONE lifecycle.
// A switch is `/select <name>` written in the agent's own channel: the agent runs the pod's own
// switch and its next heartbeat carries the new selection. Nothing confirms it but that selection
// changing, so a request nobody answers (the agent is offline, busy or gone) must not wait for
// ever, and must not stay queued to fire by itself later.
//
//   idle       nothing asked
//   sending    the `/select` message is being posted
//   waiting    posted; the pod has not shown the new one yet (up to SWITCH_WAIT_MS)
//   no_change  the window passed: "no change yet", with Cancel; the request is still queued
//
// Events: pick, sent, send_failed, landed (the pod shows it), timeout (the window passed), cancel.
// Cancel (and a new pick) withdraw the queued request: the message is deleted, so an agent that comes
// back later does not switch a dev URL the person gave up on.

import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";
import type { Message } from "../api/answers.ts";

export const SWITCH_WAIT_MS = 90_000;

export type SwitchState = "idle" | "sending" | "waiting" | "no_change";
export type SwitchLifecycleEvent =
  | "pick"
  | "sent"
  | "send_failed"
  | "landed"
  | "timeout"
  | "cancel";
/** What the caller may send: the lifecycle's events, and `tick` (turns into landed or timeout). */
export type SwitchEvent = SwitchLifecycleEvent | "tick";

/** The queued `/select` message: the caller deletes it to take the request back. */
type SwitchRequest = Message;

/** The switch: where it is, which dev container was asked for, since when, and the queued request. */
export interface Switch {
  readonly state: SwitchState;
  readonly slug: string | null;
  readonly at: number;
  readonly request: SwitchRequest | null;
  /** The queued request the caller must take back (delete). */
  readonly withdraw?: SwitchRequest;
}

/** Data by event: pick {slug, now}, sent {request, now}, tick {selected, now}. */
export interface SwitchData {
  readonly slug?: string;
  readonly now?: number;
  readonly request?: SwitchRequest | null;
  readonly selected?: string | null;
}

export const devSwitch = defineLifecycle<SwitchState, SwitchLifecycleEvent>({
  name: "dev_switch",
  initial: "idle",
  events: ["pick", "sent", "send_failed", "landed", "timeout", "cancel"],
  states: {
    idle: { on: { pick: { to: "sending" } } },
    sending: { on: { sent: { to: "waiting" }, send_failed: { to: "idle" } } },
    waiting: {
      on: {
        landed: { to: "idle" },
        timeout: { to: "no_change" },
        cancel: { to: "idle", effects: ["withdraw"] },
      },
    },
    no_change: {
      on: {
        landed: { to: "idle" },
        pick: { to: "sending", effects: ["withdraw"] },
        cancel: { to: "idle", effects: ["withdraw"] },
      },
    },
  },
});

const IDLE: Switch = { state: "idle", slug: null, at: 0, request: null };
export const idleSwitch = (): Switch => IDLE;

/**
 * The switch after an event: `{state, slug, at, request, withdraw?}`, or the same record when the lifecycle
 * refuses it. `withdraw` is the queued request the caller must take back (delete). Data by event:
 * pick {slug, now}, sent {request, now}, tick {selected, now} (turns into landed or timeout).
 */
export function nextSwitch(
  sw: Switch,
  event: SwitchEvent,
  data: SwitchData = {},
): Switch {
  let e: SwitchLifecycleEvent;
  if (event === "tick") {
    if (data.selected !== undefined && data.selected === sw.slug) e = "landed";
    else if (
      sw.state === "waiting" &&
      data.now !== undefined &&
      data.now - sw.at >= SWITCH_WAIT_MS
    )
      e = "timeout";
    else return sw;
  } else {
    e = event;
  }
  const r = transition(devSwitch, sw.state, e);
  if (!r.ok) return sw;
  const withdraw = r.effects.includes("withdraw") ? sw.request : null;
  let slug = sw.slug;
  let at = sw.at;
  let request = sw.request;
  if (e === "pick")
    ({ slug, at, request } = {
      slug: data.slug ?? null,
      at: data.now ?? 0,
      request: null,
    });
  if (e === "sent")
    ({ request, at } = { request: data.request || null, at: data.now ?? 0 });
  if (r.state === "idle")
    ({ slug, request, at } = { slug: null, request: null, at: 0 });
  return withdraw
    ? { state: r.state, slug, at, request, withdraw }
    : { state: r.state, slug, at, request };
}
