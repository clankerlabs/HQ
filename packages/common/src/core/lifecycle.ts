/**
 * The lifecycle kit: a lifecycle is DATA (states, events, transitions), validated once,
 * stepped by one pure function that never throws, and enumerable so a test can decide every
 * (state, event) pair.
 *
 * Zero dependencies, no platform global: the gateway's bundle, the web app and Node all use it. The base image and
 * the published `hq` carry this file alone, so it imports nothing, not even from this folder.
 * `expectTable`, the table-test helper, is the separate entry `./core/lifecycle-test`.
 */

/** One way out of a state. `guard` must return exactly `true` to allow it. */
export interface Transition<S extends string = string, C = unknown> {
  readonly to: S;
  /** A pure predicate over the caller's context. A guard that throws or returns anything but `true` refuses. */
  readonly guard?: (ctx: C) => boolean;
  /** Names of the outside effects the caller must perform (recorded as intent first, then done). Data only. */
  readonly effects?: readonly string[];
}

export interface StateSpec<
  S extends string = string,
  E extends string = string,
  C = unknown,
> {
  /** A final state: no event leaves it. Every other state must have an exit. */
  readonly terminal?: boolean;
  /**
   * The events this state answers. One transition, or an ordered list of guarded alternatives
   * (the first whose guard passes wins; only the last may be unguarded).
   */
  readonly on?: {
    readonly [event in E]?: Transition<S, C> | readonly Transition<S, C>[];
  };
}

export interface LifecycleSpec<
  S extends string = string,
  E extends string = string,
  C = unknown,
> {
  readonly name: string;
  readonly initial: S;
  /** Every event the lifecycle knows. A transition naming another event is a spec error. */
  readonly events: readonly E[];
  readonly states: { readonly [state in S]: StateSpec<S, E, C> };
}

export interface Lifecycle<
  S extends string = string,
  E extends string = string,
  C = unknown,
> {
  readonly name: string;
  readonly initial: S;
  /** In declaration order. */
  readonly stateNames: readonly S[];
  readonly events: readonly E[];
  readonly terminalStates: readonly S[];
  readonly spec: LifecycleSpec<S, E, C>;
}

export type RefusalReason =
  /** The state is not one of the lifecycle's. */
  | "unknown-state"
  /** The event is not one of the lifecycle's. */
  | "unknown-event"
  /** The state has no transition for the event (every event, from a terminal state). */
  | "no-transition"
  /** Every guard that applied said no. */
  | "guard-refused"
  /** A guard threw: counts as a refusal. */
  | "guard-threw";

export type TransitionResult<S extends string = string> =
  | {
      readonly ok: true;
      readonly state: S;
      readonly effects: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: RefusalReason;
      readonly detail?: string;
    };

export interface Pair<S extends string = string, E extends string = string> {
  readonly state: S;
  readonly event: E;
}

/** Thrown by `defineLifecycle` (and only there): every problem found, so one run shows them all. */
export class LifecycleSpecError extends Error {
  readonly problems: readonly string[];
  constructor(name: string, problems: readonly string[]) {
    super(`lifecycle ${name}: ${problems.join("; ")}`);
    this.name = "LifecycleSpecError";
    this.problems = problems;
  }
}

const has = (o: object, k: string): boolean =>
  Object.prototype.hasOwnProperty.call(o, k);

/** The transitions a state lists for an event as a list; null when it does not list the event. */
function alternatives(
  def: StateSpec<string, string, never>,
  event: string,
): readonly Transition<string, never>[] | null {
  const on = def.on as Record<string, unknown> | undefined;
  if (!on || typeof on !== "object" || !has(on, event)) return null;
  const t = on[event];
  if (Array.isArray(t)) return t as readonly Transition<string, never>[];
  return t ? [t as Transition<string, never>] : [];
}

/** Validate a spec and return the lifecycle. Throws `LifecycleSpecError` listing every problem. */
export function defineLifecycle<
  const S extends string,
  const E extends string,
  C = unknown,
>(spec: LifecycleSpec<S, E, C>): Lifecycle<S, E, C> {
  if (!spec || typeof spec !== "object") {
    throw new LifecycleSpecError("(unnamed)", ["the spec is not an object"]);
  }
  const problems: string[] = [];
  const name = typeof spec.name === "string" && spec.name ? spec.name : "";
  if (!name) problems.push("a lifecycle needs a name");

  const events: readonly string[] = Array.isArray(spec.events)
    ? spec.events
    : [];
  if (!Array.isArray(spec.events)) problems.push("events must be a list");
  const seenEvents = new Set<string>();
  for (const e of events) {
    if (typeof e !== "string" || e === "") {
      problems.push(`event ${JSON.stringify(e)} is not a non-empty string`);
    } else if (seenEvents.has(e)) {
      problems.push(`duplicate event ${e}`);
    }
    seenEvents.add(e);
  }

  const states =
    spec.states && typeof spec.states === "object"
      ? (spec.states as Record<string, StateSpec<string, string, never>>)
      : null;
  if (!states) problems.push("states must be an object");
  const stateNames = states ? Object.keys(states) : [];
  if (states && stateNames.length === 0) problems.push("no states");
  if (states && !has(states, spec.initial as string)) {
    problems.push(`initial state ${String(spec.initial)} does not exist`);
  }

  const terminalStates: string[] = [];
  for (const s of stateNames) {
    const def = states![s];
    if (!def || typeof def !== "object") {
      problems.push(`state ${s} is not an object`);
      continue;
    }
    const listed =
      def.on && typeof def.on === "object" ? Object.keys(def.on) : [];
    let exits = 0;
    for (const ev of listed) {
      if (!seenEvents.has(ev)) {
        problems.push(`state ${s} answers unknown event ${ev}`);
        continue;
      }
      const alts = alternatives(def, ev) ?? [];
      if (alts.length === 0) {
        problems.push(`state ${s} lists event ${ev} with no transition`);
      }
      alts.forEach((t, i) => {
        const at = alts.length > 1 ? `${s} on ${ev}[${i}]` : `${s} on ${ev}`;
        if (!t || typeof t !== "object" || typeof t.to !== "string") {
          problems.push(`${at}: a transition needs a target state`);
          return;
        }
        if (!has(states!, t.to)) {
          problems.push(`${at}: target ${t.to} does not exist`);
        } else if (t.to !== s) {
          exits++;
        }
        if (t.guard !== undefined && typeof t.guard !== "function") {
          problems.push(`${at}: guard must be a function`);
        }
        if (
          t.effects !== undefined &&
          (!Array.isArray(t.effects) ||
            t.effects.some((x: unknown) => typeof x !== "string"))
        ) {
          problems.push(`${at}: effects must be a list of names`);
        }
        if (t.guard === undefined && i < alts.length - 1) {
          problems.push(`${at}: an unguarded alternative must be the last`);
        }
      });
    }
    if (def.terminal === true) {
      terminalStates.push(s);
      if (listed.length > 0) {
        problems.push(`terminal state ${s} must not have transitions`);
      }
    } else if (exits === 0) {
      problems.push(
        `non-terminal state ${s} has no exit (declare terminal: true, or give it a transition to another state)`,
      );
    }
  }

  if (problems.length > 0) {
    throw new LifecycleSpecError(name || "(unnamed)", problems);
  }
  return Object.freeze({
    name,
    initial: spec.initial,
    stateNames: Object.freeze(stateNames) as readonly S[],
    events: Object.freeze([...events]) as readonly E[],
    terminalStates: Object.freeze(terminalStates) as readonly S[],
    spec,
  });
}

/**
 * One move. Pure and total: it never throws (a guard that throws is a refusal), and an
 * unknown state or event, which a persisted or remote value can be, is a refusal too.
 */
export function transition<S extends string, E extends string, C>(
  lifecycle: Lifecycle<S, E, C>,
  state: string,
  event: string,
  ctx?: C,
): TransitionResult<S> {
  try {
    const states = lifecycle.spec.states as Record<
      string,
      StateSpec<string, string, never>
    >;
    if (!has(states, state)) {
      return { ok: false, reason: "unknown-state", detail: state };
    }
    if (!lifecycle.events.includes(event as E)) {
      return { ok: false, reason: "unknown-event", detail: event };
    }
    const alts = alternatives(states[state]!, event);
    if (!alts || alts.length === 0) {
      return {
        ok: false,
        reason: "no-transition",
        detail: `${state} on ${event}`,
      };
    }
    for (const t of alts) {
      let allowed = true;
      if (t.guard) {
        try {
          allowed = (t.guard as (c: unknown) => boolean)(ctx) === true;
        } catch (cause) {
          return {
            ok: false,
            reason: "guard-threw",
            detail: cause instanceof Error ? cause.message : String(cause),
          };
        }
      }
      if (allowed) {
        return { ok: true, state: t.to as S, effects: [...(t.effects ?? [])] };
      }
    }
    return {
      ok: false,
      reason: "guard-refused",
      detail: `${state} on ${event}`,
    };
  } catch (cause) {
    // Not reachable for a lifecycle `defineLifecycle` returned; the contract is "never throws".
    return {
      ok: false,
      reason: "no-transition",
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/** Every (state, event) pair, state-major in declaration order: what a table test must decide. */
export function enumerate<S extends string, E extends string, C>(
  lifecycle: Lifecycle<S, E, C>,
): readonly Pair<S, E>[] {
  const pairs: Pair<S, E>[] = [];
  for (const state of lifecycle.stateNames) {
    for (const event of lifecycle.events) pairs.push({ state, event });
  }
  return pairs;
}
