/**
 * ONE auth stack: Better Auth as the LOGIN layer of every product built on this package, built the same
 * way everywhere and different only in what is passed in: where it is served, its storage
 * adapter, which providers it offers, who is admitted, which plugins a product adds.
 *
 * What the factory decides for every product:
 *   - the base path `/auth` and the `appName`;
 *   - new accounts come from GitHub: every other social provider is sign-in only
 *     (`disableSignUp` AND the `user.create.before` hook, see sign-in-only.ts);
 *   - admission is enforced at Better Auth's own boundary when a gate is given: the
 *     account and session hooks (layers 1 and 2) are wired here, and `accessGate(deps)`,
 *     layer 3, is the caller's to place among its plugins (it must precede an OAuth
 *     provider plugin so its hook runs ahead of the endpoint that would record a grant).
 *
 * The session a product hands out afterwards is the bridge's (session-bridge.ts), never
 * Better Auth's: Better Auth never becomes the source of truth for a product's sessions.
 */
import {
  betterAuth,
  type BetterAuthOptions,
  type BetterAuthPlugin,
} from "better-auth";
import {
  accessGateAccountCreateBefore,
  accessGateSessionCreateBefore,
  type AccessGateDeps,
} from "./access-gate.js";
import { refuseSignUpFromSignInOnlyProviders } from "./sign-in-only.js";
import { AUTH_BASE_PATH } from "./base-path.js";

export { AUTH_BASE_PATH };

/** The social providers a product may offer. GitHub creates accounts; the others sign in only. */
export interface SocialProviderConfig {
  clientId: string;
  clientSecret: string;
  /** Added to the provider's default scopes (`read:org` for GitHub's org membership). */
  scope?: string[];
  redirectURI?: string;
}

export interface CreateAuthOptions {
  appName: string;
  /** The origin login lives at (the host that owns the session owns the callback). */
  baseURL: string;
  /** The session-signing secret. The caller decides what is acceptable where. */
  secret: string;
  /** Better Auth's database adapter (Drizzle over Postgres, Kysely over SQLite, ...). */
  database: BetterAuthOptions["database"];
  /** The origins that may call sign-in: the app hosts, a native scheme, localhost in development. */
  trustedOrigins?: string[];
  socialProviders?: {
    github?: SocialProviderConfig;
    google?: SocialProviderConfig;
  };
  /** Social providers that never create an account. Default: every one but GitHub. */
  signInOnlyProviders?: Iterable<string>;
  /** Admission at Better Auth's boundary (the account and session hooks); `null` = no gate. */
  gate?: AccessGateDeps | null;
  /** The product's plugins, in the order it needs (place `accessGate(deps)` before an OAuth provider). */
  plugins?: BetterAuthPlugin[];
  /**
   * Name every cookie `__Host-better-auth.*` (the default): a cookie with that prefix is accepted only
   * from the host itself, Secure, Path=/ and with no Domain, so code on a sibling host of the zone (a
   * pod's page) cannot plant one and sign a visitor in as someone else. `false` keeps the library's own
   * names (`__Secure-better-auth.*`), for a product whose sessions are in flight under them.
   */
  hostCookies?: boolean;
  /** Further Better Auth options, merged last (the product's `databaseHooks` run after this module's). */
  extra?: Omit<
    BetterAuthOptions,
    | "appName"
    | "baseURL"
    | "basePath"
    | "secret"
    | "database"
    | "socialProviders"
    | "plugins"
  >;
}

/** Which providers are configured, for a public `/auth/config`-style answer. */
export function socialProvidersStatus(
  opts: Pick<CreateAuthOptions, "socialProviders">,
): { github: boolean; google: boolean } {
  return {
    github: !!opts.socialProviders?.github,
    google: !!opts.socialProviders?.google,
  };
}

type Hook = (...args: never[]) => Promise<unknown> | unknown;
const chain = (
  first: Hook | undefined,
  second: Hook | undefined,
): Hook | undefined =>
  first && second
    ? async (...args: never[]) => {
        await first(...args);
        return second(...args);
      }
    : (first ?? second);

export function createAuth(opts: CreateAuthOptions) {
  const signInOnly = new Set(
    opts.signInOnlyProviders ??
      Object.keys(opts.socialProviders ?? {}).filter((p) => p !== "github"),
  );
  const socialProviders: Record<
    string,
    SocialProviderConfig & { disableSignUp?: boolean }
  > = {};
  for (const [id, cfg] of Object.entries(opts.socialProviders ?? {}))
    if (cfg)
      socialProviders[id] = signInOnly.has(id)
        ? { ...cfg, disableSignUp: true }
        : { ...cfg };

  const extraHooks = (opts.extra?.databaseHooks ?? {}) as Record<
    string,
    { create?: { before?: Hook } }
  >;
  const databaseHooks = {
    ...extraHooks,
    user: {
      ...extraHooks.user,
      create: {
        ...extraHooks.user?.create,
        before: chain(
          refuseSignUpFromSignInOnlyProviders(signInOnly) as Hook,
          extraHooks.user?.create?.before,
        ),
      },
    },
    ...(opts.gate
      ? {
          account: {
            ...extraHooks.account,
            create: {
              ...extraHooks.account?.create,
              before: chain(
                accessGateAccountCreateBefore(opts.gate) as Hook,
                extraHooks.account?.create?.before,
              ),
            },
          },
          session: {
            ...extraHooks.session,
            create: {
              ...extraHooks.session?.create,
              before: chain(
                accessGateSessionCreateBefore(opts.gate) as Hook,
                extraHooks.session?.create?.before,
              ),
            },
          },
        }
      : {}),
  };

  // `__Host-` needs Secure, Path=/ and no Domain. The library writes `__Secure-` before every name when it
  // uses secure cookies, so that is turned off here and Secure stated by hand; a Domain (cross-subdomain
  // cookies) is never taken from the product, which could only widen them.
  const host = opts.hostCookies !== false;
  const { crossSubDomainCookies: _widened, ...advancedKept } = (opts.extra
    ?.advanced ?? {}) as Record<string, unknown>;
  const keptAttrs = {
    ...((advancedKept.defaultCookieAttributes ?? {}) as Record<
      string,
      unknown
    >),
  };
  delete keptAttrs.domain;
  const advanced = host
    ? {
        ...advancedKept,
        cookiePrefix: "__Host-better-auth",
        useSecureCookies: false,
        defaultCookieAttributes: {
          ...keptAttrs,
          secure: true,
          path: "/",
          httpOnly: true,
          sameSite: "lax" as const,
        },
      }
    : opts.extra?.advanced;

  return betterAuth({
    ...opts.extra,
    ...(advanced
      ? { advanced: advanced as BetterAuthOptions["advanced"] }
      : {}),
    appName: opts.appName,
    basePath: AUTH_BASE_PATH,
    baseURL: opts.baseURL,
    secret: opts.secret,
    database: opts.database,
    trustedOrigins: opts.trustedOrigins ?? [],
    socialProviders,
    databaseHooks: databaseHooks as BetterAuthOptions["databaseHooks"],
    plugins: opts.plugins ?? [],
  });
}

export type Auth = ReturnType<typeof createAuth>;
