/**
 * GITHUB'S OWN REASON FOR A FAILED SIGN-IN.
 *
 * When GitHub refuses the code exchange, Better Auth logs GitHub's answer and redirects
 * with one fixed code, `invalid_code`, whatever GitHub said. A code used up or expired
 * (`bad_verification_code`), a client secret that no longer matches
 * (`incorrect_client_credentials`) and a return address that differs
 * (`redirect_uri_mismatch`) all look the same on the login screen.
 *
 * This keeps GitHub's error code next to the failed attempt so the redirect can carry it
 * as `reason`: `instrumentGithubExchange(auth)` wraps the provider's exchange (the request
 * is the library's own; only the failure is recorded), and `withReason` adds it to the
 * `invalid_code` redirect (a product's HTTP layer calls `takeReason` on the callback).
 * Only GitHub's short error CODE travels; attempts are matched by the one-time code and
 * kept for a minute at most.
 */
import type { OAuth2Tokens } from "better-auth/oauth2";

export const GITHUB_TOKEN_ENDPOINT =
  "https://github.com/login/oauth/access_token";

const REASON_TTL_MS = 60_000;
const MAX_REASONS = 1_000;
const reasons = new Map<string, { reason: string; at: number }>();

/** GitHub's error code, reduced to something safe to put in a URL and show. */
export function githubReason(body: unknown, status?: number): string {
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === "string" && /^[a-z_]{1,64}$/.test(error)) return error;
  return status ? `http_${status}` : "unknown";
}

export function recordReason(
  code: string,
  reason: string,
  now = Date.now(),
): void {
  for (const [key, entry] of reasons) {
    if (now - entry.at > REASON_TTL_MS || reasons.size >= MAX_REASONS)
      reasons.delete(key);
    else break;
  }
  reasons.set(code, { reason, at: now });
}

/** The recorded reason for this code, once: it is removed as it is read. */
export function takeReason(code: string, now = Date.now()): string | null {
  const entry = reasons.get(code);
  if (!entry) return null;
  reasons.delete(code);
  return now - entry.at > REASON_TTL_MS ? null : entry.reason;
}

type ExchangeInput = {
  code: string;
  codeVerifier?: string;
  redirectURI: string;
};
type ProviderLike = {
  id: string;
  validateAuthorizationCode: (
    input: ExchangeInput & Record<string, unknown>,
  ) => Promise<OAuth2Tokens | null>;
};
type ProviderOptions = {
  clientId: string | string[];
  clientSecret?: string;
  redirectURI?: string;
};

/** The library's own request builder and token parser (`better-auth/oauth2`, ESM-only: loaded where the handler is mounted). */
export interface ExchangeHelpers {
  createAuthorizationCodeRequest: (input: {
    code: string;
    codeVerifier?: string;
    redirectURI: string;
    options: never;
  }) => { body: URLSearchParams; headers: Record<string, string> };
  getOAuth2Tokens: (data: Record<string, unknown>) => OAuth2Tokens;
}

/** The GitHub token exchange as Better Auth makes it, recording GitHub's error code on a refusal; null like the library's own. */
export function githubExchange(
  options: ProviderOptions,
  helpers: ExchangeHelpers,
  fetchImpl: typeof fetch = fetch,
) {
  const { createAuthorizationCodeRequest, getOAuth2Tokens } = helpers;
  return async ({
    code,
    codeVerifier,
    redirectURI,
  }: ExchangeInput): Promise<OAuth2Tokens | null> => {
    const { body, headers } = createAuthorizationCodeRequest({
      code,
      codeVerifier,
      redirectURI,
      options: options as never,
    });
    let res: Response;
    try {
      res = await fetchImpl(GITHUB_TOKEN_ENDPOINT, {
        method: "POST",
        body,
        headers,
        redirect: "manual",
      });
    } catch {
      recordReason(code, "network_error");
      console.error("[auth] GitHub token exchange failed: network error");
      return null;
    }
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!res.ok || !data || "error" in data) {
      const reason = githubReason(data, res.ok ? undefined : res.status);
      recordReason(code, reason);
      console.error(`[auth] GitHub token exchange failed: ${reason}`);
      return null;
    }
    return getOAuth2Tokens(data);
  };
}

/** Swap the GitHub provider's exchange for the recording one, once at mount. Without a GitHub provider it does nothing. */
export async function instrumentGithubExchange(
  auth: {
    $context: Promise<unknown>;
    options: { socialProviders?: Record<string, unknown> };
  },
  loadHelpers: () => Promise<ExchangeHelpers> = async () =>
    (await import("better-auth/oauth2")) as unknown as ExchangeHelpers,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const ctx = (await auth.$context) as { socialProviders?: unknown[] };
  const options = auth.options.socialProviders?.github as
    | ProviderOptions
    | undefined;
  const provider = (ctx.socialProviders ?? []).find(
    (p): p is ProviderLike =>
      !!p && typeof p === "object" && (p as ProviderLike).id === "github",
  );
  if (!provider || !options) return false;
  provider.validateAuthorizationCode = githubExchange(
    options,
    await loadHelpers(),
    fetchImpl,
  );
  return true;
}

/** `?error=invalid_code` -> `?error=invalid_code&reason=<GitHub's error>`; any other location is returned as given. */
export function withReason(location: string, reason: string): string {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return location;
  }
  if (url.searchParams.get("error") !== "invalid_code") return location;
  url.searchParams.set("reason", reason);
  return url.toString();
}
