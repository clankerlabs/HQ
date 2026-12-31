import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

/** The module as a page that was just opened holds it: nothing in memory, the session storage as it was left. */
let opened = 0;
const openPage = (): Promise<typeof import("../src/composer/drafts.ts")> =>
  import(`../src/composer/drafts.ts?page=${(opened += 1)}`);
let page = await openPage();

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
  if (value === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
  else Reflect.set(globalThis, "sessionStorage", value);
}

let storage = fakeStorage();

beforeEach(async () => {
  page = await openPage();
  storage = fakeStorage();
  installStorage(storage);
});

test("a draft is kept per key and read back", () => {
  page.setDraft("b:team:", "half a thought");
  page.setDraft("b:team:t1", "a reply");
  assert.equal(page.getDraft("b:team:"), "half a thought");
  assert.equal(page.getDraft("b:team:t1"), "a reply");
  assert.equal(page.getDraft("b:other:"), "");
});

test("it survives a reload: memory gone, session storage still there", async () => {
  page.setDraft("b:team:", "still here");
  page = await openPage();
  assert.equal(page.getDraft("b:team:"), "still here");
});

test("empty or cleared drafts are not kept", async () => {
  page.setDraft("k", "x");
  page.setDraft("k", "");
  assert.equal(storage.size(), 0);
  page.setDraft("k", "y");
  page.clearDraft("k");
  page = await openPage();
  assert.equal(page.getDraft("k"), "");
});

test("without storage the page still remembers", () => {
  installStorage(undefined);
  page.setDraft("k", "memory only");
  assert.equal(page.getDraft("k"), "memory only");
});

test("storage that throws is survived", async () => {
  installStorage({
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("denied");
    },
    removeItem() {
      throw new Error("denied");
    },
  });
  page.setDraft("k", "v");
  assert.equal(page.getDraft("k"), "v");
  page.clearDraft("k");
  page = await openPage();
  assert.equal(page.getDraft("k"), "");
});
