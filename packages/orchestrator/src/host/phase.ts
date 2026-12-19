import { step, type Machine } from "../machine/machine.js";

/**
 * A run's place in a machine: where it is, and the one way to move it. A verb that is a sequence of
 * steps calls `fire(event)` at the START of each step, so a step the machine does not allow from the
 * state the run is in is refused before it does anything: `fire` throws, naming the machine, the
 * state and the event. A step that throws ends the verb, so a run that reaches the next `fire` has
 * finished the step before it.
 */
export interface Phase<S extends string, E extends string, C> {
  /** Where the run is. */
  readonly state: S;
  /** Take `event`; returns the effects the machine names for the move. Throws when it is refused. */
  fire(event: E, ctx?: C): readonly string[];
}

/** A run of `machine`, at its initial state (or at `from`, a state a record or an observation named). */
export function phase<S extends string, E extends string, C = undefined>(
  machine: Machine<S, E, C>,
  from: S = machine.initial,
): Phase<S, E, C> {
  let at = from;
  return {
    get state() {
      return at;
    },
    fire(event, ctx) {
      const r = step(machine, at, event, ctx);
      if (!r.ok)
        throw new Error(
          `${machine.name}: ${event} is not legal in ${at} (${r.reason})`,
        );
      at = r.state;
      return r.effects;
    },
  };
}
