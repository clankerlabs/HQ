// src/edit.machine.test.js -- every (state, event) pair of editing a message is decided.

import test from 'node:test';
import assert from 'node:assert/strict';

import { expectTable } from '@clankerlabs/common/core/machine-test';
import { enumerate, step } from '@clankerlabs/common/core/machine';
import { edit } from './edit.machine.js';

const no = { refused: true };

test('the edit machine: every (state, event) pair is decided', () => {
  const pairs = expectTable(edit, {
    editing: {
      save: { to: 'saving', effects: ['send-edit'] },
      saved: no,
      save_failed: no,
      typed: { to: 'editing' },
      cancel: { to: 'closed' },
    },
    saving: {
      save: no, // busy: Enter twice is one edit
      saved: { to: 'closed' },
      save_failed: { to: 'failed', effects: ['show-error'] },
      typed: no,
      cancel: no, // the edit is on its way
    },
    failed: {
      save: { to: 'saving', effects: ['send-edit'] },
      saved: no,
      save_failed: no,
      typed: { to: 'editing' },
      cancel: { to: 'closed' },
    },
    closed: {
      save: no,
      saved: no,
      save_failed: no,
      typed: no,
      cancel: no,
    },
  });
  assert.equal(pairs, enumerate(edit).length);
});

test('a failed save keeps the box open: only the person closes it', () => {
  let s = 'editing';
  for (const e of ['save', 'save_failed']) s = step(edit, s, e).state;
  assert.equal(s, 'failed');
  assert.equal(step(edit, s, 'save').state, 'saving', 'and they may try again');
  assert.equal(step(edit, s, 'cancel').state, 'closed');
});
