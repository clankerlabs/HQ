// `hq board list`: the boards of one gateway, or of every gateway this machine is signed in to. One line of JSON for each board.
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
