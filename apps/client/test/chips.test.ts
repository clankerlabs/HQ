// test/chips.test.ts -- the files of a composer. They are kept per
// composer (board, channel, thread): a channel change and a reload do not lose them, an
// upload that finishes after the person moved on lands on ITS composer, and a chip whose
// upload failed blocks the send -- it is never dropped silently.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import type { Chip, NewChip } from "../src/composer/chips.ts";
import type { Attachment } from "../src/api/answers.ts";

/** The module as a page that was just opened holds it: nothing in memory, the session storage as it was left. */
let opened = 0;
const openPage = (): Promise<typeof import("../src/composer/chips.ts")> =>
  import(`../src/composer/chips.ts?page=${(opened += 1)}`);
let page = await openPage();

function fakeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: unknown) => m.set(k, String(v)),
    removeItem: (k: string) => m.delete(k),
    size: () => m.size,
  };
}
let storage = fakeStorage();

beforeEach(async () => {
  page = await openPage();
  storage = fakeStorage();
  Object.assign(globalThis, { sessionStorage: storage });
});

const chip = (key: string, extra: Partial<NewChip> = {}): NewChip => ({
  key,
  name: `${key}.png`,
  label: `${key}.png`,
  size: 10,
  preview: null,
  voice: false,
  ...extra,
});
/** An attachment as the board answers an upload. */
const file = (id: string, extra: Partial<Attachment> = {}): Attachment => ({
  id,
  name: `${id}.png`,
  type: "image/png",
  size: 10,
  ...extra,
});
/** The chip of a composer under a key, which must be there. */
const chipOf = (list: string, key: string): Chip => {
  const found = page.getChips(list).find((c) => c.key === key);
  if (!found) throw new Error(`no chip ${key}`);
  return found;
};

test("files wait per composer: another channel has its own, and coming back finds them", () => {
  page.addChip("a:team:", chip("one"));
  page.addChip("a:ops:", chip("two"));
  assert.deepEqual(
    page.getChips("a:team:").map((c) => c.key),
    ["one"],
  );
  assert.deepEqual(
    page.getChips("a:ops:").map((c) => c.key),
    ["two"],
  );
  assert.deepEqual(page.getChips("a:other:"), []);
});

test("an upload that lands after the person moved to another channel lands on its own composer", () => {
  page.addChip("a:team:", chip("one"));
  page.chipEvent("a:team:", "one", "uploaded", { file: file("f1") });
  assert.equal(chipOf("a:team:", "one").status, "ready");
  assert.deepEqual(
    page.readyAttachments("a:team:").map((f) => f.id),
    ["f1"],
  );
  assert.deepEqual(page.getChips("a:ops:"), []);
});

test("a reload keeps the files that were uploaded; one that never finished cannot be kept", async () => {
  page.addChip("k", chip("done"));
  page.addChip("k", chip("half"));
  page.addChip("k", chip("bad"));
  page.chipEvent("k", "done", "uploaded", { file: file("f1") });
  page.chipEvent("k", "bad", "failed", { error: "too big" });
  page = await openPage(); // the page was reloaded: memory gone, session storage still there
  const back = page.getChips("k");
  assert.deepEqual(
    back.map((c) => [c.key, c.status]),
    [["done", "ready"]],
  );
  assert.equal(back[0]?.file?.id, "f1");
});

test("a failed upload stays, with its reason, until it is retried or removed", () => {
  page.addChip("k", chip("a"));
  page.addChip("k", chip("b"));
  page.chipEvent("k", "a", "uploaded", { file: file("f1") });
  page.chipEvent("k", "b", "failed", { error: "could not upload b" });
  assert.equal(chipOf("k", "b").status, "failed");
  assert.equal(chipOf("k", "b").error, "could not upload b");
  assert.deepEqual(
    page.readyAttachments("k").map((f) => f.id),
    ["f1"],
  );
  // retry: uploading again, no longer a failure, still waited for
  assert.equal(page.chipEvent("k", "b", "retry").ok, true);
  assert.equal(chipOf("k", "b").status, "uploading");
  assert.equal(chipOf("k", "b").error, null);
  page.chipEvent("k", "b", "failed", { error: "again" });
  page.chipEvent("k", "b", "remove");
  assert.deepEqual(
    page.getChips("k").map((c) => c.status),
    ["ready"],
    "removed: the rest can go",
  );
});

test("an answer for a chip that was removed does not bring it back", () => {
  page.addChip("k", chip("a"));
  page.chipEvent("k", "a", "remove");
  const r = page.chipEvent("k", "a", "uploaded", { file: file("f1") });
  assert.equal(r.ok, false);
  assert.deepEqual(page.getChips("k"), []);
});

test("sending spends the chips and forgets them, in memory and in storage", async () => {
  page.addChip("k", chip("a"));
  page.chipEvent("k", "a", "uploaded", { file: file("f1") });
  page.clearChips("k");
  assert.deepEqual(page.getChips("k"), []);
  assert.equal(storage.size(), 0);
  page = await openPage();
  assert.deepEqual(page.getChips("k"), []);
});

test("subscribers hear every change; the list only changes when a chip does", () => {
  const heard: string[] = [];
  const off = page.subscribeChips((key) => heard.push(key));
  page.addChip("k", chip("a"));
  const before = page.getChips("k");
  assert.equal(
    page.getChips("k"),
    before,
    "the same list until something changes",
  );
  page.chipEvent("k", "a", "failed", { error: "x" });
  assert.notEqual(page.getChips("k"), before);
  assert.equal(page.chipEvent("k", "a", "uploaded").ok, false);
  off();
  page.addChip("k", chip("b"));
  assert.deepEqual(heard, ["k", "k"]);
});

test("storage that refuses is survived: the page still remembers", () => {
  Object.assign(globalThis, {
    sessionStorage: {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
      removeItem() {
        throw new Error("denied");
      },
    },
  });
  page.addChip("k", chip("a"));
  page.chipEvent("k", "a", "uploaded", { file: file("f1") });
  assert.deepEqual(
    page.readyAttachments("k").map((f) => f.id),
    ["f1"],
  );
});

test("a message that changes hands takes its files along, and leaves none behind", () => {
  page.addChip("from", chip("a"));
  page.addChip("to", chip("b"));
  page.moveChips("from", "to");
  assert.deepEqual(
    [
      page.getChips("from").map((c) => c.key),
      page.getChips("to").map((c) => c.key),
    ],
    [[], ["b", "a"]],
  );
});
