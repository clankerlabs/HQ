// src/places.test.ts -- every address of the app is in one place, and every old one still lands.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { movedTo, whereIs, workView } from './places.ts';

test('each address is in one place; only the front of a place shows the bar', () => {
  const table: Record<string, [string | null, boolean]> = {
    '/': ['home', true],
    '/boards/e2e': ['home', true],
    '/boards/e2e/c/team': ['home', false],
    '/boards/e2e/c/agents/ada/pod': ['home', false],
    '/boards/e2e/search': ['home', false],
    '/boards/e2e/access': ['home', false],
    '/search': ['home', false],
    '/settings': ['home', false],
    '/account/tools/con_1': ['home', false],
    '/account/return': ['home', false],
    '/approve/apr_1': ['home', false],
    '/approve/run/srun_1': ['home', false],
    '/manage/tools/apps/app_1': ['home', false],
    '/manage/tools/activity': ['home', false],
    '/inbox': ['inbox', true],
    '/boards/e2e/inbox': ['inbox', true],
    '/work': ['work', true],
    '/boards/e2e/tasks': ['work', true],
    '/reviews/rv_1': ['work', false],
    '/agents': ['agents', true],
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
    const address = r.replace(':id', 'x').replace('/*', '/e2e');
    assert.ok(whereIs(address).place !== null || movedTo(address) !== null, `${r} is in no place`);
  }
});

test('the old addresses land where the thing is now', () => {
  assert.equal(movedTo('/pod'), '/agents');
  assert.equal(movedTo('/overview'), '/agents');
  assert.equal(movedTo('/review'), '/work?tab=reviews');
  assert.equal(movedTo('/activity'), '/work?tab=history');
  assert.equal(movedTo('/agents', 'tab=changes'), '/work?tab=reviews');
  assert.equal(movedTo('/agents', 'tab=reviews'), '/work?tab=reviews');
  assert.equal(movedTo('/agents', 'tab=history'), '/work?tab=history');
  assert.equal(movedTo('/agents', 'tab=now'), '/agents');
  assert.equal(movedTo('/agents', 'connect_error=denied'), '/settings?connect_error=denied');
  assert.equal(movedTo('/agents'), null);
  assert.equal(movedTo('/work', 'tab=history'), null);
});

test('Work opens on Reviews unless its address names another view', () => {
  assert.equal(workView(''), 'reviews');
  assert.equal(workView('tab=history'), 'history');
  assert.equal(workView('tab=workflows'), 'workflows');
  assert.equal(workView('tab=nope'), 'reviews');
});
