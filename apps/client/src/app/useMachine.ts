// src/app/useMachine.ts -- a component's state as a machine (@clankerlabs/common/core/machine): its state is
// what the machine says, an event the machine refuses changes nothing, and the answer to an
// event is known at once (so a handler can act on `r.ok` and `r.effects` in the same tick).

import { useCallback, useRef, useState } from 'react';

import { step, type Machine, type StepResult } from '@clankerlabs/common/core/machine';

/** -> [state, send(event) -> the machine's step result]. */
export function useMachine<S extends string, E extends string, C>(machine: Machine<S, E, C>): [S, (event: E) => StepResult<S>] {
  const now = useRef<S>(machine.initial);
  const [state, setState] = useState<S>(machine.initial);
  const send = useCallback(
    (event: E): StepResult<S> => {
      const r = step(machine, now.current, event);
      if (r.ok && r.state !== now.current) {
        now.current = r.state;
        setState(r.state);
      }
      return r;
    },
    [machine],
  );
  return [state, send];
}

/**
 * One machine per key (the cards of a screen): -> [state(key), send(key, event)]. `send` answers
 * at once with the machine's step result, whoever else has sent since.
 */
export function useMachineMap<S extends string, E extends string, C>(
  machine: Machine<S, E, C>,
): [(key: string) => S, (key: string, event: E) => StepResult<S>] {
  const now = useRef<Record<string, S | undefined>>({});
  const [, changed] = useState(0);
  const state = useCallback((key: string): S => now.current[key] || machine.initial, [machine]);
  const send = useCallback(
    (key: string, event: E): StepResult<S> => {
      const r = step(machine, now.current[key] || machine.initial, event);
      if (r.ok && r.state !== (now.current[key] || machine.initial)) {
        now.current[key] = r.state;
        changed((n) => n + 1);
      }
      return r;
    },
    [machine],
  );
  return [state, send];
}
