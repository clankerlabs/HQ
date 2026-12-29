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
}));
import {
  ORG_REFUSAL_CODE,
  SignUpRefusedError,
  accessGateAccountCreateBefore,
  accessGateSessionCreateBefore,
  enforceAccessGate,
  providerOfUserCreation,
  refuseSignUpFromSignInOnlyProviders,
  type AccessGateDeps,
  type GateContext,
} from "../src/auth/index.js";
import { createAuth } from "../src/auth/better-auth.js";

/**
 * `@clankerlabs/common/auth`: the one auth stack. Better Auth is faked where it would
 * need a database; what is asserted is what every product relies on: the sign-in-only
 * rule and the admission gate at Better Auth's boundary.
 */
class Refusal extends Error {
  constructor(
    readonly reason: string,
    readonly githubLogin: string | null,
  ) {
    super("refused");
  }
}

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
