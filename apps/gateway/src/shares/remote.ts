// A channel of another company's HQ, used here as a board of its own. This is the side that reads it; the side that owns
// the channel is src/shares/routes.ts.
//
//   POST   /b                     {link, team?}: a manager of this HQ accepts a link and says who here sees the channel
//   DELETE /b/<board>/x/remote    the person who accepted it gives it back
//
// The registry lists such a board beside the ones made here (src/board/registry.ts), so the list of boards and the rule of
// a GitHub team hold for it as they are. Its content stays at the other HQ: every call goes there as the person who makes
// it, with the key the link was traded for. That key never reaches a client, and this HQ's own tokens never leave it.
// An agent reads there and writes nothing: it knows code the other company must not learn of, so a person posts.
import { githubSettings } from "../auth/settings.ts";
import { registryOf } from "../board/call.ts";
import type { RemoteBoard } from "../board/registry.ts";
import type { Caller } from "../board/routes.ts";
import type { Env } from "../shared/env.ts";
import {
  BOARD_BODY_MAX_BYTES,
  boundedBody,
  readBounded,
} from "../shared/body.ts";
import { envelope, json, noContent, Refused } from "../shared/http.ts";
import { at, parseJson, string } from "../shared/json.ts";
import { CHANNEL_NAME, parseManagers } from "../shared/names.ts";
import { plainText } from "../shared/text.ts";
import { SHARE_LOGIN_HEADER } from "./routes.ts";

const ACCEPT_TIMEOUT_MS = 10_000;
const ANSWER_MAX_BYTES = 16 * 1024;
const HQ_NAME_MAX = 60;
/** What of a client's request goes on to the other HQ, and what of its answer comes back. */
const SENT: readonly string[] = [
  "accept",
  "content-type",
  "last-event-id",
  "idempotency-key",
];
const RETURNED: readonly string[] = [
  "content-type",
  "content-disposition",
  "cache-control",
];

const isLoopback = ({ hostname }: URL): boolean =>
  hostname === "127.0.0.1" || hostname === "localhost";

/** `https://<their gateway>/share#<secret>`. A link over plain http is taken only on one machine, as in the tests. */
function readLink(
  link: string,
  here: string,
): { readonly origin: string; readonly secret: string } {
  const url = URL.parse(link.trim());
  const secret = url?.hash.slice(1) ?? "";
  const ours = new URL(here);
  if (
    !url ||
    url.pathname !== "/share" ||
    !/^hqs_[A-Za-z0-9_-]{43}$/.test(secret) ||
    !(url.protocol === "https:" || (isLoopback(url) && isLoopback(ours)))
  )
    throw new Refused(
      400,
      "invalid_link",
      "paste the whole link the other company sent you",
    );
  if (url.origin === ours.origin)
    throw new Refused(
      400,
      "own_link",
      "this link is from this HQ: send it to the other company",
    );
  return { origin: url.origin, secret };
}

/** One call to another HQ, which is never followed elsewhere. Null when it does not answer. */
const ask = (
  origin: string,
  path: string,
  secret: string,
  init: RequestInit,
): Promise<Response | null> =>
  fetch(`${origin}${path}`, {
    ...init,
    redirect: "manual",
    headers: {
      ...Object.fromEntries(new Headers(init.headers)),
      authorization: `Bearer ${secret}`,
    },
  }).catch(() => null);

const silent = (hq: string): Refused =>
  new Refused(503, "hq_unreachable", `${hq} does not answer at the moment`);

/** `POST /b {link}`, for a person `outsideTeam` has let choose the team. */
export async function acceptShare(
  env: Env,
  caller: Caller,
  origin: string,
  { link, team }: { readonly link: string; readonly team: string | null },
): Promise<Response> {
  const login = caller.login.toLowerCase();
  const managers = parseManagers(env.GATEWAY_DEFAULT_MANAGERS).logins;
  if (githubSettings(env).mode === "github" && !managers.includes(login))
    throw new Refused(
      403,
      "not_allowed",
      managers.length
        ? `only a manager of this HQ adds a channel of another company: ask ${managers.join(", ")}`
        : "nobody manages this HQ yet: name logins in `gateway.defaultManagers` of its host spec",
    );
  const { origin: theirs, secret } = readLink(link, origin);
  const { hostname } = new URL(theirs);
  const answer = await ask(theirs, "/shares/v1/accept", secret, {
    method: "POST",
    signal: AbortSignal.timeout(ACCEPT_TIMEOUT_MS),
  });
  if (!answer) throw silent(hostname);
  const bytes = await readBounded(answer.body, ANSWER_MAX_BYTES).catch(
    () => null,
  );
  const body = bytes ? parseJson(new TextDecoder().decode(bytes)) : null;
  if (answer.status === 410)
    throw new Refused(
      410,
      "link_used",
      "this link was used, stopped or is older than 7 days: ask for a new one",
    );
  const key = string(at(body, "key"));
  const channel = string(at(body, "channel"));
  if (!answer.ok || !key || !CHANNEL_NAME.test(channel))
    throw new Refused(
      502,
      "not_an_hq",
      `${hostname} did not answer as an HQ does`,
    );
  const board = await registryOf(env).addRemote(
    {
      origin: theirs,
      key,
      hq: plainText(string(at(body, "hq"))).slice(0, HQ_NAME_MAX) || hostname,
      channel,
      write: at(body, "write") === true,
    },
    { creator: login, team },
    origin,
  );
  return json({ board }, 201);
}

/** Any call to a board that is another HQ's channel, for a caller the board's team has let in. */
export async function remoteBoard(
  env: Env,
  request: Request,
  url: URL,
  {
    caller,
    board,
    remote,
    rest,
  }: {
    readonly caller: Caller | null;
    readonly board: string;
    readonly remote: RemoteBoard;
    readonly rest: string;
  },
): Promise<Response> {
  if (!caller)
    throw new Refused(401, "unauthorized", "sign in with `hq login`");
  if (caller.guest || caller.frontend)
    throw new Refused(403, "person_only", "this is for the people of this HQ");
  const { method } = request;
  const reads = method === "GET" || method === "HEAD";
  if (caller.label && !reads)
    throw new Refused(
      403,
      "person_only",
      "agents do not write in a channel of another company: a person posts there",
    );
  if (rest === "/x/remote" && method === "DELETE") {
    if ((await registryOf(env).addedBy(board)) !== caller.login.toLowerCase())
      throw new Refused(
        403,
        "not_maker",
        "only the person who added this channel removes it",
      );
    await registryOf(env).removeRemote(board, remote.key);
    // Told, so the key is worth nothing there either. One that does not answer keeps a key nobody holds.
    const told = await ask(remote.origin, "/shares/v1", remote.key, {
      method: "DELETE",
      signal: AbortSignal.timeout(ACCEPT_TIMEOUT_MS),
    });
    await told?.body?.cancel();
    return noContent();
  }
  if (/^\/x(\/|$)/.test(rest))
    throw new Refused(
      404,
      "not_found",
      "a channel of another company has no settings here",
    );
  const bounded = reads
    ? request
    : await boundedBody(request, BOARD_BODY_MAX_BYTES);
  if (!bounded)
    throw new Refused(413, "too_large", "that is too large to send");
  const headers = new Headers({
    [SHARE_LOGIN_HEADER]: caller.login.toLowerCase(),
  });
  for (const name of SENT) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const answer = await ask(
    remote.origin,
    `/shares/v1/b${rest}${url.search}`,
    remote.key,
    {
      method,
      headers,
      signal: request.signal,
      ...(reads ? {} : { body: bounded.body }),
    },
  );
  if (!answer) throw silent(remote.hq);
  // The other HQ stopped it: it leaves the list here too.
  if (answer.status === 410) {
    await answer.body?.cancel();
    await registryOf(env).removeRemote(board, remote.key);
    throw new Refused(
      404,
      "share_ended",
      `${remote.hq} does not share this channel any more`,
    );
  }
  // Its 401 would read as the end of the person's own sign-in here.
  if (answer.status === 401 || (answer.status >= 300 && answer.status < 400)) {
    await answer.body?.cancel();
    return envelope(
      502,
      "not_an_hq",
      `${remote.hq} did not answer as an HQ does`,
    );
  }
  // Somebody else's bytes, at this HQ's own address: a browser shows them as data and runs nothing of them.
  const back = new Headers({
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
  });
  for (const name of RETURNED) {
    const value = answer.headers.get(name);
    if (value) back.set(name, value);
  }
  return new Response(answer.body, { status: answer.status, headers: back });
}
