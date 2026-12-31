// The directory of gateways (experimental).
//
//   GET /auth/gateways         the gateways a person of this one can see: this one first, then its peers (name, origin)
//   GET /auth/summary          the person's own boards in one answer: what waits on them on each (computed here, held 5 s)
//   GET /auth/summary/peers    the same for each peer, asked in ONE round with a limit of 3 s each
//
// Nothing here is a store: the list is the peer list (`gateway.peers`), a summary is computed from the boards the person
// already reads, and the last good answer of a peer is kept in this isolate's memory only, to say "not answering, here is
// what it last said" instead of a gap. A peer that does not answer is a ROW that says why, never a failure of the list.
//
// A peer is asked as THIS gateway's person: one signed call (`act: call`, `sub`, `team`) per team this gateway vouches for to
// that peer and the person is in, read now through this gateway's own App. The token is made for that one peer and sent to its
// configured origin only (src/peers/client.ts); a peer answers for the boards that list that team and allow a link, as the
// principal of that team's person under the entry's ceiling, so a board that lets them read nothing says nothing.
import { isObject, messageOf } from "@clankerlabs/common/core/values";
import { teamStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import { AuthError } from "../auth/errors.ts";
import { githubSettings, publicOrigin } from "../auth/settings.ts";
import { boardsAvailable } from "../board/call.ts";
import { type Caller, callerOf } from "../board/routes.ts";
import { visibleBoards } from "../board/visible.ts";
import type { Env } from "../shared/env.ts";
import { inBatches } from "../shared/batches.ts";
import { canonicalPath, json, refusal, Refused } from "../shared/http.ts";
import { at, list, string } from "../shared/json.ts";
import { callPeer, type PeerAnswer } from "./client.ts";
import { type Peer, peerSettings } from "./config.ts";
import { peering } from "./membership.ts";
import { type BoardSummary, boardSummary } from "./summary.ts";

/** How long a person's own summary is held: a screen that asks twice in a moment is answered once. */
const OWN_TTL_MS = 5000;
/** How long the last good answer of a peer may still be shown, marked as old. */
const STALE_MAX_MS = 24 * 60 * 60 * 1000;
/** How many boards and how many (peer, team) calls one request makes at most. */
const MAX_BOARDS = 100;
const MAX_CALLS = 64;
/** How many boards are read at once. */
const AT_ONCE = 8;
/** How many summaries one person may ask for: each one asks every peer. */
const SUMMARY_RATE = { limit: 30, window_ms: 60_000 };
/** How many remembered answers there are at most (a person and a peer each). */
const MEMORY_MAX = 500;

interface Summary {
  readonly at: number;
  readonly boards: readonly BoardSummary[];
}
/** What this isolate remembers: a person's own summary for a moment, and a peer's last good answer for a person. */
const ownSummaries = new Map<string, Summary>();
const lastAnswers = new Map<string, Summary>();
function remember(
  memory: Map<string, Summary>,
  key: string,
  value: Summary,
): Summary {
  const oldest = memory.keys().next().value;
  if (memory.size >= MEMORY_MAX && !memory.has(key) && oldest !== undefined)
    memory.delete(oldest);
  memory.set(key, value);
  return value;
}

/** Who asks. A frontend's session and a guest's token do not reach the directory. */
async function memberOf(env: Env, request: Request, url: URL): Promise<Caller> {
  const caller = await callerOf(env, request, url);
  if (!caller)
    throw new AuthError(
      401,
      "unauthorized",
      "sign in with `hq login`, or use a token from `hq token create`",
    );
  if (caller.frontend || caller.guest)
    throw new AuthError(
      403,
      "guest_scope",
      "a guest's token and a frontend's session do not reach the directory",
    );
  return caller;
}

/** Counts the call, so one person cannot make this gateway ask its peers without end. */
async function count(env: Env, login: string): Promise<void> {
  const hit = await authStore(env)
    .limits.hit(`summary:${login.toLowerCase()}`, SUMMARY_RATE)
    .catch(() => null);
  if (hit?.ok === false)
    throw new Refused(429, "rate_limited", "too many summaries: wait a minute");
}

function gateways(env: Env, url: URL): Response {
  const { id, peers } = peerSettings(env);
  const home = {
    id: id || null,
    label: id || null,
    home: true,
    origin: publicOrigin(env, url),
  };
  return json({
    id: id || null,
    gateways: [
      home,
      ...[...peers.values()].map((p) => ({
        id: p.id,
        label: p.id,
        home: false,
        origin: p.origin,
        link: p.link,
      })),
    ],
  });
}

/** What waits on the caller on each board they may use, held a few seconds. */
async function ownSummary(
  env: Env,
  url: URL,
  caller: Caller,
): Promise<Summary> {
  const key = `${caller.login.toLowerCase()} ${caller.label ?? ""}`;
  const held = ownSummaries.get(key);
  if (held && Date.now() - held.at < OWN_TTL_MS) return held;
  const boards = boardsAvailable(env)
    ? await visibleBoards(env, caller, publicOrigin(env, url)).catch(() => [])
    : [];
  const read = await inBatches(
    boards.slice(0, MAX_BOARDS),
    AT_ONCE,
    ({ name }) =>
      boardSummary(env, caller, name).catch(
        (): BoardSummary => ({ name, error: "unavailable" }),
      ),
  );
  return remember(ownSummaries, key, {
    at: Date.now(),
    boards: read.filter((b) => b !== null),
  });
}

// ---- GET /auth/summary/peers ----------------------------------------------------------

interface Teams {
  readonly teams: readonly string[];
  /** GitHub could not say whether they are in one of them. */
  readonly unanswered: boolean;
}
/** The teams this gateway answers for to `peer` that `login` is in now, by this gateway's own App. */
async function teamsOf(
  env: Env,
  { link, vouch }: Peer,
  login: string,
): Promise<Teams> {
  if (!link) return { teams: [], unanswered: false };
  const github = githubSettings(env);
  const asked = await Promise.all(
    vouch.map(async (key) => {
      const [org = "", slug = ""] = key.split("/");
      return {
        key,
        access: await teamStillOk(env, github, login, { org, slug, key }).catch(
          () => null,
        ),
      };
    }),
  );
  return {
    teams: asked.filter((a) => a.access?.ok).map((a) => a.key),
    unanswered: asked.some(
      ({ access }) => !access || (!access.ok && access.unanswered),
    ),
  };
}

/** The boards of several answers as one list, a board once (the larger of its counts). */
function mergeBoards(boards: readonly BoardSummary[]): BoardSummary[] {
  const byName = new Map<string, BoardSummary>();
  for (const summary of boards) {
    const {
      mentions = 0,
      asks = 0,
      newest = null,
      ...rest
    } = byName.get(summary.name) ?? summary;
    byName.set(summary.name, {
      ...rest,
      mentions: Math.max(mentions, summary.mentions ?? 0),
      asks: Math.max(asks, summary.asks ?? 0),
      newest: newest ?? summary.newest ?? null,
    });
  }
  return [...byName.values()];
}

const wholeNumber = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) ? value : 0;
/** The boards a peer answered, kept to what this gateway shows (a peer's text is never passed through); null when it is no summary. */
function boardsOf(answer: PeerAnswer): BoardSummary[] | null {
  const boards = answer.ok ? at(answer.body, "boards") : null;
  if (!Array.isArray(boards)) return null;
  return list(boards)
    .filter((b) => isObject(b))
    .filter((b) => typeof b.name === "string")
    .slice(0, MAX_BOARDS)
    .map((b) => ({
      name: string(b.name).slice(0, 80),
      newest: typeof b.newest === "string" ? b.newest.slice(0, 80) : null,
      mentions: wholeNumber(b.mentions),
      asks: wholeNumber(b.asks),
      ...(typeof b.error === "string" ? { error: b.error.slice(0, 80) } : {}),
    }));
}

/** One peer's row: what waits on the person there, or why nobody can say. */
function rowOf(
  peer: Peer,
  login: string,
  { unanswered }: Teams,
  answers: readonly PeerAnswer[],
) {
  const { id } = peer;
  const now = Date.now();
  const memory = `${id} ${login}`;
  const boards = answers.flatMap((a) => boardsOf(a) ?? []);
  if (answers.some((a) => boardsOf(a)))
    return {
      peer: id,
      status: "ok",
      ...remember(lastAnswers, memory, {
        at: now,
        boards: mergeBoards(boards),
      }),
    };
  if (!peer.link)
    return {
      peer: id,
      status: "not_linked",
      reason: "link_off",
      detail: `this gateway does not link to ${id}: its entry says link: false`,
      boards,
    };
  if (!answers.length && unanswered)
    return {
      peer: id,
      status: "unreachable",
      reason: "teams_unanswered",
      detail: "GitHub could not say which teams you are in",
      boards,
    };
  if (!answers.length) {
    return {
      peer: id,
      status: "no_teams",
      reason: "no_teams",
      detail: peer.vouch.length
        ? `you are in none of the teams this gateway answers for to ${id}`
        : `this gateway answers for no team to ${id}`,
      boards,
    };
  }
  const { reason, detail } = answers.find((a) => !a.ok) ?? {
    reason: "bad_answer",
    detail: "the peer's answer was not a summary",
  };
  const last = lastAnswers.get(memory);
  if (last && now - last.at < STALE_MAX_MS)
    return {
      peer: id,
      status: "stale",
      reason,
      detail,
      age_s: Math.max(0, Math.round((now - last.at) / 1000)),
      ...last,
    };
  return {
    peer: id,
    status: reason === "refused" ? "refused" : "unreachable",
    reason,
    detail,
    boards,
  };
}

/** What waits on the person at every peer: which teams of each they are in, then ONE round of calls, every one with its limit. */
async function peersSummary(env: Env, person: string): Promise<object> {
  const ours =
    githubSettings(env).mode === "github" ? await peering(env) : null;
  if (!ours) return { at: Date.now(), peers: [] };
  const login = person.toLowerCase();
  let calls = MAX_CALLS;
  const asked = (
    await Promise.all(
      [...ours.settings.peers.values()].map(async (peer) => ({
        peer,
        found: await teamsOf(env, peer, login),
      })),
    )
  ).map(({ peer, found }) => {
    const teams = found.teams.slice(0, calls);
    calls -= teams.length;
    return { peer, found, teams };
  });
  const rows = await Promise.all(
    asked.map(async ({ peer, found, teams }) => {
      const ask = (team: string): Promise<PeerAnswer> =>
        callPeer(ours.identity, peer, {
          path: "/peers/v1/summary",
          claims: { act: "call", sub: login, team },
        }).catch(() => ({
          ok: false,
          reason: "unreachable",
          detail: "could not ask",
        }));
      return rowOf(peer, login, found, await Promise.all(teams.map(ask)));
    }),
  );
  return { at: Date.now(), peers: rows };
}

/** `/auth/gateways`, `/auth/summary` and `/auth/summary/peers`, or null for any other path. */
export async function directoryRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const path = canonicalPath(url.pathname);
  if (
    path !== "/auth/gateways" &&
    path !== "/auth/summary" &&
    path !== "/auth/summary/peers"
  )
    return null;
  if (request.method !== "GET")
    return refusal(405, "method_not_allowed", "GET");
  try {
    const caller = await memberOf(env, request, url);
    if (path === "/auth/gateways") return gateways(env, url);
    if (path === "/auth/summary/peers" && caller.label)
      throw new Refused(
        403,
        "person_only",
        "this is a person's call, not an agent's token's",
      );
    await count(env, caller.login);
    return json(
      path === "/auth/summary"
        ? await ownSummary(env, url, caller)
        : await peersSummary(env, caller.login),
    );
  } catch (e) {
    if (e instanceof Refused) return refusal(e.status, e.code, e.message);
    console.error(
      JSON.stringify({
        event: "directory.error",
        error: messageOf(e).slice(0, 200),
      }),
    );
    return refusal(500, "internal", "internal error");
  }
}
