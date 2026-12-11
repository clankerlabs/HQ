import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { clearDraft, forgetMemory, getDraft, setDraft } from './drafts.js';

function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), size: () => m.size };
}

beforeEach(() => {
  forgetMemory();
  globalThis.sessionStorage = fakeStorage();
});

test('a draft is kept per key and read back', () => {
  setDraft('b:team:', 'half a thought');
  setDraft('b:team:t1', 'a reply');
  assert.equal(getDraft('b:team:'), 'half a thought');
  assert.equal(getDraft('b:team:t1'), 'a reply');
  assert.equal(getDraft('b:other:'), '');
});

test('it survives a reload: memory gone, session storage still there', () => {
  setDraft('b:team:', 'still here');
  forgetMemory();
  assert.equal(getDraft('b:team:'), 'still here');
});

test('empty or cleared drafts are not kept', () => {
  setDraft('k', 'x');
  setDraft('k', '');
  assert.equal(globalThis.sessionStorage.size(), 0);
  setDraft('k', 'y');
  clearDraft('k');
  forgetMemory();
  assert.equal(getDraft('k'), '');
});

test('without storage the page still remembers', () => {
  delete globalThis.sessionStorage;
  setDraft('k', 'memory only');
  assert.equal(getDraft('k'), 'memory only');
});

test('storage that throws is survived', () => {
  globalThis.sessionStorage = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  setDraft('k', 'v');
  assert.equal(getDraft('k'), 'v');
  clearDraft('k');
  forgetMemory();
  assert.equal(getDraft('k'), '');
});
