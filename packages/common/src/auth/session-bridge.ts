/**
 * THE SESSION BRIDGE: Better Auth signs a person in; the product's own credential is an
 * opaque token minted right after and kept as a hash. This is the ONE place a login turns
 * into a session, whatever the login provider: the token store is the product's (a users
 * table, a Durable Object), passed in.
 */
import { generateToken, hashToken } from "./token.js";

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/** Where a product keeps the hash of the session it minted. */
export interface SessionTokenStore {
  /** Record the new session: the hash and when it expires (the token itself is never stored). */
  save(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /** The previous session's hash is no longer good: evict it from any cache. Failures are ignored. */
  onReplaced?(previousHash: string): Promise<void> | void;
}

export interface SessionBridgeOptions {
  store: SessionTokenStore;
  /** How long a session lives. Default 30 days. */
  ttlMs?: number;
  /** A prefix on the token (`cbt_`), so a token's kind is visible. Default none. */
  prefix?: string;
  /** Random bytes per token. Default 32. */
  bytes?: number;
  now?: () => number;
}

export interface SessionBridge {
  /** Mint a fresh token for `user`, evicting its previous session first; returns the token. */
  establish(user: {
    id: string;
    authTokenHash?: string | null;
  }): Promise<string>;
  readonly ttlMs: number;
}

export function createSessionBridge(opts: SessionBridgeOptions): SessionBridge {
  const ttlMs = opts.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const now = opts.now ?? Date.now;
  return {
    ttlMs,
    async establish(user) {
      const token = generateToken(opts.bytes ?? 32, opts.prefix ?? "");
      await opts.store.save(
        user.id,
        await hashToken(token),
        new Date(now() + ttlMs),
      );
      // Evict AFTER the new token is saved: a request that carries the old token in between
      // would otherwise put the superseded hash back in the cache that was just emptied.
      if (user.authTokenHash) {
        try {
          await opts.store.onReplaced?.(user.authTokenHash);
        } catch {
          /* a cache that cannot be evicted expires on its own */
        }
      }
      return token;
    },
  };
}

/** Providers whose Better Auth id is also the canonical `provider` value of an identity. */
export const SOCIAL_PROVIDERS: ReadonlySet<string> = new Set([
  "google",
  "github",
]);

/**
 * The canonical identity-provider slug for a Better Auth account's `providerId`: the
 * social provider id itself, else `sso:<providerId>` (an enterprise IdP). ONE mapping,
 * shared by the bridge that writes identities and whatever reads them back.
 */
export function loginProviderSlug(
  rawProviderId: string,
  social: ReadonlySet<string> = SOCIAL_PROVIDERS,
): string {
  return social.has(rawProviderId) ? rawProviderId : `sso:${rawProviderId}`;
}
