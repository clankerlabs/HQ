// This gateway's calls to a peer: one signed request, answered or failed in a bounded time.
//
// A token is made for ONE peer (its name is the audience) and sent to that peer's configured origin only: the
// origin comes from the host spec, never from a redirect or from anything a peer said, so a token never reaches a
// host the operator did not name. A redirect is not followed. The answer is read up to a bound. Nothing here logs a
// token, a key or a body; what it hands back is a status, a reason and the parsed answer.
import { readBounded } from "../shared/body.ts";
import { at, parseJson, string } from "../shared/json.ts";
import type { Peer } from "./config.ts";
import {
  type Act,
  type PeerIdentity,
  type PeerKeys,
  type StatementClaims,
  verifyStatement,
} from "./token.ts";

/** How long a peer has to answer before it is "not answering". */
const PEER_TIMEOUT_MS = 3000;
/** The most of an answer that is read: a summary is a few kilobytes. */
const ANSWER_MAX_BYTES = 1024 * 1024;

interface PeerCall {
  readonly path: string;
  /** What the token says besides whom it is for. */
  readonly claims: {
    readonly act: Act;
    readonly sub?: string;
    readonly team?: string;
  };
  /** Sent as JSON; without it the call is a GET. */
  readonly body?: object;
  readonly fetchImpl?: typeof fetch;
}

/** Why a peer did not answer; `detail` is ours, or the short code the peer refused with. */
interface PeerFailure {
  readonly ok: false;
  readonly reason:
    | "timeout"
    | "unreachable"
    | "redirect"
    | "too_large"
    | "refused"
    | "unavailable"
    | "failed";
  readonly detail: string;
}
export type PeerAnswer =
  | { readonly ok: true; readonly body: unknown }
  | PeerFailure;

export async function callPeer(
  identity: PeerIdentity,
  peer: Peer,
  { path, claims, body, fetchImpl = fetch }: PeerCall,
): Promise<PeerAnswer> {
  const token = await identity.sign({ aud: peer.id, ...claims });
  let response: Response;
  try {
    response = await fetchImpl(`${peer.origin}${path}`, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
      headers: {
        authorization: `Peer ${token}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    const timedOut =
      e instanceof Error &&
      (e.name === "TimeoutError" || e.name === "AbortError");
    return timedOut
      ? {
          ok: false,
          reason: "timeout",
          detail: `no answer in ${PEER_TIMEOUT_MS / 1000} s`,
        }
      : { ok: false, reason: "unreachable", detail: "could not connect" };
  }
  const { status } = response;
  if (status >= 300 && status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      reason: "redirect",
      detail: "the peer answered with a redirect, which is not followed",
    };
  }
  const bytes = await readBounded(response.body, ANSWER_MAX_BYTES).catch(
    () => null,
  );
  if (!bytes)
    return {
      ok: false,
      reason: "too_large",
      detail: "the answer was larger than this gateway reads",
    };
  const answer = parseJson(new TextDecoder().decode(bytes));
  if (response.ok) return { ok: true, body: answer };
  const code =
    string(at(answer, "code")) || string(at(answer, "error", "code"));
  return {
    ok: false,
    reason:
      status === 401 || status === 403
        ? "refused"
        : status >= 500
          ? "unavailable"
          : "failed",
    detail: code ? code.slice(0, 64) : `status ${status}`,
  };
}

interface MembershipQuestion {
  readonly identity: PeerIdentity;
  readonly peer: Peer;
  readonly peers: PeerKeys;
  readonly login: string;
  readonly team: string;
  readonly fetchImpl?: typeof fetch;
}
export type MembershipAnswer =
  | { readonly answered: true; readonly member: StatementClaims["member"] }
  | {
      readonly answered: false;
      readonly reason: PeerFailure["reason"] | "bad_statement";
      readonly detail: string;
    };

/**
 * Asks a peer whether `login` is in `team` (as the peer knows it). The statement is a token the peer signed for this
 * gateway: it is verified against the peer's pinned keys here, and one about another person or team than asked is
 * refused (a statement is never taken for a question it did not answer).
 */
export async function askMembership({
  identity,
  peer,
  peers,
  login,
  team,
  fetchImpl,
}: MembershipQuestion): Promise<MembershipAnswer> {
  const answer = await callPeer(identity, peer, {
    path: "/peers/v1/membership",
    claims: { act: "membership" },
    body: { login, team },
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  if (!answer.ok)
    return { answered: false, reason: answer.reason, detail: answer.detail };
  const verified = await verifyStatement(
    string(at(answer.body, "statement")),
    { peers, self: identity.id },
    peer.id,
  );
  if (!verified.ok)
    return {
      answered: false,
      reason: "bad_statement",
      detail: verified.reason,
    };
  const { sub, team: about, member } = verified.claims;
  if (
    sub.toLowerCase() !== login.toLowerCase() ||
    about.toLowerCase() !== team.toLowerCase()
  )
    return {
      answered: false,
      reason: "bad_statement",
      detail: "answers another question",
    };
  return { answered: true, member };
}
