// src/delete.machine.test.ts -- every (state, event) pair of deleting a message is decided.

import test from 'node:test';
import assert from 'node:assert/strict';

import { expectTable } from '@clankerlabs/common/core/machine-test';
import { enumerate } from '@clankerlabs/common/core/machine';
import { deletion } from './delete.machine.ts';

const no = { refused: true } as const;

test('the delete machine: every (state, event) pair is decided', () => {
  const pairs = expectTable(deletion, {
    idle: { ask: { to: 'asking' }, cancel: no, confirm: no, deleted: no, failed: no },
    asking: {
      ask: no, // asked once
      cancel: { to: 'idle' },
      confirm: { to: 'deleting', effects: ['send-delete'] },
      deleted: no,
      failed: no,
    },
    deleting: {
      ask: no,
      cancel: no,
      confirm: no, // busy: a second tap is not a second request
      deleted: { to: 'gone' },
      failed: { to: 'idle', effects: ['say-failed'] },
    },
    gone: { ask: no, cancel: no, confirm: no, deleted: no, failed: no },
  });
  assert.equal(pairs, enumerate(deletion).length);
});
