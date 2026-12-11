import type { FetchLike } from "./ingress/cloudflare-tunnel.js";

/**
 * The Cloudflare account a token belongs to, when it belongs to exactly one:
 * what `init host` asks for as 32 hex digits, read from the token itself. A
 * token that sees several accounts, none, or is refused answers `undefined`
 * and the caller keeps asking for `--account`. Only the id and name of the
 * account are read; the token is sent to Cloudflare and nowhere else.
 * (The names a shell holds the token under are this seam's, with the rest of
 * the vendor's credential names.)
 */
export async function edgeAccountFromEnv(
  env: NodeJS.ProcessEnv,
  fetch: FetchLike,
): Promise<{ id: string; name: string } | undefined> {
  const token = env.CLOUDFLARE_API_TOKEN || env.CF_API_TOKEN;
  if (!token) return undefined;
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/accounts", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return undefined;
    const body = JSON.parse(await res.text()) as {
      result?: { id?: unknown; name?: unknown }[];
    };
    const rows = body.result ?? [];
    const only = rows.length === 1 ? rows[0]! : undefined;
    return only && typeof only.id === "string" && /^[0-9a-f]{32}$/.test(only.id)
      ? { id: only.id, name: typeof only.name === "string" ? only.name : "" }
      : undefined;
  } catch {
    return undefined;
  }
}
