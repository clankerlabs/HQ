import {
  applyStoredTheme,
  migrateLegacyThemeKey,
  parseSSEChunk,
  resolveTheme,
  type ThemeDocument,
  type ThemeStorage,
} from "../src/core/index.js";

describe("the theme contract", () => {
  function fakes(stored: Record<string, string> = {}) {
    const store = new Map(Object.entries(stored));
    const storage: ThemeStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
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
    expect(resolveTheme("system", true)).toBe("light");
    expect(resolveTheme("system", undefined)).toBe("dark");
    expect(resolveTheme("light", false)).toBe("light");
    const f = fakes({ "clanker-theme": "light" });
    const r = applyStoredTheme(
      {
        localStorage: f.storage,
        document: f.doc,
        matchMedia: () => ({ matches: false }),
      },
      { metaColors: { dark: "#000", light: "#fff" } },
    );
    expect(r).toEqual({ mode: "light", theme: "light" });
    expect(f.attrs["data-theme"]).toBe("light");
    expect(f.classes.has("dark")).toBe(false);
    expect(f.meta.content).toBe("#fff");
  });

  it("moves a choice from a legacy key once, and never over a stored one", () => {
    const f = fakes({ "old.appearance": "dark" });
    expect(migrateLegacyThemeKey(f.storage, ["old.appearance"])).toBe("dark");
    expect(f.store.get("clanker-theme")).toBe("dark");
    expect(f.store.has("old.appearance")).toBe(false);
    const g = fakes({ "clanker-theme": "light", "old.appearance": "dark" });
    expect(migrateLegacyThemeKey(g.storage, ["old.appearance"])).toBeNull();
    expect(g.store.get("clanker-theme")).toBe("light");
    const h = fakes({});
    expect(
      applyStoredTheme({ localStorage: h.storage, document: h.doc }).mode,
    ).toBe("system");
    expect(h.attrs["data-theme"]).toBe("dark");
    expect(h.classes.has("dark")).toBe(true);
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
    expect(seen).toEqual([
      [{ a: 1 }, "7"],
      [{ b: 2 }, null],
    ]);
  });
});
