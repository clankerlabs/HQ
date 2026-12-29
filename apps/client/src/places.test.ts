// src/places.test.ts -- every address of the app is in one place, and every old one still lands.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { movedTo, whereIs } from './places.ts';

test('each address is in one place; only the front of a place shows the bar', () => {
  const table: Record<string, [string | null, boolean]> = {
    '/': ['home', true],
    '/boards/e2e': ['home', true],
    '/boards/e2e/c/agents/ada/pod': ['home', false],
    '/boards/e2e/search': ['home', false],
    '/search': ['home', false],
    '/reviews/rv_1': ['home', false],
    '/approve/apr_1': ['home', false],
    '/approve/run/srun_1': ['home', false],
    '/team': ['team', true],
    '/boards/e2e/team': ['team', true],
    '/team/cy': ['team', false],
    '/boards/e2e/c/team': ['team', false],
    '/boards/e2e/access': ['team', false],
    '/you': ['you', true],
    '/you/connectors': ['you', false],
    '/you/automations': ['you', false],
    '/you/agent': ['you', false],
    '/account/tools/con_1': ['you', false],
    '/account/return': ['you', false],
    '/manage/tools/apps/app_1': ['you', false],
    '/manage/tools/activity': ['you', false],
    '/settings': [null, false],
    '/login': [null, false],
    '/nope': [null, false],
  };
  for (const [address, [place, root]] of Object.entries(table)) assert.deepEqual(whereIs(address), { place, root }, address);
});

test('every route of the app is an address with a place, an old one that moved, or the sign-in page', () => {
  const main = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'main.tsx'), 'utf8');
  const routes = [...main.matchAll(/<Route path="([^"]+)"/g)].flatMap((m) => m[1] ?? []).filter((r) => r !== '/g/:gw');
  assert.ok(routes.length >= 8, 'the routes are read');
  for (const r of routes) {
    const address = r.replace(/:\w+/g, 'x').replace('/*', '/e2e');
    assert.ok(whereIs(address).place !== null || movedTo(address) !== null, `${r} is in no place`);
  }
});

test('the old addresses land where the thing is now', () => {
  const moved: [string, string, string][] = [
    ['/settings', '', '/you'],
    ['/settings', 'connected=tools', '/you/connectors?connected=tools'],
    ['/settings', 'connect_error=denied', '/you/connectors?connect_error=denied'],
    ['/inbox', '', '/'],
    ['/boards/e2e/inbox', '', '/boards/e2e'],
    ['/boards/e2e/tasks', '', '/boards/e2e/team'],
    ['/work', '', '/'],
    ['/work', 'tab=reviews', '/'],
    ['/work', 'tab=history', '/team'],
    ['/work', 'tab=workflows', '/you/automations'],
    ['/agents', '', '/team'],
    ['/pod', '', '/team'],
    ['/overview', '', '/team'],
    ['/activity', '', '/team'],
    ['/review', '', '/'],
  ];
  for (const [address, search, to] of moved) assert.equal(movedTo(address, search), to, `${address}?${search}`);
  for (const address of ['/', '/you', '/team', '/boards/e2e', '/boards/e2e/team', '/reviews/rv_1', '/nope']) assert.equal(movedTo(address), null, address);
});
