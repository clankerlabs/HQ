/**
 * A fake of the slice of the Cloudflare API the `infra` verbs that ask it use:
 * the accounts a token opens, an R2 bucket's object listing (paged by a
 * cursor) and an object delete. It records every call; tests never touch the
 * network.
 */
export interface FakeObject {
  key: string;
  last_modified: string;
}

export interface FakeCall {
  url: string;
  method: string;
  authorization?: string;
}

export function cloudflareFake(o: {
  /** The accounts the token opens (`GET /accounts`); `403` makes the listing refuse. */
  accounts: string[] | 403;
  /** Objects per account's state bucket. */
  buckets: Record<string, FakeObject[]>;
  /** A page size, to exercise the cursor. */
  pageSize?: number;
  /** An account whose bucket answers 403 to this token. */
  forbidden?: string[];
}): { fetch: typeof fetch; calls: FakeCall[]; deleted: string[] } {
  const calls: FakeCall[] = [];
  const deleted: string[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const f = (async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const method = init.method ?? "GET";
    calls.push({
      url,
      method,
      ...(headers.authorization
        ? { authorization: headers.authorization }
        : {}),
    });
    const u = new URL(url);
    if (u.pathname === "/client/v4/accounts") {
      if (o.accounts === 403)
        return json(403, { errors: [{ code: 9109, message: "denied" }] });
      return json(200, { result: o.accounts.map((id) => ({ id })) });
    }
    const m =
      /^\/client\/v4\/accounts\/([0-9a-f]{32})\/r2\/buckets\/sst-state\/objects(?:\/(.+))?$/.exec(
        u.pathname,
      );
    if (!m) return json(404, { errors: [{ message: "no route" }] });
    const account = m[1]!;
    if (o.forbidden?.includes(account))
      return json(403, {
        errors: [{ code: 10000, message: "Authentication error" }],
      });
    if (m[2] !== undefined) {
      if (method === "DELETE") {
        deleted.push(decodeURIComponent(m[2]));
        return json(200, { success: true });
      }
      return json(404, { errors: [] });
    }
    const prefix = u.searchParams.get("prefix") ?? "";
    const all = (o.buckets[account] ?? []).filter((x) =>
      x.key.startsWith(prefix),
    );
    const size = o.pageSize ?? 1000;
    const at = Number(u.searchParams.get("cursor") ?? "0");
    const page = all.slice(at, at + size);
    const more = at + size < all.length;
    return json(200, {
      result: page,
      result_info: {
        is_truncated: more,
        ...(more ? { cursor: String(at + size) } : {}),
      },
    });
  }) as unknown as typeof fetch;
  return { fetch: f, calls, deleted };
}
