import { createHash } from "node:crypto";

// Better Auth is ESM-only and never loaded by this suite: the factory's composition is
// read off the options it hands `betterAuth`, and the gate's refusals off the error class
// `better-auth/api` is asked for on use (a product's suite stubs it the same way).
jest.mock("better-auth", () => ({
  betterAuth: (options: unknown) => ({ options }),
}));
jest.mock("better-auth/api", () => ({
  APIError: class APIError extends Error {
    readonly statusCode: number;
    constructor(
      readonly status: string,
      readonly body: Record<string, unknown>,
    ) {
      super(typeof body.message === "string" ? body.message : status);
      this.statusCode = status === "FORBIDDEN" ? 403 : 500;
    }
  },
  getSessionFromCtx: async () => null,
}));
import {
  ACCESS_REFUSAL_CODE,
  AccessGateRefusedError,
  ORG_REFUSAL_CODE,
  SignUpRefusedError,
  accessGate,
  accessGateAccountCreateBefore,
  accessGateOAuthHook,
  accessGateSessionCreateBefore,
  accessGateTokenHook,
  createSessionBridge,
  enforceAccessGate,
  generateToken,
  githubApi,
  githubExchange,
  githubReason,
  githubUserIdFrom,
  hashToken,
  isGatedOAuthPath,
  loginProviderSlug,
  providerOfUserCreation,
  recordReason,
  refuseSignUpFromSignInOnlyProviders,
  takeReason,
  verifyToken,
  withReason,
  type AccessGateDeps,
  type GateContext,
} from "../src/auth/index.js";
import { createAuth, socialProvidersStatus } from "../src/auth/better-auth.js";

/**
 * `@clankerlabs/common/auth`: the one auth stack. Better Auth is faked where it would
 * need a database; what is asserted is what every product relies on: the sign-in-only
 * rule, the admission gate at Better Auth's boundary, the session bridge, the tokens, and
 * GitHub's answers read through an injected fetch.
 */
class Refusal extends Error {
  constructor(
    readonly reason: string,
    readonly githubLogin: string | null,
  ) {
    super("refused");
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("new accounts come from GitHub only", () => {
  it("names the provider a user creation belongs to, from the callback's params or path", () => {
    expect(
      providerOfUserCreation({
        path: "/callback/:id",
        params: { id: "google" },
      }),
    ).toBe("google");
    expect(providerOfUserCreation({ path: "/callback/github" })).toBe("github");
    expect(providerOfUserCreation({ path: "/sso/callback/x" })).toBeNull();
    expect(providerOfUserCreation(null)).toBeNull();
  });

  it("the create-before hook refuses a sign-in-only provider with Better Auth's error shape, and lets the rest through", async () => {
    const hook = refuseSignUpFromSignInOnlyProviders(new Set(["google"]));
    await expect(
      hook({}, { path: "/callback/:id", params: { id: "google" } }),
    ).rejects.toMatchObject({
      name: "APIError",
      statusCode: 403,
      message: "signup_requires_github",
      body: { code: "SIGNUP_REQUIRES_GITHUB" },
    });
    await expect(
      hook({}, { path: "/callback/:id", params: { id: "github" } }),
    ).resolves.toBeUndefined();
    await expect(hook({}, null)).resolves.toBeUndefined();
    expect(new SignUpRefusedError("google").provider).toBe("google");
  });
});

describe("the tokens", () => {
  it("are random hex with an optional prefix, hashed as SHA-256 and verified in constant time", async () => {
    const t = generateToken(32, "cbt_");
    expect(t).toMatch(/^cbt_[0-9a-f]{64}$/);
    expect(generateToken()).toMatch(/^[0-9a-f]{64}$/);
    expect(generateToken()).not.toBe(generateToken());
    expect(await hashToken(t)).toBe(sha(t));
    expect(await verifyToken(t, sha(t))).toBe(true);
    expect(await verifyToken(t, sha("other"))).toBe(false);
  });

  it("refuse to make a secret too short to be one", () => {
    expect(() => generateToken(15)).toThrow(RangeError);
    expect(() => generateToken(4, "ck_")).toThrow(RangeError);
    expect(() => generateToken(1.5)).toThrow(RangeError);
    expect(generateToken(16)).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("the session bridge", () => {
  it("saves the new token before it evicts the old one, so a request in between cannot refill the cache with the old hash", async () => {
    const order: string[] = [];
    const bridge = createSessionBridge({
      store: {
        save: async () => void order.push("save"),
        onReplaced: async () => void order.push("evict"),
      },
    });
    await bridge.establish({ id: "u", authTokenHash: "old" });
    expect(order).toEqual(["save", "evict"]);
  });

  it("mints a token, stores only its hash with the expiry, evicts the previous one, and survives a cache that cannot be evicted", async () => {
    const saved: [string, string, Date][] = [];
    const replaced: string[] = [];
    const bridge = createSessionBridge({
      store: {
        save: async (u, h, e) => void saved.push([u, h, e]),
        onReplaced: async (h) => {
          replaced.push(h);
          throw new Error("cache down");
        },
      },
      ttlMs: 1000,
      prefix: "cbt_",
      now: () => 5000,
    });
    const token = await bridge.establish({ id: "u1", authTokenHash: "old" });
    expect(token).toMatch(/^cbt_[0-9a-f]{64}$/);
    expect(saved).toEqual([["u1", sha(token), new Date(6000)]]);
    expect(replaced).toEqual(["old"]);
    await bridge.establish({ id: "u2" });
    expect(replaced).toEqual(["old"]);
    expect(bridge.ttlMs).toBe(1000);
    expect(createSessionBridge({ store: { save: async () => {} } }).ttlMs).toBe(
      30 * 24 * 3600 * 1000,
    );
  });

  it("maps a Better Auth provider id to the identity slug: social ids as they are, an IdP as sso:<id>", () => {
    expect(loginProviderSlug("github")).toBe("github");
    expect(loginProviderSlug("google")).toBe("google");
    expect(loginProviderSlug("okta-acme")).toBe("sso:okta-acme");
    expect(loginProviderSlug("github", new Set())).toBe("sso:github");
  });
});

describe("the admission gate at Better Auth's boundary", () => {
  const ctx = (over: Partial<GateContext> = {}): GateContext => ({
    path: "/callback/:id",
    params: { id: "github" },
    headers: new Headers({ "cf-connecting-ip": "203.0.113.9" }),
    context: {
      adapter: {
        findMany: async () => [
          {
            providerId: "github",
            accountId: "42",
            accessToken: "gh-token",
            updatedAt: "2026-01-02",
          },
          {
            providerId: "google",
            accountId: "g",
            accessToken: "g-token",
            updatedAt: "2026-01-01",
          },
        ],
      },
    },
    ...over,
  });
  const deps = (over: Partial<AccessGateDeps> = {}) => {
    const admitted: unknown[] = [];
    const refused: unknown[] = [];
    const d: AccessGateDeps = {
      enabled: () => true,
      admit: async (input) => {
        admitted.push(input);
        if (input.githubUserId === 42) return;
        throw new Refusal("no_grant", "stranger");
      },
      refusalMessage: "Your team does not have access yet.",
      allowedOrgIds: () => [7],
      onRefused: async (r) => void refused.push(r),
      ...over,
    };
    return { d, admitted, refused };
  };

  it("is off when the product says so: nothing is looked up", async () => {
    const { d, admitted } = deps({ enabled: () => false });
    await accessGateAccountCreateBefore(d)(
      { providerId: "github", accountId: "1" },
      ctx(),
    );
    await accessGateSessionCreateBefore(d)({ userId: "u" }, ctx());
    await enforceAccessGate("u", ctx(), "x", d);
    await accessGateTokenHook(d)(
      ctx({ body: { grant_type: "refresh_token", refresh_token: "r" } }),
    );
    expect(admitted).toEqual([]);
  });

  it("refuses when the account cannot be read, whatever the product's admit would have said", async () => {
    const { d, admitted, refused } = deps({
      admit: async (input) => {
        admitted.push(input);
      },
    });
    const broken = ctx({
      context: {
        adapter: {
          findMany: async () => {
            throw new Error("database down");
          },
        },
      },
    });
    await expect(
      accessGateSessionCreateBefore(d)({ userId: "u" }, broken),
    ).rejects.toBeDefined();
    expect(admitted).toEqual([]);
    expect(refused).toEqual([
      expect.objectContaining({ reason: "unverifiable" }),
    ]);
  });

  it("the session hook admits from the account this login used (the one touched last, the callback's provider), with the org list", async () => {
    const { d, admitted } = deps();
    await expect(
      accessGateSessionCreateBefore(d)({ userId: "u" }, ctx()),
    ).resolves.toBeUndefined();
    expect(admitted).toEqual([
      {
        provider: "github",
        githubUserId: 42,
        accessToken: "gh-token",
        allowedOrgIds: [7],
      },
    ]);
  });

  it("a refused session is Better Auth's FORBIDDEN APIError carrying the code, the product's sentence and the reason, and is recorded with the client's address", async () => {
    const { d, refused } = deps({
      admit: async () =>
        void (await Promise.reject(new Refusal("not_member", "eve"))),
    });
    const err = await accessGateSessionCreateBefore(d)(
      { userId: "u" },
      ctx(),
    ).then(
      () => null,
      (e: unknown) =>
        e as {
          statusCode: number;
          body: Record<string, unknown>;
          message: string;
        },
    );
    expect(err?.statusCode).toBe(403);
    expect(err?.body).toMatchObject({
      code: ORG_REFUSAL_CODE,
      reason: "not_member",
    });
    expect(err?.message).toBe("Your team does not have access yet.");
    expect(refused).toEqual([
      {
        stage: "session",
        reason: "not_member",
        githubLogin: "eve",
        ip: "203.0.113.9",
      },
    ]);
    // no user id: nothing to admit, so refused as unverifiable
    await expect(
      accessGateSessionCreateBefore(d)({}, ctx()),
    ).rejects.toMatchObject({ body: { reason: "unverifiable" } });
  });

  it("the account hook refuses a stranger at the write with the code as the message (the callback reads the message), never a known account", async () => {
    const { d, admitted, refused } = deps();
    const hook = accessGateAccountCreateBefore(d);
    await expect(
      hook({ providerId: "github", accountId: "9", accessToken: "t" }, ctx()),
    ).rejects.toMatchObject({
      statusCode: 403,
      message: ORG_REFUSAL_CODE,
      body: { code: ORG_REFUSAL_CODE },
    });
    expect(admitted).toEqual([
      {
        provider: "github",
        githubUserId: 9,
        accessToken: "t",
        allowedOrgIds: [7],
      },
    ]);
    expect(refused).toEqual([
      {
        stage: "account",
        reason: "no_grant",
        githubLogin: "stranger",
        ip: "203.0.113.9",
      },
    ]);
    const known = deps({ isKnownAccount: async () => true });
    await expect(
      accessGateAccountCreateBefore(known.d)(
        { providerId: "github", accountId: "9" },
        ctx(),
      ),
    ).resolves.toBeUndefined();
    expect(known.admitted).toEqual([]);
  });

  it("an error that is not a refusal passes through unchanged, and an SSO login is asked as such", async () => {
    const boom = deps({
      admit: async () => void (await Promise.reject(new Error("db down"))),
    });
    await expect(
      accessGateSessionCreateBefore(boom.d)({ userId: "u" }, ctx()),
    ).rejects.toThrow("db down");
    const { d, admitted } = deps();
    await enforceAccessGate(
      "u",
      ctx({ path: "/sso/callback/x", params: null }),
      "session",
      d,
    ).catch(() => {});
    expect(admitted[0]).toMatchObject({
      provider: "sso",
      githubUserId: null,
      accessToken: null,
    });
  });

  it("the OAuth endpoints: the sessionless ones stay open, every other /oauth2/ path is gated, and the refresh grant asks the product", async () => {
    expect(isGatedOAuthPath("/oauth2/consent")).toBe(true);
    expect(isGatedOAuthPath("/oauth2/brand-new")).toBe(true);
    expect(isGatedOAuthPath("/oauth2/token")).toBe(false);
    expect(isGatedOAuthPath("/sign-in/social")).toBe(false);
    const plugin = accessGate(deps().d);
    expect(plugin.id).toBe("access-gate");
    expect(plugin.hooks?.before?.length).toBe(2);
    // the token hook
    const refusedRefresh = deps({ refreshHasAccess: async () => false });
    const err = await accessGateTokenHook(refusedRefresh.d)(
      ctx({ body: { grant_type: "refresh_token", refresh_token: "r" } }),
    ).then(
      () => null,
      (e: unknown) => e as { body: Record<string, unknown> },
    );
    expect(err?.body).toMatchObject({
      error: "access_denied",
      code: ACCESS_REFUSAL_CODE,
    });
    expect(refusedRefresh.refused).toEqual([
      {
        stage: "/oauth2/token",
        reason: "no_grant",
        githubLogin: null,
        ip: "203.0.113.9",
      },
    ]);
    const fine = deps({ refreshHasAccess: async () => true });
    await expect(
      accessGateTokenHook(fine.d)(
        ctx({ body: { grant_type: "refresh_token", refresh_token: "r" } }),
      ),
    ).resolves.toBeUndefined();
    const unknown = deps({ refreshHasAccess: async () => null });
    await expect(
      accessGateTokenHook(unknown.d)(
        ctx({ body: { grant_type: "refresh_token", refresh_token: "r" } }),
      ),
    ).resolves.toBeUndefined();
    const noSeam = deps();
    await expect(
      accessGateTokenHook(noSeam.d)(
        ctx({ body: { grant_type: "refresh_token", refresh_token: "r" } }),
      ),
    ).resolves.toBeUndefined();
    // the session hook of an oauth endpoint: no session = nothing to refuse here
    await expect(
      accessGateOAuthHook(deps().d)(
        ctx({ path: "/oauth2/consent", context: undefined }),
      ),
    ).resolves.toBeUndefined();
    expect(new AccessGateRefusedError("no_grant", null, "m").name).toBe(
      "AccessGateRefusedError",
    );
  });
});

describe("GitHub's reason for a refused exchange", () => {
  it("keeps GitHub's error code beside the one-time code, for a minute, once", () => {
    expect(githubReason({ error: "bad_verification_code" })).toBe(
      "bad_verification_code",
    );
    expect(githubReason({ error: "<script>" }, 400)).toBe("http_400");
    expect(githubReason(null)).toBe("unknown");
    recordReason("c1", "redirect_uri_mismatch", 1000);
    expect(takeReason("c1", 2000)).toBe("redirect_uri_mismatch");
    expect(takeReason("c1", 2000)).toBeNull();
    recordReason("c2", "x", 1000);
    expect(takeReason("c2", 70_000)).toBeNull();
    expect(
      withReason(
        "https://a.test/login?error=invalid_code",
        "bad_verification_code",
      ),
    ).toBe(
      "https://a.test/login?error=invalid_code&reason=bad_verification_code",
    );
    expect(withReason("https://a.test/login?error=other", "x")).toBe(
      "https://a.test/login?error=other",
    );
    expect(withReason("not a url", "x")).toBe("not a url");
  });

  it("the exchange makes the library's own request and records the refusal: GitHub's code, a status, a network error", async () => {
    const helpers = {
      createAuthorizationCodeRequest: () => ({
        body: new URLSearchParams({ code: "c" }),
        headers: { Accept: "application/json" },
      }),
      getOAuth2Tokens: (data: Record<string, unknown>) => data as never,
    };
    const answer = (status: number, body: unknown) => async () =>
      new Response(JSON.stringify(body), { status });
    const ok = githubExchange(
      { clientId: "id" },
      helpers,
      answer(200, { access_token: "t" }),
    );
    expect(await ok({ code: "k1", redirectURI: "https://a.test/cb" })).toEqual({
      access_token: "t",
    });
    const refused = githubExchange(
      { clientId: "id" },
      helpers,
      answer(200, { error: "incorrect_client_credentials" }),
    );
    expect(
      await refused({ code: "k2", redirectURI: "https://a.test/cb" }),
    ).toBeNull();
    expect(takeReason("k2")).toBe("incorrect_client_credentials");
    const down = githubExchange({ clientId: "id" }, helpers, answer(502, {}));
    expect(
      await down({ code: "k3", redirectURI: "https://a.test/cb" }),
    ).toBeNull();
    expect(takeReason("k3")).toBe("http_502");
    const net = githubExchange({ clientId: "id" }, helpers, async () => {
      throw new Error("offline");
    });
    expect(
      await net({ code: "k4", redirectURI: "https://a.test/cb" }),
    ).toBeNull();
    expect(takeReason("k4")).toBe("network_error");
  });
});

describe("GitHub identity through an injected fetch", () => {
  const api = (
    answers: Record<string, { status?: number; body?: unknown } | Error>,
  ) => {
    const calls: { url: string; auth: string | undefined }[] = [];
    const gh = githubApi({
      fetch: async (url, init) => {
        calls.push({
          url,
          auth: (init.headers as Record<string, string>).Authorization,
        });
        const path = url.replace("https://api.github.com", "");
        const a = answers[path];
        if (!a) return new Response("{}", { status: 404 });
        if (a instanceof Error) throw a;
        return new Response(JSON.stringify(a.body ?? {}), {
          status: a.status ?? 200,
        });
      },
      warn: () => {},
      userAgent: "test",
    });
    return { gh, calls };
  };

  it("lists a person's organisations by id with their login, over pages, with the token", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      login: `o${i + 1}`,
    }));
    const { gh, calls } = api({
      "/user": { body: { login: "Alice" } },
      "/user/orgs?per_page=100&page=1": { body: page },
      "/user/orgs?per_page=100&page=2": {
        body: [{ id: 500, login: "last" }, { login: "no-id" }],
      },
    });
    const r = await gh.fetchGithubOrgsAndLogin("tok");
    expect(r.login).toBe("Alice");
    expect(r.orgs.length).toBe(101);
    expect(r.orgs.at(-1)).toEqual({ id: 500, login: "last" });
    expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true);
  });

  it("resolves a login to the account GitHub holds, never throwing", async () => {
    const { gh } = api({
      "/users/octo": { body: { id: 583231, login: "octo", type: "User" } },
      "/users/boom": { status: 500 },
    });
    expect(await gh.fetchGithubAccount("octo")).toEqual({
      ok: true,
      account: { id: 583231, login: "octo", type: "User" },
    });
    expect(await gh.fetchGithubAccount("gone")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await gh.fetchGithubAccount("boom")).toEqual({
      ok: false,
      reason: "unverifiable",
    });
    expect(await gh.fetchGithubAccount("-bad-")).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("says whether the token's holder administers an organisation, and tells not-admin from unverifiable", async () => {
    const { gh } = api({
      "/user/memberships/orgs/acme": {
        body: {
          state: "active",
          role: "admin",
          organization: { id: 7, login: "acme" },
        },
      },
      "/user/memberships/orgs/other": {
        body: { state: "active", role: "member" },
      },
      "/user/memberships/orgs/down": new Error("offline"),
    });
    expect(await gh.verifyGithubOrgAdmin("t", "acme")).toEqual({
      ok: true,
      orgId: 7,
      login: "acme",
    });
    expect(await gh.verifyGithubOrgAdmin("t", "other")).toEqual({
      ok: false,
      reason: "not_admin",
    });
    expect(await gh.verifyGithubOrgAdmin("t", "nope")).toEqual({
      ok: false,
      reason: "not_admin",
    });
    expect(await gh.verifyGithubOrgAdmin("t", "down")).toEqual({
      ok: false,
      reason: "unverifiable",
    });
    expect(githubUserIdFrom("42")).toBe(42);
    expect(githubUserIdFrom("abc")).toBeNull();
    expect(githubUserIdFrom(null)).toBeNull();
  });
});

describe("createAuth, the one way a product builds Better Auth", () => {
  it("serves at /auth, marks every social provider but GitHub sign-in only, and wires the gate's two hooks before the product's own", async () => {
    const seen: string[] = [];
    const auth = createAuth({
      appName: "Acme",
      baseURL: "https://app.acme.test",
      secret: "s".repeat(32),
      database: undefined,
      socialProviders: {
        github: { clientId: "g", clientSecret: "gs", scope: ["read:org"] },
        google: { clientId: "o", clientSecret: "os" },
      },
      gate: {
        enabled: () => true,
        admit: async () => {
          throw new Refusal("no_grant", null);
        },
        refusalMessage: "no",
      },
      extra: {
        databaseHooks: {
          user: {
            create: {
              before: (async () => void seen.push("product")) as never,
            },
          },
        },
      },
    });
    const o = auth.options;
    expect(o.basePath).toBe("/auth");
    expect(o.appName).toBe("Acme");
    const social = o.socialProviders as Record<
      string,
      { disableSignUp?: boolean; scope?: string[] }
    >;
    expect(social.google?.disableSignUp).toBe(true);
    expect(social.github?.disableSignUp).toBeUndefined();
    expect(social.github?.scope).toEqual(["read:org"]);
    const hooks = o.databaseHooks as Record<
      string,
      { create: { before: (...a: unknown[]) => Promise<void> } }
    >;
    // the product's hook runs after ours
    await hooks.user!.create.before(
      {},
      { path: "/callback/:id", params: { id: "github" } },
    );
    expect(seen).toEqual(["product"]);
    await expect(
      hooks.user!.create.before(
        {},
        { path: "/callback/:id", params: { id: "google" } },
      ),
    ).rejects.toMatchObject({
      message: "signup_requires_github",
    });
    await expect(
      hooks.session!.create.before(
        { userId: "u" },
        { context: { adapter: { findMany: async () => [] } } },
      ),
    ).rejects.toMatchObject({
      body: { code: ORG_REFUSAL_CODE },
    });
    expect(typeof hooks.account!.create.before).toBe("function");
    expect(
      socialProvidersStatus({
        socialProviders: { github: { clientId: "g", clientSecret: "s" } },
      }),
    ).toEqual({ github: true, google: false });
  });

  it("without a gate wires no account or session hook", () => {
    const auth = createAuth({
      appName: "A",
      baseURL: "https://a.test",
      secret: "s".repeat(32),
      database: undefined,
    });
    const hooks = auth.options.databaseHooks as Record<string, unknown>;
    expect(hooks.account).toBeUndefined();
    expect(hooks.session).toBeUndefined();
    expect(auth.options.socialProviders).toEqual({});
  });

  it("names every cookie `__Host-`: set on the app's own host, with no Domain, so no page of a sibling host can plant one", () => {
    // The library puts `__Secure-` before a cookie's name when it is told to use secure cookies: with that
    // off, the prefix below is the whole name (`__Host-better-auth.state`), and Secure is stated by hand.
    const adv = (o: Record<string, unknown>) =>
      createAuth({
        appName: "A",
        baseURL: "https://app.a.test",
        secret: "s".repeat(32),
        database: undefined,
        ...o,
      }).options.advanced as Record<string, unknown>;
    const host = adv({});
    expect(host.cookiePrefix).toBe("__Host-better-auth");
    expect(host.useSecureCookies).toBe(false);
    expect(host.defaultCookieAttributes).toMatchObject({
      secure: true,
      path: "/",
      httpOnly: true,
      sameSite: "lax",
    });
    expect(host.defaultCookieAttributes).not.toHaveProperty("domain");
    expect(host.crossSubDomainCookies).toBeUndefined();
    // A product may keep the library's own names (sessions in flight on an older deployment).
    const old = adv({ hostCookies: false }) ?? {};
    expect(old.cookiePrefix).toBeUndefined();
    expect(old.useSecureCookies).toBeUndefined();
  });

  it("a product cannot widen the cookies through `extra`: no Domain, always Secure", () => {
    const auth = createAuth({
      appName: "A",
      baseURL: "https://app.a.test",
      secret: "s".repeat(32),
      database: undefined,
      extra: {
        advanced: {
          crossSubDomainCookies: { enabled: true, domain: ".a.test" },
          defaultCookieAttributes: { secure: false, domain: ".a.test" },
        },
      },
    });
    const attrs = (auth.options.advanced ?? {}) as {
      crossSubDomainCookies?: { enabled?: boolean };
      defaultCookieAttributes?: { secure?: boolean; domain?: string };
    };
    expect(attrs.crossSubDomainCookies?.enabled).not.toBe(true);
    expect(attrs.defaultCookieAttributes?.secure).toBe(true);
    expect(attrs.defaultCookieAttributes?.domain).toBeUndefined();
  });
});
