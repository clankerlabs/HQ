import test from 'node:test';
import assert from 'node:assert/strict';

import { addedText, diffText, changesLine, parsePatch } from './diff.ts';

/** The item at `i` (negative counts from the end); the test fails if there is none. */
function nth<T>(xs: readonly T[], i = 0): T {
  const x = xs.at(i);
  assert.ok(x !== undefined, `no item at ${i}`);
  return x;
}

const PATCH = `diff --git a/app.js b/app.js
index 1111111..2222222 100644
--- a/app.js
+++ b/app.js
@@ -1,2 +1,3 @@
 one
-two
+TWO
+three
diff --git a/new.txt b/new.txt
new file
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,1 @@
+hello
\\ No newline at end of file
`;

test('a unified diff splits into files, hunks and numbered lines', () => {
  const files = parsePatch(PATCH);
  assert.deepEqual(files.map((f) => [f.path, f.isNew, f.added, f.removed]), [
    ['app.js', false, 2, 1],
    ['new.txt', true, 1, 0],
  ]);
  const lines = nth(files).lines;
  assert.equal(nth(lines).kind, 'hunk');
  assert.deepEqual(lines.slice(1).map((l) => [l.kind, l.text, l.oldNo, l.newNo]), [
    ['ctx', 'one', 1, 1],
    ['del', 'two', 2, null],
    ['add', 'TWO', null, 2],
    ['add', 'three', null, 3],
  ]);
  assert.equal(nth(nth(files, 1).lines, -1).kind, 'note');
  assert.deepEqual(parsePatch(''), []);
  assert.deepEqual(parsePatch(null), []);
});

test('a changes summary reads as one line', () => {
  assert.equal(changesLine({ files: 3, added: 20, removed: 4, commits: 1 }), '3 files +20 −4 · 1 not sent yet');
  assert.equal(changesLine({ files: 1, added: 1, removed: 0, commits: 0 }), '1 file +1 −0');
  assert.equal(changesLine({ files: 0, added: 0, removed: 0, commits: 2 }), '2 not sent yet');
  assert.equal(changesLine(null), '');
});

test('a new file is its added lines, with a final newline; anything else has no such text', () => {
  const f = nth(parsePatch('diff --git a/docs/notes.md b/docs/notes.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/notes.md\n@@ -0,0 +1,2 @@\n+# Notes\n+two\n'));
  assert.equal(addedText(f), '# Notes\ntwo\n');
  const edit = nth(parsePatch('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-x\n+y\n'));
  assert.equal(addedText(edit), null);
  assert.equal(addedText(undefined), null);
});

test('a diff copies out as plain text, +/- prefixed', () => {
  const f = nth(parsePatch('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n keep\n-x\n+y\n'));
  assert.equal(diffText(f), '@@ -1,2 +1,2 @@\n keep\n-x\n+y\n');
});

test('a hunk is read by its counts: a removed line that reads `-- x` is a line, not the next file\'s header', () => {
  const f = nth(parsePatch(['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,1 @@', '--- x', '-y', '+z', 'diff --git a/b b/b'].join('\n')));
  assert.deepEqual(f.lines.map((l) => [l.kind, l.text, l.oldNo, l.newNo]), [
    ['hunk', '@@ -1,2 +1,1 @@', null, null],
    ['del', '-- x', 1, null],
    ['del', 'y', 2, null],
    ['add', 'z', null, 1],
  ]);
  assert.equal(f.removed, 2);
});
