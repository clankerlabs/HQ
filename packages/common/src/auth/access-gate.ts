/**
 * THE ADMISSION GATE AT BETTER AUTH'S OWN BOUNDARY.
 *
 * Who may sign in is the product's decision (`deps.admit`: an access grant, a listed
 * organisation, push access to a repository). This module decides WHERE it is enforced,
 * because enforcing it only on the page the login lands on left a window: the callback
 * had already written a Better Auth session and set its cookie, and Better Auth's own
 * endpoints (`/oauth2/consent`, `/oauth2/authorize`, `/oauth2/register`, ...) answer on
 * that cookie alone, so an outsider could POST consent and walk away with a real grant.
 *
 * Layers, one decision (`enforceAccessGate`, fail closed):
 *
 *  1. `databaseHooks.account.create.before`: a stranger is refused AT THE WRITE of their
 *     account, inside the transaction that creates their user (`transaction: true` on the
 *     adapter), so nothing of them persists, not even the provider's token.
 *  2. `databaseHooks.session.create.before`: a person Better Auth already knows gets no
 *     session unless admitted. Every sign-in path ends in `createSession`.
 *  3. a before-hook on every session-authenticated `/oauth2/*` endpoint, for a session
 *     issued before the gate was deployed. The refresh grant (`/oauth2/token`, sessionless)
 *     is asked through `deps.refreshHasAccess`.
 *
 * What no layer does, deliberately: re-check a member later. Sign-in is the checkpoint.
 * A refusal is recorded (`onRefused`, never with a credential). Gate off = every layer
 * does nothing, not even a lookup. The functions are plain and dependency-injected so a
 * product's end-to-end test runs this very code on the real plugins; `better-auth/api`
 * is ESM-only and is loaded only on use.
 */
import type { BetterAuthPlugin } from "better-auth";
import { ORG_MEMBERSHIP_REQUIRED_QUERY } from "../core/access-refusal.js";

/** The `?error=` / `body.code` the login screen renders the refusal for. */
export const ORG_REFUSAL_CODE = ORG_MEMBERSHIP_REQUIRED_QUERY;

/** `body.code` of a refused OAuth refresh: the grant behind it has no access. */
export const ACCESS_REFUSAL_CODE = "access_required";

/** What `deps.admit` throws to refuse: a reason and, when known, the person's GitHub login. */
export interface AccessRefusal {
  reason: string;
  githubLogin: string | null;
}

export function isAccessRefusal(err: unknown): err is Error & AccessRefusal {
  return (
    err instanceof Error &&
    typeof (err as { reason?: unknown }).reason === "string" &&
    ("githubLogin" in err
      ? typeof (err as { githubLogin?: unknown }).githubLogin !== "undefined"
      : true)
  );
}

/** The gate's verdict, before it is shaped for Better Auth (see `toApiError`). */
export class AccessGateRefusedError extends Error {
  override readonly name = "AccessGateRefusedError";
  constructor(
    readonly reason: string,
    readonly githubLogin: string | null,
    message: string,
  ) {
    super(message);
  }
}

/** What a product's admission is asked with. */
export interface AdmitInput {
  /** The Better Auth provider id (`github`, `google`, an SSO id). */
  provider: string;
  /** The numeric GitHub user id (the account id), when the provider is GitHub. */
  githubUserId: number | null;
  /** The stored provider token, when there is one (lists the person's organisations). */
  accessToken: string | null;
  /** The deploy-time list, when the product has one. */
  allowedOrgIds?: number[];
}

/** The `account` row a Better Auth hook is handed. */
export interface GateAccount {
  providerId?: string;
  accountId?: string;
  accessToken?: string | null;
  userId?: string;
}

/** The slice of Better Auth's endpoint context these hooks read. */
export interface GateContext {
  path?: string;
  /** The route's parameters: the social callback's provider is `params.id`. */
  params?: { id?: unknown } | null;
  request?: { headers?: Headers } | null;
  headers?: Headers | null;
  /** The parsed request body (the token endpoint's `grant_type`, ...). */
  body?: Record<string, unknown> | null;
  context?: {
    adapter?: {
      findMany(input: {
        model: string;
        where: { field: string; value: string }[];
      }): Promise<unknown[]>;
    };
    internalAdapter?: {
      findUserById?: (
        id: string,
      ) => Promise<{ email?: string; emailVerified?: boolean } | null>;
    };
  } | null;
}

export interface AccessGateRefusal {
  /** Where it was caught: `account`, `session`, or the `/oauth2/...` path. */
  stage: string;
  reason: string;
  githubLogin: string | null;
  ip: string;
}

export interface AccessGateDeps {
  /** Is any admission rule in force? Off = nothing is looked up. */
  enabled: () => boolean;
  /** The decision. Throws an {@link AccessRefusal}-shaped error to refuse; returns to admit. */
  admit: (input: AdmitInput) => Promise<unknown>;
  /** The sentence a refused person reads (the product's words; never matched by code). */
  refusalMessage: string;
  /** The deploy-time organisation ids, handed to `admit`; default none. */
  allowedOrgIds?: () => number[];
  /**
   * Is this Better Auth account already tied to one of the product's accounts? Such a
   * login is never refused at the account's WRITE (the session check decides). Default:
   * unknown, so the write is judged like a stranger's.
   */
  isKnownAccount?: (
    account: GateAccount,
    ctx: GateContext | null | undefined,
  ) => Promise<boolean>;
  /** Does the person behind this OAuth refresh token still hold access? `null` = unknown. */
  refreshHasAccess?: (refreshToken: string) => Promise<boolean | null>;
  /** The numeric GitHub user id in an account id; default: the id when it is all digits. */
  githubUserIdFrom?: (accountId: string | null | undefined) => number | null;
  /** Recorded on every refusal. Failures here never change the answer. */
  onRefused?: (refusal: AccessGateRefusal) => Promise<void> | void;
  /** The client's address for the record; default `cf-connecting-ip`, else `unknown`. */
  clientIp?: (ctx: GateContext | null | undefined) => string;
}

function defaultGithubUserIdFrom(
  accountId: string | null | undefined,
): number | null {
  if (typeof accountId !== "string" || !/^\d{1,18}$/.test(accountId))
    return null;
  const n = Number(accountId);
  return Number.isSafeInteger(n) ? n : null;
}

function clientIp(ctx: GateContext | null | undefined): string {
  const h = ctx?.request?.headers ?? ctx?.headers;
  return h?.get("cf-connecting-ip")?.trim() || "unknown";
}

/**
 * Better Auth's REAL `APIError`, 403 with `body.code`. Both consumers key off it: the
 * OAuth callback turns `body.code` into `<errorURL>?error=<code>`, and the router answers
 * any other endpoint with the 403 JSON. A look-alike would only pass the callback's
 * duck-typed check, so the class is loaded (ESM-only, hence lazily) rather than imitated.
 */
async function toApiError(
  err: unknown,
  stage: "account" | "other" = "other",
): Promise<unknown> {
  if (!(err instanceof AccessGateRefusedError)) return err;
  const { APIError } = await import("better-auth/api");
  return new APIError("FORBIDDEN", {
    code: ORG_REFUSAL_CODE,
    // At the account's WRITE the OAuth callback does not read `body.code`: it redirects
    // to `<errorURL>?error=<message with spaces as underscores>`. The message is therefore
    // the machine code itself, so the login URL carries the same value for a first-time
    // stranger as for a person whose Better Auth user already exists.
    message: stage === "account" ? ORG_REFUSAL_CODE : err.message,
    reason: err.reason,
  });
}

/**
 * The social provider a session creation belongs to: the callback is `/callback/:id`
 * (`ctx.path` is the route TEMPLATE; the provider is `params.id`), enterprise SSO's lives
 * under `/sso/`. `null` = not attributable (the account touched last decides).
 */
function providerOfPath(ctx: GateContext | null | undefined): {
  social: string | null;
  sso: boolean;
} {
  const path = ctx?.path;
  if (!path) return { social: null, sso: false };
  if (path.startsWith("/sso/")) return { social: null, sso: true };
  if (/^\/callback\//.test(path) && typeof ctx?.params?.id === "string")
    return { social: ctx.params.id, sso: false };
  return { social: null, sso: false };
}

async function refuse(
  err: AccessRefusal,
  ctx: GateContext | null | undefined,
  stage: string,
  deps: AccessGateDeps,
): Promise<never> {
  try {
    await deps.onRefused?.({
      stage,
      reason: err.reason,
      githubLogin: err.githubLogin,
      ip: (deps.clientIp ?? clientIp)(ctx),
    });
  } catch {
    // Recording must never turn a refusal into an admission.
  }
  throw new AccessGateRefusedError(
    err.reason,
    err.githubLogin,
    deps.refusalMessage,
  );
}

interface AccountRow {
  providerId?: unknown;
  accountId?: unknown;
  accessToken?: unknown;
  updatedAt?: unknown;
}

/**
 * Admit or refuse a Better Auth user, from the token its account row holds. Throws
 * {@link AccessGateRefusedError} (the hooks convert it); returns when the gate is off or
 * the person is admitted.
 */
export async function enforceAccessGate(
  userId: string,
  ctx: GateContext | null | undefined,
  stage: string,
  deps: AccessGateDeps,
): Promise<void> {
  if (!deps.enabled()) return;
  const allowedOrgIds = deps.allowedOrgIds?.();
  const githubUserIdFrom = deps.githubUserIdFrom ?? defaultGithubUserIdFrom;
  const { social, sso } = providerOfPath(ctx);
  try {
    if (sso) {
      // Not GitHub: the product's admission says what it makes of another provider.
      await deps.admit({
        provider: "sso",
        githubUserId: null,
        accessToken: null,
        allowedOrgIds,
      });
      return;
    }
    let rows: AccountRow[] = [];
    try {
      rows = ((await ctx?.context?.adapter?.findMany({
        model: "account",
        where: [{ field: "userId", value: userId }],
      })) ?? []) as AccountRow[];
    } catch (err) {
      // Fail closed: without the account there is nothing to verify, and leaving that to the
      // product's `admit` would make a database error an admission wherever `admit` lets a
      // person with no token through.
      console.warn(
        "[access-gate] could not read the account:",
        err instanceof Error ? err.message : err,
      );
      throw Object.assign(new Error("the account could not be read"), {
        reason: "unverifiable",
        githubLogin: null,
      });
    }
    const candidates = social
      ? rows.filter((a) => a.providerId === social)
      : rows;
    // The account touched most recently is the one this login just used (Better Auth
    // rewrites its tokens on every social sign-in).
    candidates.sort(
      (a, b) =>
        new Date(String(b.updatedAt ?? 0)).getTime() -
        new Date(String(a.updatedAt ?? 0)).getTime(),
    );
    const acct = candidates[0];
    const provider =
      typeof acct?.providerId === "string"
        ? acct.providerId
        : (social ?? "unknown");
    await deps.admit({
      provider,
      githubUserId:
        provider === "github"
          ? githubUserIdFrom(
              typeof acct?.accountId === "string" ? acct.accountId : null,
            )
          : null,
      accessToken:
        typeof acct?.accessToken === "string" ? acct.accessToken : null,
      allowedOrgIds,
    });
  } catch (err) {
    if (!isAccessRefusal(err)) throw err;
    await refuse(err, ctx, stage, deps);
  }
}

/**
 * `databaseHooks.account.create.before`: a person the product does not admit is refused
 * AT THE WRITE of their account, before Better Auth stores their provider token or issues
 * a session; with `transaction: true` on the adapter the new user row rolls back too. A
 * login the product already knows is never refused here (the session hook re-evaluates).
 */
export function accessGateAccountCreateBefore(deps: AccessGateDeps) {
  return async (
    account: GateAccount,
    ctx: GateContext | null | undefined,
  ): Promise<void> => {
    if (!deps.enabled()) return;
    try {
      if (await (deps.isKnownAccount ?? (async () => false))(account, ctx))
        return;
      const provider = account.providerId ?? "unknown";
      const githubUserIdFrom = deps.githubUserIdFrom ?? defaultGithubUserIdFrom;
      try {
        await deps.admit({
          provider,
          githubUserId:
            provider === "github" ? githubUserIdFrom(account.accountId) : null,
          accessToken: account.accessToken ?? null,
          allowedOrgIds: deps.allowedOrgIds?.(),
        });
      } catch (err) {
        if (!isAccessRefusal(err)) throw err;
        await refuse(err, ctx, "account", deps);
      }
    } catch (err) {
      throw await toApiError(err, "account");
    }
  };
}

/** `databaseHooks.session.create.before`: an outsider gets no session. */
export function accessGateSessionCreateBefore(deps: AccessGateDeps) {
  return async (
    session: { userId?: unknown },
    ctx: GateContext | null | undefined,
  ): Promise<void> => {
    if (!deps.enabled()) return;
    try {
      // No user id = nothing to look up = nothing to admit.
      if (typeof session?.userId !== "string")
        throw new AccessGateRefusedError(
          "unverifiable",
          null,
          deps.refusalMessage,
        );
      await enforceAccessGate(session.userId, ctx, "session", deps);
    } catch (err) {
      throw await toApiError(err);
    }
  };
}

/**
 * The `/oauth2/*` endpoints that do NOT act on the caller's session (they authenticate the
 * CLIENT, a token or a signed hint): they stay open. Everything else under `/oauth2/` is
 * gated, so a NEW endpoint of the plugin is gated until someone decides otherwise.
 */
export const OAUTH_SESSIONLESS_PATHS: ReadonlySet<string> = new Set([
  "/oauth2/token",
  "/oauth2/introspect",
  "/oauth2/revoke",
  "/oauth2/userinfo",
  "/oauth2/public-client",
  "/oauth2/public-client-prelogin",
  "/oauth2/end-session",
]);

export function isGatedOAuthPath(path: string | undefined): boolean {
  return (
    !!path && path.startsWith("/oauth2/") && !OAUTH_SESSIONLESS_PATHS.has(path)
  );
}

/** The before-hook body: refuse a signed-in outsider on a gated endpoint. */
export function accessGateOAuthHook(deps: AccessGateDeps) {
  return async (ctx: GateContext): Promise<void> => {
    if (!deps.enabled()) return;
    const { getSessionFromCtx } = await import("better-auth/api");
    const session = await getSessionFromCtx(ctx as never).catch(() => null);
    // No session: the endpoint sends the person to sign in (and sign-in is gated).
    const userId = session?.user?.id;
    if (!userId) return;
    try {
      // The attribution of THIS request is the oauth endpoint, not a callback.
      await enforceAccessGate(
        userId,
        { ...ctx, path: undefined },
        ctx.path ?? "",
        deps,
      );
    } catch (err) {
      throw await toApiError(err);
    }
  };
}

/**
 * The REFRESH grant at `/oauth2/token`, sessionless and so outside the hook above: a
 * person whose access was withdrawn must not keep minting access tokens from a refresh
 * token they hold. Answers an OAuth `access_denied` carrying `code: access_required`. A
 * refresh token that resolves to nobody (or an unknown verdict) is left to the endpoint.
 */
export function accessGateTokenHook(deps: AccessGateDeps) {
  return async (ctx: GateContext): Promise<void> => {
    if (!deps.enabled() || !deps.refreshHasAccess) return;
    const body = ctx.body ?? {};
    const refreshToken = body.refresh_token;
    if (body.grant_type !== "refresh_token" || typeof refreshToken !== "string")
      return;
    if ((await deps.refreshHasAccess(refreshToken)) !== false) return;
    try {
      await deps.onRefused?.({
        stage: "/oauth2/token",
        reason: "no_grant",
        githubLogin: null,
        ip: (deps.clientIp ?? clientIp)(ctx),
      });
    } catch {
      // Recording must never turn a refusal into an admission.
    }
    const { APIError } = await import("better-auth/api");
    throw new APIError("FORBIDDEN", {
      error: "access_denied",
      error_description: deps.refusalMessage,
      code: ACCESS_REFUSAL_CODE,
      message: deps.refusalMessage,
    });
  };
}

/** The plugin: layer 3 (and the refresh grant). Layers 1 and 2 are database hooks (`createAuth` wires them). */
export const accessGate = (deps: AccessGateDeps): BetterAuthPlugin => ({
  id: "access-gate",
  hooks: {
    before: [
      {
        matcher: (ctx) => isGatedOAuthPath(ctx.path),
        handler: accessGateOAuthHook(deps) as never,
      },
      {
        matcher: (ctx) => ctx.path === "/oauth2/token",
        handler: accessGateTokenHook(deps) as never,
      },
    ],
  },
});
