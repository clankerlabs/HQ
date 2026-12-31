/**
 * Providers that may SIGN IN an existing account but never CREATE one. New accounts come
 * from GitHub only; another social provider stays so an account linked earlier, or matched
 * by email, can still sign in. Enterprise SSO is never in this set: an operator's IdP is the
 * deployment's own gate.
 *
 * Enforced twice, on purpose: `disableSignUp: true` on the provider (Better Auth's switch,
 * answered before any row is written) and the `databaseHooks.user.create.before` hook
 * below, so a provider entry that forgets the switch still cannot create an account.
 */

/** The `?error=` value the login page receives for a refused sign-up. */
export const SIGN_UP_REFUSED_ERROR = "signup_requires_github";

/**
 * Thrown from the create-before hook. Duck-typed as Better Auth's `APIError` (`isAPIError`
 * accepts `name === "APIError"`) rather than imported from `better-auth/api`, which is
 * ESM-only and would drag the whole package into every unit test that loads this module.
 * `handleOAuthUserInfo` catches it, takes `message` as the error, and the callback
 * redirects with it as the code: the message IS the machine-readable value, deliberately.
 */
export class SignUpRefusedError extends Error {
  override readonly name = "APIError";
  readonly status = "FORBIDDEN";
  readonly statusCode = 403;
  readonly body: { code: string; message: string };
  readonly provider: string;
  constructor(provider: string) {
    super(SIGN_UP_REFUSED_ERROR);
    this.provider = provider;
    this.body = {
      code: "SIGNUP_REQUIRES_GITHUB",
      message: SIGN_UP_REFUSED_ERROR,
    };
  }
}

/**
 * Which provider a user row is being created for, read from the endpoint context Better
 * Auth hands its database hooks. The social callback is `/callback/:id` with the provider
 * in `params.id`; `null` when the context does not name one (SSO's own callback, a plugin,
 * no context at all).
 */
export function providerOfUserCreation(ctx: unknown): string | null {
  if (!ctx || typeof ctx !== "object") return null;
  const c = ctx as { path?: unknown; params?: { id?: unknown } | null };
  const path = typeof c.path === "string" ? c.path : "";
  const fromParams =
    /^\/callback\//.test(path) && typeof c.params?.id === "string"
      ? c.params.id
      : null;
  if (fromParams) return fromParams;
  const fromPath = /^\/callback\/([^/?]+)/.exec(path);
  return fromPath ? fromPath[1]! : null;
}

/**
 * `databaseHooks.user.create.before` for a set of sign-in-only providers: refuse a user
 * row whose creation is one of theirs. Returns nothing (the row is created as given) for
 * every other provider and for a creation the context does not attribute to one.
 */
export function refuseSignUpFromSignInOnlyProviders(
  providers: ReadonlySet<string>,
) {
  return async (_user: unknown, ctx: unknown): Promise<void> => {
    const provider = providerOfUserCreation(ctx);
    if (provider && providers.has(provider))
      throw new SignUpRefusedError(provider);
  };
}
