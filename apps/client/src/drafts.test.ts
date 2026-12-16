import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { clearDraft, forgetMemory, getDraft, setDraft } from './drafts.ts';

function fakeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    size: () => m.size,
  };
}

/** Put (or, with `undefined`, take away) the page's session storage. */
function installStorage(value: unknown): void {
  if (value === undefined) Reflect.deleteProperty(globalThis, 'sessionStorage');
  else Reflect.set(globalThis, 'sessionStorage', value);
}

let storage = fakeStorage();

beforeEach(() => {
  forgetMemory();
  storage = fakeStorage();
  installStorage(storage);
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
  assert.equal(storage.size(), 0);
  setDraft('k', 'y');
  clearDraft('k');
  forgetMemory();
  assert.equal(getDraft('k'), '');
});

test('without storage the page still remembers', () => {
  installStorage(undefined);
  setDraft('k', 'memory only');
  assert.equal(getDraft('k'), 'memory only');
});

test('storage that throws is survived', () => {
  installStorage({
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
    removeItem() {
      throw new Error('denied');
    },
  });
  setDraft('k', 'v');
  assert.equal(getDraft('k'), 'v');
  clearDraft('k');
  forgetMemory();
  assert.equal(getDraft('k'), '');
});
