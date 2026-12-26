// src/notify-state.test.ts -- every pair of the person's choice and the browser's permission has its word.

import test from 'node:test';
import assert from 'node:assert/strict';

import { needsHomeScreen, notifyState, type NotifyState, type Permission } from './notify-state.ts';

test('every (choice, permission) pair is one state, and it is on only when they really show', () => {
  const table: Record<Permission, { on: NotifyState; off: NotifyState }> = {
    unsupported: { on: 'unsupported', off: 'unsupported' },
    denied: { on: 'blocked', off: 'blocked' },
    default: { on: 'ask', off: 'off' },
    granted: { on: 'on', off: 'off' },
  };
  for (const [permission, row] of Object.entries(table) as [Permission, { on: NotifyState; off: NotifyState }][]) {
    assert.equal(notifyState('on', permission), row.on);
    assert.equal(notifyState(undefined, permission), row.on, 'never chosen is on');
    assert.equal(notifyState('off', permission), row.off);
    for (const choice of ['on', 'off', undefined]) assert.equal(notifyState(choice, permission, true), 'install', 'nothing else matters before the Home Screen');
  }
});

test('an iPhone or iPad needs the app on its Home Screen; every other device does not', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.5 Safari/605.1.15';
  assert.equal(needsHomeScreen({ userAgent: iphone, touchPoints: 5, standalone: false }), true);
  assert.equal(needsHomeScreen({ userAgent: iphone, touchPoints: 5, standalone: true }), false);
  assert.equal(needsHomeScreen({ userAgent: mac, touchPoints: 5, standalone: false }), true, 'an iPad');
  assert.equal(needsHomeScreen({ userAgent: mac, touchPoints: 0, standalone: false }), false, 'a Mac');
  assert.equal(needsHomeScreen({ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile', touchPoints: 5, standalone: false }), false);
});
