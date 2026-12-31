// Gateways that talk to each other (experimental).
//
// A gateway has a NAME and a signing key (`gateway.identity`) and talks to the peers its operator declared
// (`gateway.peers`), each pinned by public key: no discovery, no key is taken from anything a peer says. A call carries a
// short-lived signed token (`Authorization: Peer <token>`, src/peers/token.ts) made for ONE audience and ONE purpose.
//
//   GET  /.well-known/hq-gateway.json   public: this gateway's name and public key (what a peer pins; never what is trusted)
//   GET  /peers                         a person of this gateway: the peers, what they may use and what they last did
//   GET  /peers/v1/hello                a peer: "I am you pinned me, here is my clock"
//   POST /peers/v1/membership           a peer: "is <login> in <team>?", answered by one signed statement
//   GET  /peers/v1/summary              a peer: what waits on one of its people on the boards of this gateway that list them
//   *    /peers/v1/b/<board>/...        a peer's person on one board of this gateway (the board's own protocol), as the
//                                       principal `gateway:peer:<peer>:<login>` under the ceiling of the `boardPeers` entry
//
// Everything a peer's token reaches is `/peers/v1/` and is declared in ONE table (src/peers/scope.ts); a route no entry
// declares is refused. A peer's token opens no other route of this server: `authenticate` does not know the scheme. A
// peer's person is never a login of this gateway, and what a peer says is a claim about ITS people, bounded by the entry of
// `gateway.boardPeers`: the operator of this gateway decided which team of which peer reaches which board, and how far.
//
// Refusals are recorded: one log line `peer.refused { peer, reason, kid, route }` and a counter per peer in the sign-in
// store (shown by `GET /peers`). The token, the key and any body are never logged.
import { messageOf } from "@clankerlabs/common/core/values";
import { teamStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import { AuthError } from "../auth/errors.ts";
import { authenticate } from "../auth/principal.ts";
import { githubSettings, publicOrigin } from "../auth/settings.ts";
import { boardsAvailable, forwardToBoard } from "../board/call.ts";
import {
  type BoardCaller,
  CAN_HEADER,
  PROFILE_HEADER,
} from "../board/caller.ts";
import type { Env } from "../shared/env.ts";
import { inBatches } from "../shared/batches.ts";
import { boundedBody } from "../shared/body.ts";
import { canonicalPath, json, refusal } from "../shared/http.ts";
import { readObject, string } from "../shared/json.ts";
import { LOGIN_RE } from "../shared/names.ts";
import { type PeerSettings, peerSettings } from "./config.ts";
import { identityOf, note, type Peering, peering } from "./membership.ts";
import {
  boardRest,
  PEER_SCOPE,
  type PeerDecision,
  peerDecision,
} from "./scope.ts";
import { boardSummary } from "./summary.ts";
import {
  ACTS,
  type RequestClaims,
  type TokenRefusal,
  type Verified,
  verifyRequest,
} from "./token.ts";

const TEAM = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9][a-z0-9_-]{0,99})$/;
/** How many membership questions one peer may ask in a minute: the people of a gateway are few, a peer that asks more is a loop. */
const MEMBERSHIP_RATE = { limit: 120, window_ms: 60_000 };
const STATEMENT_LIFETIME_S = 300;
/** How many boards are read at once. */
const AT_ONCE = 8;
/** A membership question is a login and a team: a few hundred bytes, and this is more than enough. */
const MEMBERSHIP_BODY_MAX_BYTES = 4096;

type Caller = Verified<RequestClaims>;

/** Logs and counts a refused call: the reason, who signed it and the route's group; never the token or a body. */
async function refused(
  env: Env,
  route: string,
  who: { peer?: string; kid?: string } | null,
  reason: string,
  detail?: string,
): Promise<void> {
  console.warn(
    JSON.stringify({
      event: "peer.refused",
      peer: who?.peer ?? null,
      reason,
      kid: who?.kid ?? null,
      route,
    }),
  );
  await note(env, who?.peer ?? "unknown", `in:${reason}`, detail);
}

/** The refusal of a token: 401 with the reason (and this gateway's clock when that is the reason). */
async function tokenRefusal(
  env: Env,
  v: TokenRefusal,
  route: string,
): Promise<Response> {
  await refused(env, route, v, v.reason, route);
  return refusal(
    401,
    `peer_${v.reason}`,
    `this gateway refused the peer's token: ${v.reason}`,
    { reason: v.reason, ...(v.now ? { now: v.now } : {}) },
  );
}

/** The well-known document: this gateway's name and public key. A verifier trusts the key it pinned, never this document. */
async function wellKnown(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return refusal(405, "method_not_allowed", "GET");
  const identity = await identityOf(env);
  if (!identity)
    return refusal(404, "no_identity", "this gateway has no peer identity");
  return json(
    {
      v: 1,
      id: identity.id,
      origin: publicOrigin(env, url),
      keys: [{ kid: identity.kid, alg: "Ed25519", x: identity.x }],
    },
    200,
    { "cache-control": "public, max-age=60" },
  );
}

/** `GET /peers`: what this gateway knows of its peers, for a person of it. */
async function status(env: Env, request: Request, url: URL): Promise<Response> {
  if (request.method !== "GET")
    return refusal(405, "method_not_allowed", "GET");
  if (githubSettings(env).mode === "github") {
    try {
      if (!(await authenticate(env, request, url)))
        return refusal(
          401,
          "unauthorized",
          "sign in with `hq login`, or use a token from `hq token create`",
        );
    } catch (e) {
      if (e instanceof AuthError) return refusal(e.status, e.code, e.message);
      throw e;
    }
  }
  const settings = peerSettings(env);
  const identity = await identityOf(env);
  const counters = settings.peers.size
    ? await authStore(env)
        .peers.counters()
        .catch(() => [])
    : [];
  const seenOf = (peer: string) =>
    Object.fromEntries(
      counters
        .filter((c) => c.peer === peer)
        .map((c) => [
          c.what,
          { n: c.n, at: c.last_at, ...(c.detail ? { detail: c.detail } : {}) },
        ]),
    );
  return json({
    id: settings.id || null,
    identity: identity && { kid: identity.kid, key: identity.pin },
    peers: [...settings.peers.values()].map(
      ({ id, origin, keys, link, vouch }) => ({
        id,
        origin,
        keys: keys.map((k) => k.kid),
        link,
        vouch,
        boards: [...settings.boards].flatMap(([board, entries]) =>
          entries
            .filter((e) => e.peer === id)
            .map((e) => ({ board, team: e.team, can: e.can, link: e.link })),
        ),
        seen: seenOf(id),
      }),
    ),
  });
}

const outOfScope = (): Response =>
  refusal(
    403,
    PEER_SCOPE,
    "a peer's token reaches the routes of /peers/v1 that are declared for peers, and this is not one of them",
  );

/** The routes under `/peers/v1/`: a peer's signed token or a refusal. */
async function peerApi(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response> {
  const ours = await peering(env);
  if (!ours) return refusal(404, "no_peers", "this gateway talks to no peers");
  const { settings, identity } = ours;
  const decision = peerDecision(request.method, url.pathname);
  const route = `${request.method} ${decision.group}`;

  // A person's Bearer is never a peer's.
  const token = /^peer\s+(\S+)\s*$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) {
    await refused(env, route, null, "no_peer_token");
    return refusal(
      401,
      "peer_auth",
      "a peer route takes `Authorization: Peer <token>`; a person's token is not a peer's",
    );
  }
  const caller = await verifyRequest(
    token,
    { peers: settings.peers, self: identity.id },
    decision.declared ? [decision.act] : ACTS,
  );
  if (!caller.ok) return tokenRefusal(env, caller, route);
  if (!decision.declared) {
    await refused(env, route, caller, "route_not_declared", decision.group);
    return outOfScope();
  }
  const { claims, peer } = caller;
  const missing = decision.needs.find((claim) => claims[claim] === undefined);
  if (missing) {
    await refused(env, route, caller, "bad_claims", `missing ${missing}`);
    return refusal(
      400,
      "peer_bad_claims",
      `this route needs the claim ${missing}`,
      { reason: "bad_claims" },
    );
  }
  if (decision.board !== null && claims.board !== decision.board) {
    await refused(env, route, caller, "wrong_board", decision.board);
    return refusal(
      403,
      "peer_wrong_board",
      "the token names another board than the path does",
      { reason: "wrong_board" },
    );
  }
  // A call that changes something is accepted once: its `jti` is kept until the token ends.
  if (decision.write) {
    const taken = await authStore(env)
      .peers.take(peer, claims.jti, claims.exp)
      .catch(() => null);
    if (!taken)
      return refusal(
        503,
        "peer_unavailable",
        "this gateway could not record the call",
      );
    if (taken === "full") {
      await refused(env, route, caller, "replay_table_full", decision.group);
      return refusal(
        429,
        "peer_rate_limited",
        "too many calls at once from this peer",
        { reason: "replay_table_full" },
      );
    }
    if (taken === "replayed") {
      await refused(env, route, caller, "replayed", decision.group);
      return refusal(401, "peer_replayed", "this token was already used", {
        reason: "replayed",
      });
    }
  }

  if (decision.group === "board")
    return boardOfPeer(env, request, url, {
      caller,
      settings,
      decision,
      route,
    });
  await note(env, peer, "in:ok");
  switch (decision.group) {
    case "hello":
      return json({
        ok: true,
        id: identity.id,
        peer,
        now: Math.floor(Date.now() / 1000),
      });
    case "membership":
      return membership(env, request, caller, ours);
    case "summary":
      return summaryFor(env, caller, settings);
  }
}

/**
 * One call of a peer's person to one board of this gateway: the board's own protocol, as the principal
 * `gateway:peer:<peer>:<login>` under the entry's ceiling. The peer's own copies of the profile and the ceiling are dropped,
 * its token goes no further than the Worker, and a team rule of this gateway does not apply: the entry is the admission.
 */
async function boardOfPeer(
  env: Env,
  request: Request,
  url: URL,
  {
    caller,
    settings,
    decision,
    route,
  }: {
    caller: Caller;
    settings: PeerSettings;
    decision: PeerDecision & { declared: true };
    route: string;
  },
): Promise<Response> {
  const { claims, peer } = caller;
  const board = decision.board ?? "";
  const team = claims.team?.toLowerCase() ?? "";
  const entry = settings.boards
    .get(board)
    ?.find((e) => e.peer === peer && e.team === team);
  if (!entry) {
    await refused(env, route, caller, "board_not_listed", board);
    return refusal(
      403,
      "peer_board_not_listed",
      `the board ${board} does not list that team of this peer`,
      { reason: "board_not_listed" },
    );
  }
  if (!entry.link) {
    await refused(env, route, caller, "link_not_allowed", board);
    return refusal(
      403,
      "peer_link_not_allowed",
      `the board ${board} takes this peer's team as guests of this gateway only, not through a link`,
      { reason: "link_not_allowed" },
    );
  }
  if (decision.write) await note(env, peer, "in:ok");
  if (!boardsAvailable(env))
    return refusal(501, "board_unavailable", "this server runs no boards");
  const inner = new URL(url);
  inner.pathname = `/b/${board}${boardRest(decision.path)}`;
  const forwarded = new Request(request, {
    headers: new Headers(request.headers),
  });
  for (const name of [PROFILE_HEADER, CAN_HEADER])
    forwarded.headers.delete(name);
  return forwardToBoard(
    env,
    forwarded,
    inner,
    {
      login: claims.sub?.toLowerCase() ?? "",
      label: claims.label ?? null,
      via: { peer, can: entry.can },
    },
    board,
  );
}

/** `POST /peers/v1/membership {login, team}`: one signed statement for a team this gateway vouches for to that peer. */
async function membership(
  env: Env,
  request: Request,
  caller: Caller,
  { settings, identity }: Peering,
): Promise<Response> {
  const bounded = await boundedBody(request, MEMBERSHIP_BODY_MAX_BYTES);
  if (!bounded)
    return refusal(
      413,
      "too_large",
      `a membership question is at most ${MEMBERSHIP_BODY_MAX_BYTES} bytes`,
    );
  const body = await readObject(bounded);
  const login = string(body.login).toLowerCase();
  const [key, org, slug] = TEAM.exec(string(body.team).toLowerCase()) ?? [];
  if (!LOGIN_RE.test(login) || !key || !org || !slug)
    return refusal(
      400,
      "bad_request",
      "send {login, team}: a GitHub login and an org/team-slug",
    );
  const { peer } = caller;
  // Only for the teams the operator said this gateway answers for, for this peer.
  if (!settings.peers.get(peer)?.vouch.includes(key)) {
    await refused(env, "POST membership", caller, "not_vouched", key);
    return refusal(
      403,
      "peer_not_vouched",
      `this gateway does not answer for ${key} to ${peer}`,
      { reason: "not_vouched" },
    );
  }
  const rate = await authStore(env)
    .limits.hit(`peer-membership:${peer}`, MEMBERSHIP_RATE)
    .catch(() => null);
  if (!rate?.ok)
    return refusal(
      429,
      "peer_rate_limited",
      "too many questions from this peer",
      { retry_after_s: rate?.retry_after_s ?? 60 },
    );
  // Asked of GitHub with this gateway's own App, by the same recheck and the same ceiling as a board tied to a team.
  const access = await teamStillOk(env, githubSettings(env), login, {
    org,
    slug,
    key,
  });
  const member = access.ok || (access.unanswered ? "unknown" : false);
  return json({
    statement: await identity.sign(
      { aud: peer, sub: login, team: key, member },
      { lifetimeS: STATEMENT_LIFETIME_S },
    ),
  });
}

/** `GET /peers/v1/summary`: what waits on one person of the peer, on the boards whose entries list their team and allow a link. */
async function summaryFor(
  env: Env,
  { claims, peer }: Caller,
  { boards }: PeerSettings,
): Promise<Response> {
  const login = claims.sub?.toLowerCase() ?? "";
  const team = claims.team?.toLowerCase();
  const listed = [...boards].flatMap(([board, entries]) =>
    entries
      .filter((e) => e.peer === peer && e.team === team && e.link)
      .map(({ can }) => ({ board, can })),
  );
  const summaries = await inBatches(listed, AT_ONCE, ({ board, can }) => {
    const caller: BoardCaller = { login, label: null, via: { peer, can } };
    return boardSummary(env, caller, board);
  });
  return json({ at: Date.now(), boards: summaries.filter((s) => s !== null) });
}

/** `/.well-known/hq-gateway.json`, `/peers` and `/peers/v1/...`, or null for any other path. */
export async function peerRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const path = canonicalPath(url.pathname);
  if (path === "/.well-known/hq-gateway.json")
    return wellKnown(env, request, url);
  if (path === "/peers") return status(env, request, url);
  if (path !== "/peers/v1" && !path.startsWith("/peers/v1/")) return null;
  try {
    return await peerApi(env, request, url);
  } catch (e) {
    console.error(
      JSON.stringify({
        event: "peer.error",
        error: messageOf(e).slice(0, 200),
      }),
    );
    return refusal(500, "internal", "internal error");
  }
}
