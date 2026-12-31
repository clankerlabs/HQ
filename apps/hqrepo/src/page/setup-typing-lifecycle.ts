// The setup block's typing, as one lifecycle (hq-repo.tsx `SetupTerminal` runs it). Its state is one value:
// a position, whether a tab was picked and the timer are not kept apart, so a tick that runs after a
// pick sees the pick without looking at a flag of its own.
//
//   waiting  the block is not on screen yet: the first command is shown empty
//   typing   a command is being typed, two characters at a time, one after another
//   settled  every command of the picked tab is shown whole, and nothing types again
//
// Events: seen (the block came on screen), tick (the timer ran), pick (a tab was picked, or the page
// was opened with reduced motion). A tab picked while it types stops the typing for good. The table
// is test/setup-typing-lifecycle.test.ts.

/** What the previous move was, which decides how long the next one waits. */
export type After = "start" | "char" | "line";

export type Typing =
  | { readonly phase: "waiting" }
  | {
      readonly phase: "typing";
      readonly row: number;
      readonly col: number;
      readonly after: After;
    }
  | { readonly phase: "settled" };

export type TypingEvent = "seen" | "tick" | "pick";

export type TypingMove =
  | { readonly ok: true; readonly state: Typing }
  | { readonly ok: false; readonly reason: string };

/** The characters typed at each tick. */
export const CHARS_PER_TICK = 2;
/** How long the next tick waits, by what the last one did: the first line, another character, a finished line. */
export const DELAY_MS: Readonly<Record<After, number>> = {
  start: 300,
  char: 18,
  line: 650,
};

export const WAITING: Typing = { phase: "waiting" };
export const SETTLED: Typing = { phase: "settled" };

const refuse = (state: Typing, event: TypingEvent): TypingMove => ({
  ok: false,
  reason: `a ${state.phase} setup block takes no ${event}`,
});

/**
 * The move of `state` on `event`, or why it is refused. `lengths` are the lengths of the commands that
 * type, in order (the first tab's), so the lifecycle knows when the last one is done.
 */
export function nextTyping(
  state: Typing,
  event: TypingEvent,
  lengths: readonly number[],
): TypingMove {
  switch (state.phase) {
    case "waiting":
      if (event === "seen")
        return {
          ok: true,
          state: { phase: "typing", row: 0, col: 0, after: "start" },
        };
      if (event === "pick") return { ok: true, state: SETTLED };
      return refuse(state, event);
    case "typing": {
      if (event === "pick") return { ok: true, state: SETTLED };
      if (event !== "tick") return refuse(state, event);
      const col = state.col + CHARS_PER_TICK;
      const lineDone = col >= (lengths[state.row] ?? 0);
      if (!lineDone)
        return {
          ok: true,
          state: { phase: "typing", row: state.row, col, after: "char" },
        };
      const row = state.row + 1;
      return {
        ok: true,
        state:
          row >= lengths.length
            ? SETTLED
            : { phase: "typing", row, col: 0, after: "line" },
      };
    }
    case "settled":
      return event === "pick"
        ? { ok: true, state: SETTLED }
        : refuse(state, event);
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}

/** The line being typed and how much of it, for a tab of `rows` commands: whole when settled. */
export function position(
  state: Typing,
  rows: number,
): { row: number; col: number } {
  switch (state.phase) {
    case "waiting":
      return { row: 0, col: 0 };
    case "typing":
      return { row: state.row, col: state.col };
    case "settled":
      return { row: rows, col: 0 };
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}
