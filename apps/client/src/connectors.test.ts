// src/connectors.test.ts -- what a line of the connectors list says, and which entry of the catalog a starter is.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { CatalogEntry, IntegrationApp } from './api.ts';
import { allowedOf, entryOf, lineOf, startersOf } from './connectors.ts';

const app = (over: Partial<IntegrationApp> = {}): IntegrationApp => ({ id: 'a', name: 'GitHub', accounts: [], needs: [], ...over });
const need = (shared: boolean, connected: boolean) => ({ requirement: 'account', name: 'GitHub', shared, connected });

test('a line is one of four things, and a manager’s is never "ask"', () => {
  assert.equal(lineOf(app({ needs: [need(false, false)] }), false).is, 'connect');
  assert.equal(lineOf(app({ needs: [need(true, false)] }), true).is, 'connect');
  assert.equal(lineOf(app({ needs: [need(true, false)] }), false).is, 'ask');
  assert.deepEqual(lineOf(app({ needs: [need(false, true)], accounts: [{ id: '1', label: 'octo' }, { id: '2', label: 'cat' }] }), false), { is: 'connected', as: 'octo, cat' });
  assert.equal(lineOf(app(), false).is, 'ready');
});

test('a starter goes once the team has it, whatever the case of its name', () => {
  assert.deepEqual(startersOf(['GitHub', 'Google', 'Slack'], [app({ name: 'github ' })]), ['Google', 'Slack']);
});

test('a starter is the one entry of its name, a sign-in before a key; when it is not clear which, nobody guesses', () => {
  const entry = (id: string, name: string, way?: CatalogEntry['way']): CatalogEntry => ({ id, name, description: '', ...(way ? { way } : {}) });
  assert.equal(entryOf([entry('1', 'GitHub'), entry('2', 'GitHub Enterprise')], 'github')?.id, '1');
  assert.equal(entryOf([entry('1', 'Slack', 'token'), entry('2', 'Slack', 'sign-in')], 'Slack')?.id, '2');
  assert.equal(entryOf([entry('1', 'Slack', 'sign-in'), entry('2', 'Slack', 'either')], 'Slack'), null);
  assert.equal(entryOf([entry('1', 'Gmail')], 'Google'), null);
});

test('what agents may use is every one, some or none', () => {
  assert.equal(allowedOf({ limited: false, apps: [] }), 'all');
  assert.equal(allowedOf({ limited: true, apps: [{ on: false }, { on: true }] }), 'some');
  assert.equal(allowedOf({ limited: true, apps: [{ on: false }] }), 'none');
});
