// src/chips.test.js -- the files of a composer. They are kept per
// composer (board, channel, thread): a channel change and a reload do not lose them, an
// upload that finishes after the person moved on lands on ITS composer, and a chip whose
// upload failed blocks the send -- it is never dropped silently.

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { addChip, blockedBy, chipEvent, clearChips, forgetChipMemory, getChips, readyAttachments, subscribeChips } from './chips.js';

function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), size: () => m.size, m };
}

beforeEach(() => {
  forgetChipMemory();
  globalThis.sessionStorage = fakeStorage();
});

const chip = (key, extra = {}) => ({ key, name: `${key}.png`, label: `${key}.png`, size: 10, preview: null, voice: false, ...extra });

test('files wait per composer: another channel has its own, and coming back finds them', () => {
  addChip('a:team:', chip('one'));
  addChip('a:ops:', chip('two'));
  assert.deepEqual(getChips('a:team:').map((c) => c.key), ['one']);
  assert.deepEqual(getChips('a:ops:').map((c) => c.key), ['two']);
  assert.deepEqual(getChips('a:other:'), []);
});

test('an upload that lands after the person moved to another channel lands on its own composer', () => {
  addChip('a:team:', chip('one'));
  chipEvent('a:team:', 'one', 'uploaded', { file: { id: 'f1', name: 'one.png' } });
  assert.equal(getChips('a:team:')[0].status, 'ready');
  assert.deepEqual(readyAttachments('a:team:').map((f) => f.id), ['f1']);
  assert.deepEqual(getChips('a:ops:'), []);
});

test('a reload keeps the files that were uploaded; one that never finished cannot be kept', () => {
  addChip('k', chip('done'));
  addChip('k', chip('half'));
  addChip('k', chip('bad'));
  chipEvent('k', 'done', 'uploaded', { file: { id: 'f1', name: 'done.png', type: 'image/png', size: 10 } });
  chipEvent('k', 'bad', 'failed', { error: 'too big' });
  forgetChipMemory(); // the page was reloaded: memory gone, session storage still there
  const back = getChips('k');
  assert.deepEqual(back.map((c) => [c.key, c.status]), [['done', 'ready']]);
  assert.equal(back[0].file.id, 'f1');
});

test('a failed upload blocks the send, visibly, until it is retried or removed', () => {
  addChip('k', chip('a'));
  addChip('k', chip('b'));
  chipEvent('k', 'a', 'uploaded', { file: { id: 'f1' } });
  assert.equal(blockedBy('k'), null, 'uploads in flight are waited for, not a failure');
  chipEvent('k', 'b', 'failed', { error: 'could not upload b' });
  assert.equal(blockedBy('k').key, 'b');
  assert.equal(blockedBy('k').error, 'could not upload b');
  assert.deepEqual(readyAttachments('k').map((f) => f.id), ['f1']);
  // retry: uploading again, no longer a failure, still waited for
  assert.equal(chipEvent('k', 'b', 'retry').ok, true);
  assert.equal(getChips('k').find((c) => c.key === 'b').status, 'uploading');
  assert.equal(getChips('k').find((c) => c.key === 'b').error, null);
  chipEvent('k', 'b', 'failed', { error: 'again' });
  chipEvent('k', 'b', 'remove');
  assert.equal(blockedBy('k'), null, 'removed: the rest can go');
});

test('an answer for a chip that was removed does not bring it back', () => {
  addChip('k', chip('a'));
  chipEvent('k', 'a', 'remove');
  const r = chipEvent('k', 'a', 'uploaded', { file: { id: 'f1' } });
  assert.equal(r.ok, false);
  assert.deepEqual(getChips('k'), []);
});

test('sending spends the chips and forgets them, in memory and in storage', () => {
  addChip('k', chip('a'));
  chipEvent('k', 'a', 'uploaded', { file: { id: 'f1' } });
  clearChips('k');
  assert.deepEqual(getChips('k'), []);
  assert.equal(globalThis.sessionStorage.size(), 0);
  forgetChipMemory();
  assert.deepEqual(getChips('k'), []);
});

test('subscribers hear every change; the list only changes when a chip does', () => {
  const heard = [];
  const off = subscribeChips((key) => heard.push(key));
  addChip('k', chip('a'));
  const before = getChips('k');
  assert.equal(getChips('k'), before, 'the same list until something changes');
  chipEvent('k', 'a', 'failed', { error: 'x' });
  assert.notEqual(getChips('k'), before);
  assert.equal(chipEvent('k', 'a', 'uploaded').ok, false);
  off();
  addChip('k', chip('b'));
  assert.deepEqual(heard, ['k', 'k']);
});

test('storage that refuses is survived: the page still remembers', () => {
  globalThis.sessionStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  };
  addChip('k', chip('a'));
  chipEvent('k', 'a', 'uploaded', { file: { id: 'f1' } });
  assert.deepEqual(readyAttachments('k').map((f) => f.id), ['f1']);
});
