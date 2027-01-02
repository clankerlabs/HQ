// One channel of a board here, shared with another company's HQ. This is the side that owns the channel; the side that
// reads it is src/shares/remote.ts.
//
//   GET    /b/<board>/x/shares         the channels of this board that are shared, for anyone who reads it
//   POST   /b/<board>/x/shares         {channel, partner, write}: whoever manages the channel makes a link, used once
//   DELETE /b/<board>/x/shares/<id>    whoever manages the channel stops it
//
//   GET    /share                      where the link leads in a browser: what to do with it
//   POST   /shares/v1/accept           the other HQ, with the link's secret: the key that opens the channel from now on
//   DELETE /shares/v1                  the other HQ gives the channel back
//   *      /shares/v1/b/...            one of its people on the board: the board's own protocol, kept to the one channel
//
// Nothing is copied to the other HQ, so stopping ends everything at once. Its person is `gateway:peer:<company>:<login>`,
// never a login of this gateway, and the company's name is the one the person who shared the channel wrote: an HQ cannot
// choose what it is called here. Which of its people may use the channel is that HQ's own decision; what they may do is the
// ceiling of the share, and under it the grants of the board as they are for everyone.
import { authStore } from "../auth/client.ts";
import { githubSettings, publicOrigin } from "../auth/settings.ts";
import {
  boardsAvailable,
  callBoard,
  forwardToBoard,
  registryOf,
} from "../board/call.ts";
import {
  type BoardCaller,
  CAN_HEADER,
  PROFILE_HEADER,
} from "../board/caller.ts";
import type { Env } from "../shared/env.ts";
import {
  bearer,
  canonicalPath,
  envelope,
  json,
  noContent,
  Refused,
  text,
} from "../shared/http.ts";
import { at, list, readJson, readObject, string } from "../shared/json.ts";
import { CHANNEL_NAME, LOGIN_RE } from "../shared/names.ts";
import { hasControls } from "../shared/text.ts";
import type { Share } from "./store.ts";

/** Who of the other HQ is calling: a login there, which its HQ vouches for. */
export const SHARE_LOGIN_HEADER = "x-share-login";
const PARTNER_MAX = 40;

/** A company's name as its people carry it: `Beta GmbH` is `beta-gmbh`. Empty when it holds no letter or digit. */
const peerOf = (partner: string): string =>
  partner
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 32)
    .replace(/^-+|-+$/g, "");

/** How this HQ is called on the other side: its organisation on GitHub, else its address. */
const nameOfThisHq = (env: Env, origin: string): string =>
  githubSettings(env).orgs[0] ?? new URL(origin).hostname;

const viaOf = ({ channel, peer, write }: Share) => ({
  peer,
  can: `${channel}=${write ? "read,post,react,label" : "read,react"}`,
});

/** What `caller` may do in a channel, as the board says it now. */
async function permissionsIn(
  env: Env,
  caller: BoardCaller,
  board: string,
  channel: string,
): Promise<readonly unknown[]> {
  const answer = await callBoard(
    env,
    caller,
    board,
    "GET",
    `/grants/explain?channel=${encodeURIComponent(channel)}`,
  );
  if (answer.ok) return list(at(await readJson(answer), "can"));
  await answer.body?.cancel();
  return [];
}

async function assertManages(
  env: Env,
  caller: BoardCaller,
  board: string,
  channel: string,
): Promise<void> {
  if (!(await permissionsIn(env, caller, board, channel)).includes("manage"))
    throw new Refused(
      403,
      "not_allowed",
      "only someone who manages this channel may share it",
    );
}

async function share(
  env: Env,
  origin: string,
  caller: BoardCaller,
  board: string,
  body: unknown,
): Promise<Response> {
  const channel = string(at(body, "channel"));
  const partner = string(at(body, "partner")).trim();
  const peer = peerOf(partner);
  if (!CHANNEL_NAME.test(channel) || channel.startsWith("agents/"))
    throw new Refused(400, "invalid_channel", "share a channel of this board");
  if (!peer || partner.length > PARTNER_MAX || hasControls(partner))
    throw new Refused(
      400,
      "invalid_partner",
      `say the other company's name, at most ${PARTNER_MAX} characters`,
    );
  await assertManages(env, caller, board, channel);
  const asked = {
    board,
    channel,
    partner,
    peer,
    write: at(body, "write") === true,
    createdBy: caller.login.toLowerCase(),
  };
  // Its people get what everyone here has in the channel, at most: a channel kept to some people would show them nothing.
  const theirs = await permissionsIn(
    env,
    {
      login: asked.createdBy,
      label: null,
      via: viaOf({ ...asked, id: "", state: "invited", expiresAt: 0 }),
    },
    board,
    channel,
  );
  if (!theirs.includes("read"))
    throw new Refused(
      409,
      "private_channel",
      "this channel is private: open it, or share another one",
    );
  if (asked.write && !theirs.includes("post"))
    throw new Refused(
      409,
      "read_only_channel",
      "only some people write in this channel: share it to read only",
    );
  const made = await authStore(env).shares.invite(asked);
  if (!made)
    throw new Refused(
      409,
      "already_shared",
      "this channel is shared already: one channel is for one company",
    );
  return json(
    { share: made.share, link: `${origin}/share#${made.secret}` },
    201,
  );
}

/** `/b/<board>/x/shares[/<id>]`. */
export async function boardShares(
  env: Env,
  request: Request,
  origin: string,
  {
    caller,
    board,
    id,
  }: {
    readonly caller: BoardCaller | null;
    readonly board: string;
    readonly id: string | null;
  },
): Promise<Response> {
  if (!caller)
    throw new Refused(401, "unauthorized", "sign in with `hq login`");
  if (caller.via || caller.frontend)
    throw new Refused(403, "person_only", "this is for the people of this HQ");
  if (!(await registryOf(env).has(board)))
    throw new Refused(404, "no_board", `there is no board named ${board} here`);
  const { shares } = authStore(env);
  const known = await shares.list(board);
  if (request.method === "GET" && id === null) return json({ shares: known });
  if (caller.label)
    throw new Refused(
      403,
      "person_only",
      "a channel is shared, and stopped, by a person",
    );
  if (request.method === "POST" && id === null)
    return share(env, origin, caller, board, await readObject(request));
  if (request.method !== "DELETE" || id === null)
    throw new Refused(
      405,
      "method_not_allowed",
      "GET lists the shared channels, POST {channel, partner, write} shares one, DELETE .../<id> stops it",
    );
  const found = known.find((s) => s.id === id);
  if (!found)
    throw new Refused(404, "no_share", "this channel is not shared any more");
  await assertManages(env, caller, board, found.channel);
  await shares.stop(board, id);
  return noContent();
}

/** The channels of a board an agent may not write in: what another company reads is written by a person. */
export async function sharedChannels(
  env: Env,
  board: string,
): Promise<readonly string[]> {
  return (await authStore(env).shares.list(board)).map((s) => s.channel);
}

// ---- the other HQ's side of the wire ----

/** What a person of another HQ changes: messages, tasks and files. Who may do what, and what runs by itself, is ours. */
const WRITES = /^\/(messages|tasks|attachments)(\/|$)/;

/** A path that could be read as another once decoded is refused, not guessed at. */
function ambiguous(path: string): boolean {
  if (/%2f|%5c|%2e|\\/i.test(path) || hasControls(path)) return true;
  return path.split("/").some((part) => part === "." || part === "..");
}

const ended = (): Response =>
  envelope(410, "share_ended", "this channel is not shared any more");

/** A feed that stays open ends with the share: nothing that is posted after it goes out. */
const whileShared = (
  body: ReadableStream<Uint8Array>,
  still: () => Promise<boolean>,
): ReadableStream<Uint8Array> =>
  body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        if (await still()) controller.enqueue(chunk);
        else controller.terminate();
      },
    }),
  );

async function theirPerson(
  env: Env,
  request: Request,
  url: URL,
  key: string,
  rest: string,
): Promise<Response> {
  const { shares } = authStore(env);
  const found = await shares.opened(key);
  if (!found) return ended();
  const login = request.headers.get(SHARE_LOGIN_HEADER) ?? "";
  if (!LOGIN_RE.test(login))
    return envelope(400, "invalid_login", "say who is calling");
  const reads = request.method === "GET" || request.method === "HEAD";
  if (
    ambiguous(rest) ||
    /^\/x(\/|$)/.test(rest) ||
    !(reads || WRITES.test(rest))
  )
    return envelope(
      403,
      "not_shared",
      "another HQ reads and writes in the channel, and nothing else",
    );
  const inner = new URL(url);
  inner.pathname = `/b/${found.board}${rest}`;
  const forwarded = new Request(request, {
    headers: new Headers(request.headers),
  });
  for (const name of [PROFILE_HEADER, CAN_HEADER, SHARE_LOGIN_HEADER])
    forwarded.headers.delete(name);
  const answer = await forwardToBoard(
    env,
    forwarded,
    inner,
    { login: login.toLowerCase(), label: null, via: viaOf(found) },
    found.board,
  );
  const still = async () => !!(await shares.opened(key));
  // Asked again after a read that may have waited for news.
  if (!(await still())) {
    await answer.body?.cancel();
    return ended();
  }
  const feed = answer.headers
    .get("content-type")
    ?.includes("text/event-stream");
  return feed && answer.body
    ? new Response(whileShared(answer.body, still), answer)
    : answer;
}

const SHARE_PAGE = `This link shares one channel with your HQ.

Copy the whole address of this page. In your own HQ open You, tap the name of your space, choose "Add a channel with a link" and paste it there.
It works once, for 7 days.
`;

/** `/share` and `/shares/v1/...`, or null for any other path. */
export async function shareRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const path = canonicalPath(url.pathname);
  if (path === "/share") return text(SHARE_PAGE);
  if (path !== "/shares/v1" && !path.startsWith("/shares/v1/")) return null;
  if (!boardsAvailable(env))
    return envelope(501, "board_unavailable", "this server runs no boards");
  const secret = bearer(request);
  if (!secret) return ended();
  const { shares } = authStore(env);
  if (path === "/shares/v1/accept" && request.method === "POST") {
    const accepted = await shares.accept(secret);
    if (!accepted)
      return envelope(
        410,
        "link_used",
        "this link was used, stopped or is older than 7 days",
      );
    const { channel, write } = accepted.share;
    return json({
      key: accepted.key,
      hq: nameOfThisHq(env, publicOrigin(env, url)),
      channel,
      write,
    });
  }
  if (path === "/shares/v1" && request.method === "DELETE") {
    const found = await shares.opened(secret);
    if (found) await shares.stop(found.board, found.id);
    return noContent();
  }
  const rest = /^\/shares\/v1\/b(\/.*)?$/.exec(path);
  if (!rest) return envelope(404, "not_found", "not found");
  return theirPerson(env, request, url, secret, rest[1] ?? "");
}
