import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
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
} from "../src/auth/index.ts";
import { createAuth } from "../src/auth/better-auth.ts";

/**
 * `@clankerlabs/common/auth`: the one auth stack. Better Auth is the real one, with no
 * database behind it; what is asserted is what every product relies on: the sign-in-only
 * rule and the admission gate at Better Auth's boundary.
 */
class Refusal extends Error {
  readonly reason: string;
  readonly githubLogin: string | null;

  constructor(reason: string, githubLogin: string | null) {
    super("refused");
    this.reason = reason;
    this.githubLogin = githubLogin;
  }
}

/** The refusal carries at least `expected`: Better Auth's own error has more in it. */
const refusedAs = (expected: object) => (e: unknown) => {
  const { name, message } = e as Error;
  assertParts({ ...(e as Error), name, message }, expected);
  return true;
};

describe("new accounts come from GitHub only", () => {
  it("names the provider a user creation belongs to, from the callback's params or path", () => {
    assert.equal(
      providerOfUserCreation({
        path: "/callback/:id",
        params: { id: "google" },
      }),
      "google",
    );
    assert.equal(
      providerOfUserCreation({ path: "/callback/github" }),
      "github",
    );
    assert.equal(providerOfUserCreation({ path: "/sso/callback/x" }), null);
    assert.equal(providerOfUserCreation(null), null);
  });

  it("the create-before hook refuses a sign-in-only provider with Better Auth's error shape, and lets the rest through", async () => {
    const hook = refuseSignUpFromSignInOnlyProviders(new Set(["google"]));
    await assert.rejects(
      hook({}, { path: "/callback/:id", params: { id: "google" } }),
      refusedAs({
        name: "APIError",
        statusCode: 403,
        message: "signup_requires_github",
        body: { code: "SIGNUP_REQUIRES_GITHUB" },
      }),
    );
    assert.equal(
      await hook({}, { path: "/callback/:id", params: { id: "github" } }),
      undefined,
    );
    assert.equal(await hook({}, null), undefined);
    assert.equal(new SignUpRefusedError("google").provider, "google");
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
    assert.deepEqual(admitted, []);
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
    await assert.rejects(
      accessGateSessionCreateBefore(d)({ userId: "u" }, broken),
    );
    assert.deepEqual(admitted, []);
    assert.equal(refused.length, 1);
    assertParts(refused[0]!, { reason: "unverifiable" });
  });

  it("the session hook admits from the account this login used (the one touched last, the callback's provider), with the org list", async () => {
    const { d, admitted } = deps();
    assert.equal(
      await accessGateSessionCreateBefore(d)({ userId: "u" }, ctx()),
      undefined,
    );
    assert.deepEqual(admitted, [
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
    assert.equal(err?.statusCode, 403);
    assertParts(err?.body, {
      code: ORG_REFUSAL_CODE,
      reason: "not_member",
    });
    assert.equal(err?.message, "Your team does not have access yet.");
    assert.deepEqual(refused, [
      {
        stage: "session",
        reason: "not_member",
        githubLogin: "eve",
        ip: "203.0.113.9",
      },
    ]);
    // no user id: nothing to admit, so refused as unverifiable
    await assert.rejects(
      accessGateSessionCreateBefore(d)({}, ctx()),
      refusedAs({
        body: { reason: "unverifiable" },
      }),
    );
  });

  it("the account hook refuses a stranger at the write with the code as the message (the callback reads the message), never a known account", async () => {
    const { d, admitted, refused } = deps();
    const hook = accessGateAccountCreateBefore(d);
    await assert.rejects(
      hook({ providerId: "github", accountId: "9", accessToken: "t" }, ctx()),
      refusedAs({
        statusCode: 403,
        message: ORG_REFUSAL_CODE,
        body: { code: ORG_REFUSAL_CODE },
      }),
    );
    assert.deepEqual(admitted, [
      {
        provider: "github",
        githubUserId: 9,
        accessToken: "t",
        allowedOrgIds: [7],
      },
    ]);
    assert.deepEqual(refused, [
      {
        stage: "account",
        reason: "no_grant",
        githubLogin: "stranger",
        ip: "203.0.113.9",
      },
    ]);
    const known = deps({ isKnownAccount: async () => true });
    assert.equal(
      await accessGateAccountCreateBefore(known.d)(
        { providerId: "github", accountId: "9" },
        ctx(),
      ),
      undefined,
    );
    assert.deepEqual(known.admitted, []);
  });

  it("an error that is not a refusal passes through unchanged, and an SSO login is asked as such", async () => {
    const boom = deps({
      admit: async () => void (await Promise.reject(new Error("db down"))),
    });
    await assert.rejects(
      accessGateSessionCreateBefore(boom.d)({ userId: "u" }, ctx()),
      { message: /db down/ },
    );
    const { d, admitted } = deps();
    await enforceAccessGate(
      "u",
      ctx({ path: "/sso/callback/x", params: null }),
      "session",
      d,
    ).catch(() => {});
    assertParts(admitted[0], {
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
    assert.equal(o.basePath, "/auth");
    assert.equal(o.appName, "Acme");
    const social = o.socialProviders as Record<
      string,
      { disableSignUp?: boolean; scope?: string[] }
    >;
    assert.equal(social.google?.disableSignUp, true);
    assert.equal(social.github?.disableSignUp, undefined);
    assert.deepEqual(social.github?.scope, ["read:org"]);
    const hooks = o.databaseHooks as Record<
      string,
      { create: { before: (...a: unknown[]) => Promise<void> } }
    >;
    // the product's hook runs after ours
    await hooks.user!.create.before(
      {},
      { path: "/callback/:id", params: { id: "github" } },
    );
    assert.deepEqual(seen, ["product"]);
    await assert.rejects(
      hooks.user!.create.before(
        {},
        { path: "/callback/:id", params: { id: "google" } },
      ),
      {
        message: "signup_requires_github",
      },
    );
    await assert.rejects(
      hooks.session!.create.before(
        { userId: "u" },
        { context: { adapter: { findMany: async () => [] } } },
      ),
      refusedAs({
        body: { code: ORG_REFUSAL_CODE },
      }),
    );
    assert.equal(typeof hooks.account!.create.before, "function");
  });

  it("without a gate wires no account or session hook", () => {
    const auth = createAuth({
      appName: "A",
      baseURL: "https://a.test",
      secret: "s".repeat(32),
      database: undefined,
    });
    const hooks = auth.options.databaseHooks as Record<string, unknown>;
    assert.equal(hooks.account, undefined);
    assert.equal(hooks.session, undefined);
    assert.deepEqual(auth.options.socialProviders, {});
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
    assert.equal(host.cookiePrefix, "__Host-better-auth");
    assert.equal(host.useSecureCookies, false);
    assertParts(host.defaultCookieAttributes, {
      secure: true,
      path: "/",
      httpOnly: true,
      sameSite: "lax",
    });
    assert.ok(!("domain" in (host.defaultCookieAttributes as object)));
    assert.equal(host.crossSubDomainCookies, undefined);
    // A product may keep the library's own names (sessions in flight on an older deployment).
    const old = adv({ hostCookies: false }) ?? {};
    assert.equal(old.cookiePrefix, undefined);
    assert.equal(old.useSecureCookies, undefined);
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
    assert.notEqual(attrs.crossSubDomainCookies?.enabled, true);
    assert.equal(attrs.defaultCookieAttributes?.secure, true);
    assert.equal(attrs.defaultCookieAttributes?.domain, undefined);
  });
});
