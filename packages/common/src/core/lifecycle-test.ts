/**
 * The table-test helper of the lifecycle kit (`@clankerlabs/common/core/lifecycle-test`).
 * It asserts by throwing (no test framework imported), so it runs under jest, `node --test`
 * or a plain script. A lifecycle's table test calls `expectTable` with an outcome for EVERY
 * (state, event) pair: adding a state or an event without deciding its pairs fails here.
 */
import {
  enumerate,
  transition,
  type Lifecycle,
  type RefusalReason,
} from "./lifecycle.js";

/** What a pair must do: move to a state (with the effects it names), or be refused. */
export type Outcome<S extends string = string, C = unknown> =
  | {
      readonly to: S;
      readonly effects?: readonly string[];
      /** The context handed to the guards for this row. */
      readonly ctx?: C;
    }
  | {
      /** `true`: any refusal; a reason: that one. */
      readonly refused: true | RefusalReason;
      readonly ctx?: C;
    };

/** `{ [state]: { [event]: outcome | outcomes } }`: a list is checked row by row (guarded alternatives, each with its ctx). */
export type OutcomeTable<
  S extends string = string,
  E extends string = string,
  C = unknown,
> = {
  readonly [state in S]?: {
    readonly [event in E]?: Outcome<S, C> | readonly Outcome<S, C>[];
  };
};

const own = (o: object, k: string): boolean =>
  Object.prototype.hasOwnProperty.call(o, k);

/**
 * Check the whole table against the lifecycle. Throws one Error listing every missing pair,
 * every row naming a state or event the lifecycle does not have, and every mismatch.
 * Returns the number of pairs decided.
 */
export function expectTable<S extends string, E extends string, C>(
  lifecycle: Lifecycle<S, E, C>,
  outcomes: OutcomeTable<S, E, C>,
): number {
  const problems: string[] = [];
  const table = outcomes as Record<
    string,
    Record<string, Outcome<S, C> | readonly Outcome<S, C>[]> | undefined
  >;

  for (const state of Object.keys(table)) {
    if (!lifecycle.stateNames.includes(state as S)) {
      problems.push(`table names unknown state ${state}`);
      continue;
    }
    for (const event of Object.keys(table[state] ?? {})) {
      if (!lifecycle.events.includes(event as E)) {
        problems.push(`table names unknown event ${event} (state ${state})`);
      }
    }
  }

  let decided = 0;
  for (const { state, event } of enumerate(lifecycle)) {
    const row = own(table, state) ? table[state] : undefined;
    const cell = row && own(row, event) ? row[event] : undefined;
    if (cell === undefined) {
      problems.push(`missing outcome for ${state} on ${event}`);
      continue;
    }
    decided++;
    const list = (Array.isArray(cell) ? cell : [cell]) as readonly Outcome<
      S,
      C
    >[];
    for (const want of list) {
      const got = transition(lifecycle, state, event, want.ctx);
      if ("refused" in want) {
        if (got.ok) {
          problems.push(
            `${state} on ${event}: expected a refusal, got a move to ${got.state}`,
          );
        } else if (want.refused !== true && got.reason !== want.refused) {
          problems.push(
            `${state} on ${event}: expected refusal ${want.refused}, got ${got.reason}`,
          );
        }
      } else if (!got.ok) {
        problems.push(
          `${state} on ${event}: expected a move to ${want.to}, got refusal ${got.reason}`,
        );
      } else {
        if (got.state !== want.to) {
          problems.push(
            `${state} on ${event}: expected a move to ${want.to}, got ${got.state}`,
          );
        }
        const wantEffects = JSON.stringify(want.effects ?? []);
        if (JSON.stringify(got.effects) !== wantEffects) {
          problems.push(
            `${state} on ${event}: expected effects ${wantEffects}, got ${JSON.stringify(got.effects)}`,
          );
        }
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `lifecycle ${lifecycle.name}: the outcome table does not match:\n  ${problems.join("\n  ")}`,
    );
  }
  return decided;
}
