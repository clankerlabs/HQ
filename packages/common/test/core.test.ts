import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyStoredTheme,
  parseSSEChunk,
  resolveTheme,
  type ThemeDocument,
  type ThemeStorage,
} from "../src/core/index.ts";

describe("the theme contract", () => {
  function fakes(stored: Record<string, string> = {}) {
    const store = new Map(Object.entries(stored));
    const storage: ThemeStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
    };
    const attrs: Record<string, string> = {};
    const classes = new Set<string>();
    const meta: Record<string, string> = {};
    const doc: ThemeDocument = {
      documentElement: {
        setAttribute: (n, v) => void (attrs[n] = v),
        classList: {
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        },
      },
      querySelector: (sel) =>
        sel.startsWith("meta")
          ? { setAttribute: (n, v) => void (meta[n] = v) }
          : null,
    };
    return { store, storage, doc, attrs, classes, meta };
  }

  it("resolves system by the platform, dark when unknown, and writes both conventions", () => {
    assert.equal(resolveTheme("system", true), "light");
    assert.equal(resolveTheme("system", undefined), "dark");
    assert.equal(resolveTheme("light", false), "light");
    const f = fakes({ "clanker-theme": "light" });
    const r = applyStoredTheme(
      {
        localStorage: f.storage,
        document: f.doc,
        matchMedia: () => ({ matches: false }),
      },
      { metaColors: { dark: "#000", light: "#fff" } },
    );
    assert.deepEqual(r, { mode: "light", theme: "light" });
    assert.equal(f.attrs["data-theme"], "light");
    assert.equal(f.classes.has("dark"), false);
    assert.equal(f.meta.content, "#fff");
  });

  it("is `system` when nothing is stored", () => {
    const h = fakes({});
    assert.equal(
      applyStoredTheme({ localStorage: h.storage, document: h.doc }).mode,
      "system",
    );
    assert.equal(h.attrs["data-theme"], "dark");
    assert.equal(h.classes.has("dark"), true);
  });
});

describe("the SSE parser", () => {
  it("SSE frames, with and without an id, broken JSON skipped", () => {
    const seen: [unknown, string | null][] = [];
    parseSSEChunk(
      'id: 7\ndata: {"a":1}\n\ndata: not json\n\nevent: x\n\ndata: {"b":2}\n\n',
      {
        onEvent: (e, id) => seen.push([e, id]),
        onError: () => {},
        onClose: () => {},
      },
    );
    assert.deepEqual(seen, [
      [{ a: 1 }, "7"],
      [{ b: 2 }, null],
    ]);
  });
});
