// src/app/useMachine.js -- a component's state as a machine (@clankerlabs/common/core/machine): its state is
// what the machine says, an event the machine refuses changes nothing, and the answer to an
// event is known at once (so a handler can act on `r.ok` and `r.effects` in the same tick).

import { useCallback, useRef, useState } from 'react';

import { step } from '@clankerlabs/common/core/machine';

/** -> [state, send(event) -> the machine's step result]. */
export function useMachine(machine) {
  const now = useRef(machine.initial);
  const [state, setState] = useState(machine.initial);
  const send = useCallback(
    (event) => {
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
export function useMachineMap(machine) {
  const now = useRef({});
  const [, changed] = useState(0);
  const state = useCallback((key) => now.current[key] || machine.initial, [machine]);
  const send = useCallback(
    (key, event) => {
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
