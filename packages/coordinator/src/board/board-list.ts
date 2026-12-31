// `hq board list`: the boards of one gateway, of every gateway this machine is signed in to, or of a gateway and its
// peers. One line of JSON for each board.
import {
  ask,
  printJson,
  unreadable,
  type Access,
  type Terminal,
} from "./board-access.ts";
import { serverKey, signedInServers, tokenFor } from "../client/credentials.ts";
import { sameServer } from "../client/gateways.ts";

type Board = Record<string, unknown>;
interface Boards {
  boards: Board[];
}
/** What a gateway heard of one of its peers. */
interface Peer {
  peer: string;
  status: string;
  boards?: Board[];
  /** How old its last answer is, in seconds. */
  age_s?: number;
  reason?: string;
  detail?: string;
}

export async function listBoards(
  gateway: Access,
  terminal: Terminal,
): Promise<number> {
  const { boards } = await ask<Boards>(gateway, "GET", "/b");
  for (const b of boards) printJson(terminal, b);
  return 0;
}

/**
 * `board list --all`: the boards of the default gateway and of every gateway this machine is signed in to, each with
 * the gateway it is on (`server`). A gateway that cannot be read is said on stderr, with what to do, and the others
 * are still listed; the exit code is 1 when any could not be. `openName`: the bearer where this machine has no token.
 */
export async function listAllGateways(
  gateway: Access,
  openName: string,
  terminal: Terminal,
): Promise<number> {
  const { env, stderr } = terminal;
  const home = serverKey(gateway.url);
  const others = signedInServers(env)
    .filter((s) => !sameServer(s.server, home))
    .map(({ server }): Access => {
      const token = tokenFor(server, { env });
      return {
        url: serverKey(server),
        bearer: token || openName,
        secret: !!token,
      };
    });
  let exitCode = 0;
  for (const at of [{ ...gateway, url: home }, ...others]) {
    try {
      const { boards } = await ask<Boards>(at, "GET", "/b");
      for (const b of boards) printJson(terminal, { server: at.url, ...b });
    } catch (e) {
      exitCode = 1;
      stderr.write(`error: ${unreadable(at.url, e)}\n`);
    }
  }
  return exitCode;
}

/**
 * `board list --gateway`: the boards of this gateway and, through it, of the peers it talks to: `{gateway, name,
 * newest, mentions, asks}`, a board of a peer that did not answer just now carrying `stale: true` and `age_s`. A peer
 * that cannot be read is said on stderr with its reason and is NOT a failure: the list is the answer, and the exit
 * code is 1 only when this gateway itself cannot be read.
 */
export async function listWithPeers(
  gateway: Access,
  terminal: Terminal,
): Promise<number> {
  const { stderr } = terminal;
  let id: string;
  let boards: Board[];
  let peers: Peer[];
  try {
    ({ id = "" } = await ask<{ id?: string }>(
      gateway,
      "GET",
      "/auth/gateways",
    ));
    ({ boards } = await ask<Boards>(gateway, "GET", "/auth/summary"));
    ({ peers = [] } = await ask<{ peers?: Peer[] }>(
      gateway,
      "GET",
      "/auth/summary/peers",
    ));
  } catch (e) {
    stderr.write(`error: ${unreadable(gateway.url, e)}\n`);
    return 1;
  }
  for (const b of boards) printJson(terminal, { gateway: id, ...b });
  for (const p of peers) {
    const isStale = p.status === "stale";
    const age = isStale ? { stale: true, age_s: p.age_s } : {};
    for (const b of p.boards ?? [])
      printJson(terminal, { gateway: p.peer, ...b, ...age });
    if (p.status === "ok") continue;
    stderr.write(
      `hq: ${p.peer}: ${isStale ? "not answering" : p.status}: ${p.reason ?? ""}${p.detail ? ` (${p.detail})` : ""}${isStale ? `, last answer ${p.age_s} s ago` : ""}\n`,
    );
  }
  return 0;
}
