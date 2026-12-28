// src/account-link.machine.test.ts -- every (state, event) pair of connecting an account is decided.

import test from 'node:test';
import assert from 'node:assert/strict';

import { expectTable } from '@clankerlabs/common/core/machine-test';
import { enumerate } from '@clankerlabs/common/core/machine';
import { accountLink, unanswered } from './account-link.machine.ts';

const no = { refused: true } as const;
const ask = { to: 'starting', effects: ['ask'] } as const;

test('the account link machine: every (state, event) pair is decided', () => {
  const pairs = expectTable(accountLink, {
    idle: { start: ask, form: no, pending: no, completed: no, expired: no, refused: no, unread: no },
    starting: {
      start: no, // a second press is not a second connection
      form: { to: 'filling' },
      pending: { to: 'waiting', effects: ['watch'] },
      completed: { to: 'connected' },
      expired: { to: 'expired' },
      refused: { to: 'failed' },
      unread: no, // the connection itself did not come: that is `refused`, with its reason
    },
    filling: { start: no, form: no, pending: no, completed: { to: 'connected' }, expired: no, refused: no, unread: no }, // what is refused is said in the form
    waiting: { start: no, form: no, pending: { to: 'waiting' }, completed: { to: 'connected' }, expired: { to: 'expired' }, refused: { to: 'failed' }, unread: { to: 'waiting' } },
    connected: { start: no, form: no, pending: no, completed: no, expired: no, refused: no, unread: no },
    expired: { start: ask, form: no, pending: no, completed: no, expired: no, refused: no, unread: no },
    failed: { start: ask, form: no, pending: no, completed: no, expired: no, refused: no, unread: no },
  });
  assert.equal(pairs, enumerate(accountLink).length);
});

test('no answer about the account is asked again; a refusal ends it', () => {
  for (const status of [0, 429, 500, 502, 504]) assert.equal(unanswered({ status }), 'unread', String(status));
  for (const status of [400, 403, 404, 409]) assert.equal(unanswered({ status }), 'refused', String(status));
  assert.equal(unanswered(new Error('x')), 'unread');
});
