// src/react-free.test.js -- the guard: no React, no renderer and no DOM in any
// plain-JavaScript module under src/. Those are what node --test drives; the
// rendering lives in the .jsx files (src/app, src/chat, src/components).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const FORBIDDEN = [/from ['"]react(-dom)?(\/[^'"]*)?['"]/, /\bdocument\./, /\bwindow\./, /requestAnimationFrame/];

// The declared boundary: platform.js is the injected host (localStorage).
const BOUNDARIES = new Set(['platform.js']);

// The one shared module the pure layer may import: the state-machine kit (zero dependencies, no DOM).
// `node --test` reads it through test-support/register.mjs.
const SHARED = new Set(['@clankerlabs/common/core/machine']);

const plain = () =>
  fs
    .readdirSync(SRC)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js') && !BOUNDARIES.has(f))
    .map((f) => path.join(SRC, f));

test('every top-level src/*.js is free of React, renderers and the DOM', () => {
  const files = plain();
  assert.ok(files.length >= 8, 'the plain modules are there');
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of FORBIDDEN) assert.ok(!re.test(text), `${path.basename(f)} matches ${re}`);
  }
});

test('the plain modules load under plain node and import nothing but each other and node:', async () => {
  for (const f of plain()) {
    const mod = await import(pathToFileURL(f).href);
    assert.equal(typeof mod, 'object', path.basename(f));
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/^import [^'"]*['"]([^'"]+)['"]/gm)) {
      assert.ok(m[1].startsWith('.') || m[1].startsWith('node:') || SHARED.has(m[1]), `${path.basename(f)} imports ${m[1]}: no dependency in the pure layer`);
    }
  }
});
