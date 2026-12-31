import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * The rotation of the gateway's broker secret as ONE lifecycle (`orchestrator secrets rotate
 * GATEWAY_BROKER_SECRET`). Its state is what the host's store holds: a previous key (the value the secret had
 * before its last rotation) that differs from the secret.
 *
 *   idle         no previous key: gateway verifies under the secret alone, and a plain rotation ends every
 *                token signed under the old value at once
 *   overlapping  a previous key is stored: gateway verifies under the secret OR the previous key and signs
 *                under the secret alone, so tokens of the old value keep working until `--finish`
 *
 * Events: `overlap` (`--overlap`), `finish` (`--finish`), `plain` (a rotation with neither flag).
 *
 * A second `overlap` is refused: it would overwrite the only previous key, and every pod still holding a
 * capability under it would be locked out. The effects are ordered so a run that dies half way leaves a state
 * that reads right: `write-previous` runs BEFORE the secret is replaced (a death between leaves a previous
 * equal to the secret, which is no overlap), and `clear-previous` (the previous key set EQUAL to the secret,
 * because no store takes an empty value) runs AFTER the new secret is written (a death between leaves the
 * overlap open with the new secret in place: the same command run again ends it).
 */
export const brokerRotationLifecycle = defineLifecycle({
  name: "broker_rotation",
  initial: "idle",
  events: ["overlap", "finish", "plain"],
  states: {
    idle: {
      on: {
        overlap: { to: "overlapping", effects: ["write-previous"] },
        finish: { to: "idle" },
        plain: { to: "idle" },
      },
    },
    overlapping: {
      on: {
        finish: { to: "idle", effects: ["clear-previous"] },
        plain: { to: "idle", effects: ["clear-previous"] },
      },
    },
  },
});

export type BrokerRotationState = "idle" | "overlapping";
export type BrokerRotationEvent = "overlap" | "finish" | "plain";

/** The state the store says: `overlapping` only when it holds a previous key that is not the secret itself. */
export function brokerRotationStateOf(
  previous: string | undefined,
  current: string | undefined,
): BrokerRotationState {
  return previous !== undefined &&
    previous !== "" &&
    current !== undefined &&
    previous !== current
    ? "overlapping"
    : "idle";
}

/** The effects the lifecycle asks for (none when the pair is refused). */
export function brokerRotationEffects(
  state: BrokerRotationState,
  event: BrokerRotationEvent,
): readonly string[] {
  const r = transition(brokerRotationLifecycle, state, event);
  return r.ok ? r.effects : [];
}

/** Why a pair is refused, or undefined when it is allowed. */
export function brokerRotationRefusal(
  state: BrokerRotationState,
  event: BrokerRotationEvent,
): string | undefined {
  return transition(brokerRotationLifecycle, state, event).ok
    ? undefined
    : "an overlap is already open: finish the overlap first (`secrets rotate GATEWAY_BROKER_SECRET --finish`, once every pod has been provisioned again), because a second `--overlap` would destroy the only previous key";
}
