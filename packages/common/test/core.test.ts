import {
  ApiError,
  ErrorCodes,
  applyStoredTheme,
  codeForStatus,
  constantTimeEqual,
  contrastRatio,
  defineErrorCodes,
  ensureContrast,
  errorBody,
  errorResponse,
  formatCode,
  formatFutureTime,
  formatRelativeTime,
  isAccessRequiredBody,
  isAccessRequiredError,
  isCompleteCode,
  isErrorCode,
  isOrgRefusalQuery,
  migrateLegacyThemeKey,
  normalizeCode,
  otherSignInErrorFromQuery,
  parseSSEChunk,
  readErrorEnvelope,
  readableForeground,
  refusalFromBridgeResponse,
  resolveTheme,
  themeCss,
  defineThemeTokens,
  type ThemeDocument,
  type ThemeStorage,
} from "../src/core/index.js";

describe("the error envelope", () => {
  it("writes one shape and reads two", () => {
    expect(errorBody("NOT_FOUND", "no such thing")).toEqual({
      error: { code: "NOT_FOUND", message: "no such thing" },
    });
    expect(
      errorBody("VALIDATION_FAILED", "bad", { field: "name", rule: "min" }),
    ).toEqual({
      error: {
        code: "VALIDATION_FAILED",
        message: "bad",
        details: { field: "name", rule: "min" },
      },
    });
    expect(
      readErrorEnvelope({
        error: { code: "ACCESS_REQUIRED", message: "ask", details: { a: 1 } },
      }),
    ).toEqual({ code: "ACCESS_REQUIRED", message: "ask", details: { a: 1 } });
    // The flat form an older service answers: `{error, code, detail}`.
    expect(
      readErrorEnvelope({ error: "no", code: "not_allowed", detail: "nope" }),
    ).toEqual({ code: "not_allowed", message: "nope" });
    expect(readErrorEnvelope({ error: "boom" }, 503)).toEqual({
      code: "SERVICE_UNAVAILABLE",
      message: "boom",
    });
    expect(readErrorEnvelope({ ok: true })).toBeNull();
    expect(readErrorEnvelope("text")).toBeNull();
    expect(readErrorEnvelope({ error: { message: "no code" } })).toBeNull();
  });

  it("a product widens the codes and the status map without losing the shared ones", () => {
    const codes = defineErrorCodes({
      INSUFFICIENT_CREDITS: "INSUFFICIENT_CREDITS",
    });
    expect(codes.INSUFFICIENT_CREDITS).toBe("INSUFFICIENT_CREDITS");
    expect(codes.ACCESS_REQUIRED).toBe(ErrorCodes.ACCESS_REQUIRED);
    expect(isErrorCode("INSUFFICIENT_CREDITS")).toBe(false);
    expect(isErrorCode("INSUFFICIENT_CREDITS", codes)).toBe(true);
    expect(codeForStatus(402)).toBe("INTERNAL_ERROR");
    expect(
      codeForStatus(402, undefined, {
        byStatus: { 402: codes.INSUFFICIENT_CREDITS },
      }),
    ).toBe("INSUFFICIENT_CREDITS");
    // A real code the caller holds beats the status.
    expect(codeForStatus(403, "ACCESS_REQUIRED")).toBe("ACCESS_REQUIRED");
    expect(codeForStatus(403, "made_up")).toBe("FORBIDDEN");
    expect(codeForStatus(410)).toBe("EXPIRED");
  });

  it("ApiError carries the code to branch on from either shape", async () => {
    const e = ApiError.fromResponse(403, {
      error: { code: "ACCESS_REQUIRED", message: "ask us" },
    });
    expect(e).toBeInstanceOf(Error);
    expect([e.status, e.code, e.message]).toEqual([
      403,
      "ACCESS_REQUIRED",
      "ask us",
    ]);
    const flat = ApiError.fromResponse(409, { error: "held", code: "claimed" });
    expect([flat.code, flat.message]).toEqual(["claimed", "held"]);
    const bare = ApiError.fromResponse(502, null);
    expect([bare.code, bare.message]).toEqual([
      "SERVICE_UNAVAILABLE",
      "the server answered HTTP 502",
    ]);
    const res = errorResponse(404, "gone");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "NOT_FOUND", message: "gone" },
    });
  });
});

describe("the access refusals", () => {
  it("reads the sign-in refusal and the later one by code", () => {
    const refused = refusalFromBridgeResponse(403, {
      error: {
        code: "ORG_MEMBERSHIP_REQUIRED",
        message: "no",
        details: { reason: "seats_full" },
      },
    });
    expect(refused?.reason).toBe("seats_full");
    expect(
      refusalFromBridgeResponse(401, { error: { code: "UNAUTHORIZED" } }),
    ).toBeNull();
    expect(isOrgRefusalQuery("?error=org_membership_required")).toBe(true);
    expect(
      otherSignInErrorFromQuery(
        "?error=invalid_code&reason=bad_verification_code",
      ),
    ).toBe("invalid_code: bad_verification_code");
    expect(otherSignInErrorFromQuery("?error=<script>")).toBeNull();
    expect(isAccessRequiredBody({ error: { code: "ACCESS_REQUIRED" } })).toBe(
      true,
    );
    expect(
      isAccessRequiredError(
        new Error('403: {"error":{"code":"ACCESS_REQUIRED"}}'),
      ),
    ).toBe(true);
    expect(isAccessRequiredError(new Error("boom"))).toBe(false);
  });
});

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

  it("tokens are data, rendered as custom properties per theme", () => {
    const t = defineThemeTokens({
      dark: { background: "#000", foreground: "#fff" },
      light: { background: "#fff", foreground: "#000" },
    });
    expect(themeCss(t)).toBe(
      ':root {\n  --background: #000;\n  --foreground: #fff;\n}\n\n:root[data-theme="light"] {\n  --background: #fff;\n  --foreground: #000;\n}\n',
    );
    expect(() =>
      defineThemeTokens({ dark: { a: "1" }, light: { b: "2" } }),
    ).toThrow(/missing a value: a \(light\), b \(dark\)/);
    expect(() =>
      defineThemeTokens({ dark: { Bad_Name: "1" }, light: { Bad_Name: "1" } }),
    ).toThrow(/lowercase/);
  });
});

describe("the small pure helpers", () => {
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

  it("relative time, past and future, with a fixed clock", () => {
    const now = Date.UTC(2026, 0, 10, 12, 0, 0);
    const at = (ms: number) => new Date(now - ms).toISOString();
    expect(formatRelativeTime(at(10_000), { now })).toBe("JUST NOW");
    expect(formatRelativeTime(at(5 * 60_000), { now, case: "lower" })).toBe(
      "5m ago",
    );
    expect(formatRelativeTime(at(3 * 3_600_000), { now })).toBe("3H AGO");
    expect(formatRelativeTime(at(2 * 86_400_000), { now })).toBe("2D AGO");
    expect(formatRelativeTime(at(30 * 86_400_000), { now })).toMatch(
      /^\d{4}\.\d{2}\.\d{2}$/,
    );
    expect(formatRelativeTime(at(-10 * 60_000), { now })).toBe("IN 10M");
    expect(formatFutureTime(at(-2 * 86_400_000), { now, case: "lower" })).toBe(
      "in 2d",
    );
    expect(formatRelativeTime(null, { fallback: "–" })).toBe("–");
    expect(formatRelativeTime("garbage")).toBe("");
  });

  it("contrast picks a readable foreground and nudges a colour to a floor", () => {
    expect(readableForeground("#000000")).toBe("#FFFFFF");
    expect(readableForeground("#ffffff")).toBe("#000000");
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 0);
    const nudged = ensureContrast("#222222", "#000000", 3);
    expect(nudged).not.toBe("#222222");
    expect(contrastRatio(nudged, "#000000")).toBeGreaterThanOrEqual(3);
    expect(ensureContrast("#ffffff", "#000000", 3)).toBe("#ffffff");
  });

  it("short codes agree on the mangling a person adds", () => {
    expect(normalizeCode("abcd—2345\n")).toBe("ABCD2345");
    expect(formatCode("ABCD2345")).toBe("ABCD-2345");
    expect(isCompleteCode("abcd 2345 from Sam")).toBe(true);
    expect(isCompleteCode("abc")).toBe(false);
  });

  it("constant-time equality is equality", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "ab")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
  });
});
