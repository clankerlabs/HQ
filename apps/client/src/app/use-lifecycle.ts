// src/app/use-lifecycle.ts -- a component's state as a lifecycle (@clankerlabs/common/core/lifecycle): its state is
// what the lifecycle says, an event the lifecycle refuses changes nothing, and the answer to an
// event is known at once (so a handler can act on `r.ok` and `r.effects` in the same tick).

import { useCallback, useRef, useState } from "react";

import {
  transition,
  type Lifecycle,
  type TransitionResult,
} from "@clankerlabs/common/core/lifecycle";

/** -> [state, send(event) -> the lifecycle's step result]. */
export function useLifecycle<S extends string, E extends string, C>(
  lifecycle: Lifecycle<S, E, C>,
): [S, (event: E) => TransitionResult<S>] {
  const now = useRef<S>(lifecycle.initial);
  const [state, setState] = useState<S>(lifecycle.initial);
  const send = useCallback(
    (event: E): TransitionResult<S> => {
      const r = transition(lifecycle, now.current, event);
      if (r.ok && r.state !== now.current) {
        now.current = r.state;
        setState(r.state);
      }
      return r;
    },
    [lifecycle],
  );
  return [state, send];
}

/**
 * One lifecycle per key (the cards of a screen): -> [state(key), send(key, event)]. `send` answers
 * at once with the lifecycle's step result, whoever else has sent since.
 */
export function useLifecycleMap<S extends string, E extends string, C>(
  lifecycle: Lifecycle<S, E, C>,
): [(key: string) => S, (key: string, event: E) => TransitionResult<S>] {
  const now = useRef<Record<string, S | undefined>>({});
  const [, changed] = useState(0);
  const state = useCallback(
    (key: string): S => now.current[key] || lifecycle.initial,
    [lifecycle],
  );
  const send = useCallback(
    (key: string, event: E): TransitionResult<S> => {
      const r = transition(
        lifecycle,
        now.current[key] || lifecycle.initial,
        event,
      );
      if (r.ok && r.state !== (now.current[key] || lifecycle.initial)) {
        now.current[key] = r.state;
        changed((n) => n + 1);
      }
      return r;
    },
    [lifecycle],
  );
  return [state, send];
}
