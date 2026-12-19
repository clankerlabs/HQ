import { defineMachine, step } from "../machine/machine.js";

/**
 * The expiry of a host that should not outlive its run (an `ephemeral` state, `host up --ttl`) as ONE machine.
 * Its state is the word the host's own folder holds in `expiry/state`, so a timer that outlives the
 * process that made it, and a later verb, read the same fact:
 *
 *   unarmed   no `expiry/state`: the host has no end of its own
 *   armed     `armed`: `expiry/expires_at` is a moment in UTC, and a timer on the host is waiting for it
 *   expired   `expired`: the moment came and the timer stopped the host's containers; the host is left
 *             stopped (its images, volumes and state stay) until `host up` arms it again or `host down`
 *
 * Events: `arm` (`host up` of an ephemeral host, also to move the moment of a host already armed), `deadline`
 * (the timer found `expires_at` in the past), `disarm` (`host down`).
 *
 * `deadline` is refused where it has no meaning: nothing waits on an unarmed host, and an expired
 * one has already been stopped (the timer exits after it, so a second deadline never arrives).
 */
export const expiryMachine = defineMachine({
  name: "host_expiry",
  initial: "unarmed",
  events: ["arm", "deadline", "disarm"],
  states: {
    unarmed: {
      on: {
        arm: { to: "armed", effects: ["write-expiry", "start-timer"] },
        disarm: { to: "unarmed" },
      },
    },
    armed: {
      on: {
        // Moves the moment (the timer already waiting reads the file again); a timer that died is started.
        arm: { to: "armed", effects: ["write-expiry", "start-timer"] },
        deadline: {
          to: "expired",
          effects: ["sweep-scratch", "stop-containers", "record-expired"],
        },
        disarm: { to: "unarmed", effects: ["remove-expiry"] },
      },
    },
    expired: {
      on: {
        arm: { to: "armed", effects: ["write-expiry", "start-timer"] },
        disarm: { to: "unarmed", effects: ["remove-expiry"] },
      },
    },
  },
});

export type ExpiryState = "unarmed" | "armed" | "expired";
export type ExpiryEvent = "arm" | "deadline" | "disarm";

/** What the host says about its expiry: the state, and its moment when it has one. */
export type ExpiryStatus =
  | { state: "unarmed" }
  | { state: "armed" | "expired"; expiresAt: string };

/** The effects the machine asks for, or none when the pair is refused. */
export function expiryEffects(
  state: ExpiryState,
  event: ExpiryEvent,
): readonly string[] {
  const r = step(expiryMachine, state, event);
  return r.ok ? r.effects : [];
}
