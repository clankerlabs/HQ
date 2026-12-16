// src/dictation.machine.test.ts -- every (state, event) pair of dictation is decided.

import test from 'node:test';
import assert from 'node:assert/strict';

import { expectTable } from '@clankerlabs/common/core/machine-test';
import { enumerate, step } from '@clankerlabs/common/core/machine';
import { dictation } from './dictation.machine.ts';

const no = { refused: true } as const;

test('the dictation machine: every (state, event) pair is decided', () => {
  const pairs = expectTable(dictation, {
    off: {
      start: { to: 'listening', effects: ['listen'] },
      stop: no,
      denied: no,
      rekey: no,
      teardown: { to: 'off' },
    },
    listening: {
      start: no, // one dictation at a time
      stop: { to: 'off', effects: ['stop-listening'] },
      denied: { to: 'off', effects: ['stop-listening', 'say-refused'] },
      rekey: { to: 'off', effects: ['stop-listening'] },
      teardown: { to: 'off', effects: ['stop-listening'] },
    },
  });
  assert.equal(pairs, enumerate(dictation).length);
});

test('every way out of listening stops the recognition', () => {
  for (const event of ['stop', 'denied', 'rekey', 'teardown']) {
    const r = step(dictation, 'listening', event);
    assert.ok(r.ok && r.state === 'off' && r.effects.includes('stop-listening'), event);
  }
});
