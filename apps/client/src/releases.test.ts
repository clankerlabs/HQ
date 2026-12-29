// src/releases.test.ts -- the release checks: which state an answer is, and when they are worth a line.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { IntegrationApp, ReleaseChecks } from './api.ts';
import { channelsFrom, nameOf, offered, releasesAt } from './releases.ts';

const on = (more: Partial<ReleaseChecks & { on: true }> = {}): ReleaseChecks => ({ on: true, canManage: true, app: 'app_1', connected: true, channel: 'releases', by: 'ada', stopped: false, started: true, running: false, checkedAt: 1, problems: [], found: [], ...more });
const off = (more: Partial<ReleaseChecks & { on: false }> = {}): ReleaseChecks => ({ on: false, canManage: true, projects: ['acme/shop'], ...more });
const github = (connected: boolean): IntegrationApp => ({ id: 'app_github', name: 'GitHub', accounts: [], needs: [{ requirement: 'account', name: 'GitHub', shared: false, connected }] });

test('every answer is one state, and what stops the checks is said before anything else', () => {
  assert.equal(releasesAt(off()), 'off');
  assert.equal(releasesAt(on({ connected: false, started: false })), 'sign-in');
  assert.equal(releasesAt(on({ started: false, checkedAt: null })), 'start');
  assert.equal(releasesAt(on({ running: true })), 'looking');
  assert.equal(releasesAt(on()), 'on');
  assert.equal(releasesAt(on({ stopped: true, connected: false, running: true })), 'stopped');
});

test('they are offered to a manager once GitHub is connected and there are projects; once on, always there', () => {
  assert.equal(offered(off(), [github(true)]), true);
  assert.equal(offered(off(), [github(false)]), false);
  assert.equal(offered(off(), []), false);
  assert.equal(offered(off({ canManage: false }), [github(true)]), false);
  assert.equal(offered(off({ projects: [] }), [github(true)]), false);
  assert.equal(offered(on(), []), true);
});

test('a channel of their own is offered first, and the one in use before it', () => {
  assert.deepEqual(channelsFrom(['general', 'ops']), ['releases', 'general', 'ops']);
  assert.deepEqual(channelsFrom(['general', 'releases']), ['releases', 'general']);
  assert.deepEqual(channelsFrom(['general'], 'general'), ['general', 'releases']);
});

test('a thing goes by its name', () => {
  assert.deepEqual(['npm:@acme/kit', 'image:ghcr.io/acme/tool'].map(nameOf), ['@acme/kit', 'ghcr.io/acme/tool']);
});
