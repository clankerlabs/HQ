// What a PEER gives a person: the boards of this gateway whose entries (`gateway.boardPeers`) name a team of that peer the
// person is in. The peer is asked, one signed question and one signed answer, and the answer kept per person and team
// (`peerStillOk`, src/auth/access.ts).
import { peerStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import type { GateAnswer } from "../auth/github-app.ts";
import { githubSettings } from "../auth/settings.ts";
import type { Env, Settings } from "../shared/env.ts";
import { inBatches } from "../shared/batches.ts";
import { askMembership } from "./client.ts";
import { type BoardPeer, type PeerSettings, peerSettings } from "./config.ts";
import { importIdentity, type PeerIdentity } from "./token.ts";

/** How many peers are asked at once. */
const AT_ONCE = 8;

let kept: {
  id: string;
  pem: string;
  identity: Promise<PeerIdentity | null>;
} | null = null;
/** This gateway's signing identity, or null while it has no name or no usable key. The key is read once per value. */
export function identityOf(env: Settings): Promise<PeerIdentity | null> {
  const { id } = peerSettings(env);
  const pem = env.GATEWAY_IDENTITY_KEY;
  if (!id || !pem) return Promise.resolve(null);
  if (kept?.pem !== pem || kept.id !== id)
    kept = { id, pem, identity: importIdentity(id, pem).catch(() => null) };
  return kept.identity;
}

export interface Peering {
  readonly settings: PeerSettings;
  readonly identity: PeerIdentity;
}
/** What it takes to talk to peers: a name, a key to sign with, and at least one peer. Null without. */
export async function peering(env: Settings): Promise<Peering | null> {
  const settings = peerSettings(env);
  const identity = settings.peers.size ? await identityOf(env) : null;
  return identity && { settings, identity };
}

/** Counts one thing about a peer. Never throws: a counter is not worth a request. */
export async function note(
  env: Env,
  peer: string,
  what: string,
  detail?: string,
): Promise<void> {
  try {
    await authStore(env).peers.note(peer, what, detail);
  } catch {
    // The counter is lost, the request is not.
  }
}

type Pair = Pick<BoardPeer, "peer" | "team">;

/** Is `login` in the team, according to the peer? `count`: false where nothing may call the Auth object (sign-in itself). */
async function askPeerTeam(
  env: Env,
  { peer: id, team }: Pair,
  login: string,
  { count = true } = {},
): Promise<GateAnswer> {
  const ours = await peering(env);
  const peer = ours?.settings.peers.get(id);
  if (!ours || !peer)
    return {
      ok: false,
      unanswered: true,
      detail: `${id} is not a peer of this gateway`,
    };
  const answer = await askMembership({
    identity: ours.identity,
    peer,
    peers: ours.settings.peers,
    login,
    team,
  });
  if (count)
    await (answer.answered
      ? note(env, id, "out:ok")
      : note(env, id, `out:${answer.reason}`, answer.detail));
  if (!answer.answered)
    return {
      ok: false,
      unanswered: true,
      detail: `${id} could not say whether ${login} is in ${team}: ${answer.reason} (${answer.detail})`,
    };
  if (answer.member === "unknown")
    return {
      ok: false,
      unanswered: true,
      detail: `${id} could not say whether ${login} is in ${team}`,
    };
  return answer.member
    ? { ok: true, detail: null }
    : { ok: false, detail: `${login} is not in the ${team} team of ${id}` };
}

/** The (peer, team) pairs the entries name, for one board or for all, each once. */
function pairsOf({ boards }: PeerSettings, board: string | null): Pair[] {
  const pairs = new Map<string, Pair>();
  for (const [name, entries] of boards) {
    if (board !== null && name !== board) continue;
    for (const { peer, team } of entries)
      pairs.set(`${peer} ${team}`, { peer, team });
  }
  return [...pairs.values()];
}

const stillIn = (env: Env, pair: Pair, login: string) =>
  peerStillOk(env, githubSettings(env), pair, login, () =>
    askPeerTeam(env, pair, login),
  );

/** A board a peer's team gives a person, and the most they may do there. */
export interface GrantedBoard extends Pair {
  readonly board: string;
  readonly can: string;
}

/** The boards a peer's team gives the login right now (or whether it gives them this `board`), each once. */
export async function peerBoards(
  env: Env,
  login: string,
  board: string | null = null,
): Promise<GrantedBoard[]> {
  const ours = await peering(env);
  if (!ours) return [];
  const answers = await inBatches(
    pairsOf(ours.settings, board),
    AT_ONCE,
    async (pair) => ({
      pair,
      ok: await stillIn(env, pair, login).then(
        (access) => access.ok,
        () => false,
      ),
    }),
  );
  const open = answers.filter((a) => a.ok).map((a) => a.pair);
  return [...ours.settings.boards].flatMap(([name, entries]) => {
    if (board !== null && name !== board) return [];
    const entry = entries.find((e) =>
      open.some((p) => p.peer === e.peer && p.team === e.team),
    );
    return entry
      ? [{ board: name, peer: entry.peer, team: entry.team, can: entry.can }]
      : [];
  });
}

/**
 * Whether a peer's team still gives the login this board, for a send nobody is waiting on: a no says why, and nobody
 * being able to say throws. `peerId` limits it to the entries of that one peer.
 */
export async function peerBoardDecision(
  env: Env,
  login: string,
  board: string,
  peerId: string | null = null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const ours = await peering(env);
  if (!ours) return { ok: false, reason: "this gateway has no peers" };
  const pairs = pairsOf(ours.settings, board).filter(
    (p) => peerId === null || p.peer === peerId,
  );
  if (!pairs.length)
    return {
      ok: false,
      reason: `no peer team gives ${login} the ${board} board`,
    };
  const answers = await inBatches(pairs, AT_ONCE, (pair) =>
    stillIn(env, pair, login),
  );
  let reason: string | null = null;
  let unanswered = false;
  for (const access of answers) {
    if (access.ok) return { ok: true };
    reason ??= access.detail;
    unanswered ||= !!access.unanswered;
  }
  if (unanswered)
    throw new Error(
      `no peer could say whether ${login} is still in the team of ${board}`,
    );
  return {
    ok: false,
    reason: reason ?? `${login} is no longer in a peer team of ${board}`,
  };
}

/** Whether any peer's team gives the login a board, asked now and kept nowhere (at sign-in, inside the Auth object). */
export async function peersAdmit(env: Env, login: string): Promise<boolean> {
  const ours = await peering(env);
  if (!ours?.settings.boards.size) return false;
  const answers = await inBatches(
    pairsOf(ours.settings, null),
    AT_ONCE,
    (pair) =>
      askPeerTeam(env, pair, login, { count: false }).then(
        (a) => a.ok,
        () => false,
      ),
  );
  return answers.includes(true);
}
