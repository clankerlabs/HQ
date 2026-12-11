import test from 'node:test';
import assert from 'node:assert/strict';

import * as S from './chat-store.js';
import { elsewhere, readGateway, readRoster, rowsOf, snapshotOf } from './roster.js';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
function msg(id, by, over = {}) {
  const handle = S.handleOf(by);
  return Object.assign(
    { id: String(id), channel: 'team', text: `text ${id}`, re: null, replyTo: null, labels: {}, reactions: {}, by: { actor: S.actorOf(by), principal: S.principalOf(S.ownerOf(by)), profile: S.isAgent(by) ? handle.split('/')[1] : null }, author: { handle }, createdAt: ago(60_000), editedAt: null, deleted: false, version: Number(id) },
    over,
  );
}

const refused = () => Object.assign(new Error('sign in'), { status: 401 });

/** A gateway as the app's api sees it: who it knows, its workspace, and its boards (each with what waits there). */
function fakeApi({ login = 'ada', workspace, boards, signedIn = true, down = false }) {
  const calls = [];
  const gate = (name, fn) => async (...args) => {
    calls.push(name);
    if (down) throw Object.assign(new Error('offline'), { status: 0 });
    if (!signedIn) throw refused();
    return fn(...args);
  };
  return {
    calls,
    whoami: gate('whoami', async () => ({ login })),
    config: gate('config', async () => ({ workspace })),
    state: gate('state', async () => ({ agents: [{ id: 'ada.pod', online: true, info: {} }] })),
    boards: gate('boards', async () => ({ boards: Object.keys(boards).map((name) => ({ name })) })),
    boardMe: gate('boardMe', async () => ({ actor: S.actorOf(login), principal: S.principalOf(login), handle: login })),
    actors: gate('actors', async () => ({ actors: [] })),
    threads: gate('threads', async (board) => ({ threads: boards[board].mentions || [] })),
    boardEvents: gate('boardEvents', async (board) => ({ events: (boards[board].asks || []).map((message) => ({ message })), cursor: '1' })),
  };
}

const ask = (id, over = {}) => msg(id, 'ada.pod', { channel: 'agents/ada/pod', re: '1', replyTo: '2', labels: { ask: 'permission' }, createdAt: ago(30_000), ...over });
const mention = (id) => ({ message: msg(id, 'bob', { channel: 'ops', text: 'hey @[gateway:user:ada] look', createdAt: ago(5 * 60_000) }), replies: 0, last: null });

const ACME = { id: '', label: 'Acme', home: true, signedIn: true };
const BETA = { id: 'beta', label: 'Beta team', home: false, signedIn: true };

test('two gateways merge into one list of boards, each row labelled with its gateway', async () => {
  const apis = { '': fakeApi({ workspace: 'acme', boards: { acme: {}, tools: {} } }), beta: fakeApi({ workspace: 'beta', boards: { ops: {}, acme: {} } }) };
  const snap = await readRoster({ gateways: [ACME, BETA], apiFor: (id) => apis[id], now: NOW });
  assert.equal(snap.labelled, true);
  // Gateways in order (home first), boards by name; the same board name on two gateways is two rows.
  assert.deepEqual(rowsOf(snap).map((r) => [r.gateway, r.name, r.gatewayLabel]), [
    ['', 'acme', 'Acme'],
    ['', 'tools', 'Acme'],
    ['beta', 'acme', 'Beta team'],
    ['beta', 'ops', 'Beta team'],
  ]);
  assert.equal(new Set(snap.rows.map((r) => r.key)).size, 4, 'two boards of one name never share a key');
});

test('a person with one gateway sees no label and the roster asks nothing of a gateway that is not signed in', async () => {
  const home = fakeApi({ workspace: 'acme', boards: { acme: {} } });
  const away = fakeApi({ workspace: 'beta', boards: { ops: {} } });
  const snap = await readRoster({ gateways: [ACME, { ...BETA, signedIn: false }], apiFor: (id) => (id === '' ? home : away), now: NOW });
  assert.equal(snap.labelled, false);
  assert.deepEqual(rowsOf(snap).map((r) => [r.name, r.gatewayLabel]), [['acme', null]]);
  assert.deepEqual(away.calls, [], 'a gateway this browser holds no session for is not called');
  assert.equal(snap.entries.find((e) => e.id === 'beta').state, 'signed_out');
});

test('what waits on me is merged across gateways, newest first, each item naming its gateway and board', async () => {
  const apis = {
    '': fakeApi({ workspace: 'acme', boards: { acme: { asks: [ask(3, { createdAt: ago(40_000) })] } } }),
    beta: fakeApi({ workspace: 'beta', boards: { ops: { mentions: [mention(20)], asks: [ask(9, { createdAt: ago(10_000) })] } } }),
  };
  // The runs the asks hang under, so that they are not stale.
  for (const api of Object.values(apis)) {
    const events = api.boardEvents;
    api.boardEvents = async (board, q) => {
      const r = await events(board, q);
      return { ...r, events: [{ message: msg(2, 'ada.pod', { channel: 'agents/ada/pod', re: '1', labels: { run: 'running' }, createdAt: ago(60_000) }) }, ...r.events] };
    };
  }
  const snap = await readRoster({ gateways: [ACME, BETA], apiFor: (id) => apis[id], now: NOW });
  assert.deepEqual(snap.items.map((i) => [i.gateway, i.board, i.kind]), [
    ['beta', 'ops', 'ask'],
    ['', 'acme', 'ask'],
    ['beta', 'ops', 'mention'],
  ]);
  assert.ok(snap.items.every((i) => i.gatewayLabel && i.title && i.detail), 'a row has its words');
  assert.equal(snap.count, 2, 'the two questions want me; the mention was not looked at yet but nothing is unread by a browser that never looked');
  // The page counts the open board live: the roster adds only what is elsewhere.
  assert.deepEqual(elsewhere(snap, { gateway: 'beta', board: 'ops' }).map((i) => i.board), ['acme']);
  assert.equal(elsewhere(snap, null).length, 3);
  assert.equal(new Set(snap.items.map((i) => i.id)).size, 3, 'an item\'s id is its own across gateways');
});

test('a gateway that has forgotten the browser is signed out, one that cannot be reached is an error; the others are still read', async () => {
  const apis = {
    '': fakeApi({ workspace: 'acme', boards: { acme: {} } }),
    beta: fakeApi({ workspace: 'beta', boards: { ops: {} }, signedIn: false }),
    gamma: fakeApi({ workspace: 'gamma', boards: { lab: {} }, down: true }),
  };
  const snap = await readRoster({ gateways: [ACME, BETA, { id: 'gamma', label: 'Gamma', home: false, signedIn: true }], apiFor: (id) => apis[id], now: NOW });
  assert.deepEqual(snap.entries.map((e) => [e.id, e.state]), [['', 'signed_in'], ['beta', 'signed_out'], ['gamma', 'error']]);
  assert.equal(snap.entries[2].error, 'offline');
  assert.deepEqual(snap.rows.map((r) => r.name), ['acme'], 'only a gateway that answered is merged');
  assert.equal(snap.labelled, false, 'one gateway in the list is no gateway to tell apart');
});

test('what this browser has read of a board is kept per gateway: two boards of one name do not share marks', async () => {
  const mentionAt = { message: msg(30, 'bob', { channel: 'ops', text: 'hey @[gateway:user:ada] now', createdAt: ago(60_000) }), replies: 0, last: null };
  const apis = { '': fakeApi({ workspace: 'acme', boards: { ops: { mentions: [mentionAt] } } }), beta: fakeApi({ workspace: 'beta', boards: { ops: { mentions: [mentionAt] } } }) };
  // This browser looked at the home `ops` before the mention, and never at beta's.
  const seenFor = async (gateway) => (gateway.id === '' ? { seen: {}, since: NOW - 3_600_000, threads: {} } : null);
  const snap = await readRoster({ gateways: [ACME, BETA], apiFor: (id) => apis[id], seenFor, now: NOW });
  const hot = snap.items.filter((i) => i.hot).map((i) => i.gateway);
  assert.deepEqual(hot, [''], 'unread on the board it was looked at before; not news on a board never looked at');
});

test('readGateway names its state and never throws for a gateway that refuses', async () => {
  const e = await readGateway({ gateway: BETA, api: fakeApi({ workspace: 'b', boards: {}, signedIn: false }), now: NOW });
  assert.equal(e.state, 'signed_out');
  assert.deepEqual(snapshotOf([e]).rows, []);
});
