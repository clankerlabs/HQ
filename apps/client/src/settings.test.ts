import test from 'node:test';
import assert from 'node:assert/strict';

import * as S from './settings.ts';

function memory(init: Record<string, string> = {}) {
  const m = new Map<string, string>(Object.entries(init));
  return { m, async get(k: string) { return m.get(k) ?? null; }, async set(k: string, v: string) { m.set(k, v); }, async remove(k: string) { m.delete(k); } };
}

/** The marks a board must have been given. */
async function marksOf(storage: S.ScopedStorage, board: string): Promise<S.Marks> {
  const marks = await S.loadSeen(storage, board);
  assert.ok(marks, `marks of ${board}`);
  return marks;
}

test('notifications, the board and its last channel are stored -- never the server, a token or a workspace', async () => {
  const st = memory({ 'clanker.token': 'cbt_left_over', 'clanker.server': 'https://elsewhere', 'clanker.workspace': 'typed-once', 'clanker.lastConversation': 'c1' });
  assert.deepEqual(await S.load(st), { notifications: 'on', board: '', last: '', notifyAsked: '', firstSteps: '' });
  assert.equal(st.m.has('clanker.workspace'), false, 'a stored workspace override is forgotten: the server names it');
  assert.equal(st.m.has('clanker.lastConversation'), false, 'a conversation of the retired chat names nothing now');
  // What an earlier version or a caller may hand over besides the settings: only the settings are written.
  const stray = { workspace: 'w', token: 'cbt_y', server: 'https://x', board: 'ops', last: '/boards/ops/c/team' };
  await S.save(st, stray);
  assert.equal(st.m.get(S.KEYS.last), '/boards/ops/c/team');
  assert.equal(st.m.get(S.KEYS.board), 'ops');
  assert.equal(st.m.has('clanker.workspace'), false, 'never written');
  assert.equal(st.m.get('clanker.token'), 'cbt_left_over', 'never written');
  await S.save(st, { last: '' });
  assert.equal(st.m.has(S.KEYS.last), false, 'empty forgets');
});

test('a board\'s marks are this browser\'s: per board, what was seen in each channel and read in each thread', async () => {
  const st = memory();
  assert.equal(await S.loadSeen(st, 'e2e'), null, 'never looked');
  await S.saveSeen(st, 'e2e', { seen: { team: 3 }, since: 50, threads: { 12: 900, 40: 1000 } });
  assert.deepEqual(await S.loadSeen(st, 'e2e'), { seen: { team: 3 }, since: 50, threads: { 12: 900, 40: 1000 } });
  assert.equal(await S.loadSeen(st, 'ops'), null, 'another board has its own');
  st.m.set(S.seenKey('ops'), '{not json');
  assert.equal(await S.loadSeen(st, 'ops'), null);
  // Only the newest thread marks are kept.
  const many = Object.fromEntries(Array.from({ length: S.THREAD_MARKS + 20 }, (_, i) => [`t${i}`, i]));
  await S.saveSeen(st, 'e2e', { seen: {}, since: 1, threads: many });
  const back = await marksOf(st, 'e2e');
  assert.equal(Object.keys(back.threads).length, S.THREAD_MARKS);
  assert.equal(back.threads.t0, undefined);
  assert.equal(back.threads[`t${S.THREAD_MARKS + 19}`], S.THREAD_MARKS + 19);
});

// ---- per person ---------------------------------------------------------

test('what this browser remembers is per person: the next person on a shared browser inherits nothing', async () => {
  const st = memory();
  const ada = S.scoped(st, 'ada');
  await S.save(ada, { board: 'ops', last: '/boards/ops/c/team', notifications: 'off', notifyAsked: 'yes' });
  await S.saveSeen(ada, 'ops', { seen: { team: 3 }, since: 50, threads: { 12: 900 } });
  const bob = S.scoped(st, 'bob');
  assert.deepEqual(await S.load(bob), { notifications: 'on', board: '', last: '', notifyAsked: '', firstSteps: '' }, 'bob starts from the defaults');
  assert.equal(await S.loadSeen(bob, 'ops'), null, 'bob has not looked at that board');
  // ada, back, finds her own; a login is not case sensitive.
  assert.equal((await S.load(S.scoped(st, 'ADA'))).board, 'ops');
  assert.deepEqual((await marksOf(S.scoped(st, 'Ada'), 'ops')).seen, { team: 3 });
  // Every key of hers carries her login: nothing is stored under a name that is nobody's.
  for (const k of st.m.keys()) assert.match(k, /^clanker\.u\.ada\./, k);
});

test("what an earlier version stored with no person is nobody's: it is forgotten, not handed to whoever signs in", async () => {
  const st = memory({
    'clanker.board': 'ops',
    'clanker.lastChannel': '/boards/ops/c/team',
    'clanker.notifications': 'off',
    'clanker.notifyAsked': 'yes',
    'clanker.seen.ops': JSON.stringify({ seen: { team: 9 }, since: 1, threads: {} }),
  });
  const ada = S.scoped(st, 'ada');
  assert.deepEqual(await S.load(ada), { notifications: 'on', board: '', last: '', notifyAsked: '', firstSteps: '' });
  assert.equal(await S.loadSeen(ada, 'ops'), null);
  for (const k of ['clanker.board', 'clanker.lastChannel', 'clanker.notifications', 'clanker.notifyAsked', 'clanker.seen.ops']) assert.equal(st.m.has(k), false, `${k} forgotten`);
});

test('before anyone is known nothing is read and nothing is kept', async () => {
  const st = memory({ 'clanker.u.ada.board': 'ops' });
  const nobody = S.scoped(st, null);
  assert.deepEqual(await S.load(nobody), { notifications: 'on', board: '', last: '', notifyAsked: '', firstSteps: '' });
  await S.save(nobody, { board: 'leak' });
  await S.saveSeen(nobody, 'ops', { seen: {}, since: 1, threads: {} });
  assert.deepEqual([...st.m.keys()], ['clanker.u.ada.board'], 'untouched');
});

test("a login that is not a plain name is nobody: it cannot reach into another person's keys", async () => {
  const st = memory({ 'clanker.u.ada.board': 'ops' });
  for (const odd of ['../ada', 'ada.', 'a/b', '', '  ']) {
    const who = S.scoped(st, odd);
    assert.equal((await S.load(who)).board, '', odd);
    await S.save(who, { board: 'x' });
  }
  assert.deepEqual([...st.m.keys()], ['clanker.u.ada.board'], 'untouched');
});

test('two teams keep their own board, last place and read marks: a board of one name in each never shares a mark', async () => {
  const st = memory();
  const home = S.scoped(st, 'ada');
  const beta = S.scoped(st, 'ada', 'beta');
  await S.save(home, { board: 'ops', last: '/boards/ops/c/team' });
  await S.saveSeen(home, 'ops', { seen: { team: 3 }, since: 50, threads: {} });
  assert.equal((await S.load(beta)).board, '', 'beta starts from the defaults');
  assert.equal(await S.loadSeen(beta, 'ops'), null, 'beta has not read its own ops');
  await S.saveSeen(beta, 'ops', { seen: { team: 9 }, since: 70, threads: {} });
  assert.deepEqual((await marksOf(home, 'ops')).seen, { team: 3 }, 'what beta saw does not move home');
  assert.deepEqual((await marksOf(beta, 'ops')).seen, { team: 9 });
  assert.equal(beta.legacy, null, 'beta never forgets keys of home');
  assert.deepEqual((await S.load(S.scoped(st, 'ada', '../x'))), (await S.load(home)), 'a gateway id that is not an id is no scope at all');
});
