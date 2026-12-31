// What this gateway is told about its peers: who it is (GATEWAY_IDENTITY_ID), the gateways it pins by
// public key (GATEWAY_PEERS) and the peer teams that may use a board (GATEWAY_BOARD_PEERS). The host spec
// writes all three (`gateway.identity`, `gateway.peers`, `gateway.boardPeers`); this file reads them.
//
// The launcher (src/shared/gate.ts, which refuses a malformed setting before the server starts) and the Worker
// (which reads it on every request) both use it, so a setting is judged the same way in both places. Nothing here
// holds a secret: the private key is a separate binding (src/peers/token.ts).
import { isObject } from "@clankerlabs/common/core/values";
import type { Settings } from "../shared/env.ts";
import { at, list, string } from "../shared/json.ts";

/** A gateway this one talks to, pinned by its public keys (two while one is being replaced). */
export interface Peer {
  readonly id: string;
  readonly origin: string;
  readonly keys: readonly { readonly kid: string; readonly x: string }[];
  /** The teams (`org/team-slug`, lower case) this gateway answers for to that peer. */
  readonly vouch: readonly string[];
  /** Whether that peer's people may come through a link, not only as guests of this gateway. */
  readonly link: boolean;
}
/** A peer's team that may use a board, and the most it may do there. */
export interface BoardPeer {
  readonly peer: string;
  readonly team: string;
  readonly can: string;
  readonly link: boolean;
}
export interface PeerSettings {
  /** This gateway's name, "" for none. */
  readonly id: string;
  readonly peers: ReadonlyMap<string, Peer>;
  readonly boards: ReadonlyMap<string, readonly BoardPeer[]>;
  readonly problems: readonly string[];
}

/** A gateway's name for its peers: lower-case letters, digits and dashes, 1 to 31 (the shape of an id in `GATEWAYS`). */
const PEER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** A public key as a peer's entry writes it: `ed25519:` and the 32 raw bytes in base64url. */
const PEER_KEY_RE = /^ed25519:[A-Za-z0-9_-]{43}$/;
/** `org/team-slug`, the team as GitHub addresses it. */
const TEAM_RE =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const BOARD_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** What a peer's person may do on a board unless the entry says less. Never more, and never `manage`. */
export const DEFAULT_CAN = "*=read,post,react,label";
const CAN_PERMISSIONS = new Set(["read", "post", "react", "label"]);
const CAN_CHANNEL = /^(?:\*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?)$/;

/** The most peers one gateway talks to and the most entries one board lists. */
const MAX_PEERS = 50;
const MAX_ENTRIES_PER_BOARD = 50;

/** Is this a loopback address (an address, never a name that merely starts like one)? */
const loopback = (host: string) =>
  host === "localhost" ||
  host === "[::1]" ||
  /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host);

/** The origin of an address as the setting must write it, or a reason it is not one. https; http only on this machine. */
function originOf(value: unknown): { origin: string } | { problem: string } {
  if (typeof value !== "string" || !URL.canParse(value))
    return { problem: "is not an address" };
  const u = new URL(value);
  if (
    u.protocol !== "https:" &&
    !(u.protocol === "http:" && loopback(u.hostname))
  )
    return {
      problem:
        "is not an https address (http only on this machine, for a test)",
    };
  if (u.username || u.password) return { problem: "holds a login" };
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash)
    return { problem: "is more than an origin (no path, query or fragment)" };
  return { origin: u.origin };
}

/** What is wrong with a ceiling in the board's own form (`*=read,post`), or null. Never `manage`, `all` or `sync`. */
export function canProblem(can: string): string | null {
  const entries = can
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  if (!entries.length) return "lists nothing";
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at < 1)
      return `entry "${entry}" is channel=permissions, like *=read,post`;
    if (!CAN_CHANNEL.test(entry.slice(0, at).trim()))
      return `entry "${entry}" names no channel`;
    const perms = entry
      .slice(at + 1)
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (!perms.length) return `entry "${entry}" lists no permission`;
    for (const p of perms)
      if (!CAN_PERMISSIONS.has(p))
        return `"${p}" is not a permission a peer's person may hold (read, post, react, label)`;
  }
  return null;
}

/** The key a pin carries: its `kid` (the first 12 characters of the public key) and `x` (the key, base64url). */
const keyOf = (pin: string) => ({
  kid: pin.slice("ed25519:".length, "ed25519:".length + 12),
  x: pin.slice("ed25519:".length),
});

/** A setting that is JSON; undefined when it is unset, or not JSON (which is a problem). */
function jsonSetting(
  env: Settings,
  name: "GATEWAY_PEERS" | "GATEWAY_BOARD_PEERS",
  problems: string[],
): unknown {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    problems.push(`${name} is not JSON`);
    return undefined;
  }
}

/** The `ed25519:` keys of an entry, or what is wrong with them. */
function keysOf(value: unknown): { keys: Peer["keys"] } | { problem: string } {
  const pins = typeof value === "string" ? [value] : list(value);
  if (
    !pins.length ||
    pins.length > 2 ||
    !pins.every((k) => typeof k === "string")
  )
    return {
      problem:
        "key is one `ed25519:` public key, or a list of two while one is replaced",
    };
  if (!pins.every((k) => PEER_KEY_RE.test(k)))
    return { problem: "key is not `ed25519:` and 43 base64url characters" };
  const keys = pins.map(keyOf);
  return new Set(keys.map((k) => k.kid)).size === keys.length
    ? { keys }
    : { problem: "key lists the same key twice" };
}

function peersOf(
  value: unknown,
  self: string,
  problems: string[],
): Map<string, Peer> {
  const peers = new Map<string, Peer>();
  if (value !== undefined && !Array.isArray(value))
    problems.push("GATEWAY_PEERS is not a JSON list");
  const entries = list(value);
  if (entries.length > MAX_PEERS)
    problems.push(
      `GATEWAY_PEERS names ${entries.length} peers, at most ${MAX_PEERS}`,
    );
  const origins = new Set<string>();
  const kids = new Set<string>();
  for (const [i, entry] of entries.slice(0, MAX_PEERS).entries()) {
    const id = string(at(entry, "id"));
    const link = at(entry, "link");
    const vouch = at(entry, "vouch");
    const bad: string[] = [];
    if (!PEER_ID_RE.test(id)) bad.push("id is not a gateway name");
    else if (peers.has(id)) bad.push(`id ${id} is listed twice`);
    else if (id === self) bad.push("is this gateway itself");
    const where = originOf(at(entry, "origin"));
    if ("problem" in where) bad.push(`origin ${where.problem}`);
    else if (origins.has(where.origin))
      bad.push(`origin ${where.origin} is listed twice`);
    const pinned = keysOf(at(entry, "key"));
    if ("problem" in pinned) bad.push(pinned.problem);
    else if (pinned.keys.some((k) => kids.has(k.kid)))
      bad.push("key is already the key of another peer");
    const teams = list(vouch).flatMap((t) =>
      typeof t === "string" && TEAM_RE.test(t) ? [t.toLowerCase()] : [],
    );
    if (
      vouch !== undefined &&
      (!Array.isArray(vouch) || teams.length !== vouch.length)
    )
      bad.push("vouch is a list of org/team-slug");
    if (link !== undefined && typeof link !== "boolean")
      bad.push("link is true or false");
    if (bad.length || "problem" in where || "problem" in pinned) {
      problems.push(
        `GATEWAY_PEERS entry ${i + 1}${id ? ` (${id})` : ""}: ${bad.join("; ")}`,
      );
      continue;
    }
    origins.add(where.origin);
    for (const k of pinned.keys) kids.add(k.kid);
    peers.set(id, {
      id,
      origin: where.origin,
      keys: pinned.keys,
      vouch: teams,
      link: link !== false,
    });
  }
  return peers;
}

function boardPeersOf(
  value: unknown,
  peers: ReadonlyMap<string, Peer>,
  problems: string[],
): Map<string, readonly BoardPeer[]> {
  const boards = new Map<string, readonly BoardPeer[]>();
  if (value === undefined) return boards;
  if (!isObject(value)) {
    problems.push("GATEWAY_BOARD_PEERS is not a JSON object");
    return boards;
  }
  for (const [board, entries] of Object.entries(value)) {
    if (!BOARD_RE.test(board)) {
      problems.push(`GATEWAY_BOARD_PEERS: "${board}" is not a board name`);
      continue;
    }
    if (
      !Array.isArray(entries) ||
      !entries.length ||
      entries.length > MAX_ENTRIES_PER_BOARD
    ) {
      problems.push(
        `GATEWAY_BOARD_PEERS ${board}: a list of 1 to ${MAX_ENTRIES_PER_BOARD} entries`,
      );
      continue;
    }
    const kept: BoardPeer[] = [];
    for (const entry of entries) {
      const name = string(at(entry, "peer"));
      const team = string(at(entry, "team"));
      const link = at(entry, "link");
      const can = at(entry, "can") ?? DEFAULT_CAN;
      const peer = peers.get(name);
      const say = (problem: string) =>
        problems.push(
          `GATEWAY_BOARD_PEERS ${board} entry ${`${name} ${team}`.trim() || "?"}: ${problem}`,
        );
      const wrong =
        typeof can === "string" ? canProblem(can) : "is the board's own form";
      if (!peer) say("names a peer GATEWAY_PEERS does not hold");
      else if (!TEAM_RE.test(team)) say("team is org/team-slug");
      else if (
        kept.some((k) => k.peer === peer.id && k.team === team.toLowerCase())
      )
        say("is listed twice");
      else if (link !== undefined && typeof link !== "boolean")
        say("link is true or false");
      else if (wrong !== null || typeof can !== "string") say(`can ${wrong}`);
      else
        kept.push({
          peer: peer.id,
          team: team.toLowerCase(),
          can: can.trim(),
          link: link ?? peer.link,
        });
    }
    if (kept.length) boards.set(board, kept);
  }
  return boards;
}

/**
 * The three settings as one value: `{ id, peers, boards, problems }`. `peers` is a Map (id -> `{ id, origin, keys,
 * vouch, link }`); `boards` a Map (board -> `[{ peer, team, can, link }]`), `team` and `vouch` in lower case, `link`
 * already the effective one (the entry's, else the peer's, else true). A malformed entry is a problem and is dropped
 * from the maps: whoever starts the gateway refuses `problems`, and a Worker that runs anyway holds only entries that
 * are well formed.
 */
export function parsePeerSettings(env: Settings): PeerSettings {
  const problems: string[] = [];
  const id = env.GATEWAY_IDENTITY_ID?.trim() ?? "";
  if (id && !PEER_ID_RE.test(id))
    problems.push(
      `GATEWAY_IDENTITY_ID "${id}" is not a gateway name (lower-case letters, digits and dashes, 1 to 31)`,
    );
  const peers = peersOf(
    jsonSetting(env, "GATEWAY_PEERS", problems),
    id,
    problems,
  );
  const boards = boardPeersOf(
    jsonSetting(env, "GATEWAY_BOARD_PEERS", problems),
    peers,
    problems,
  );
  return { id: PEER_ID_RE.test(id) ? id : "", peers, boards, problems };
}

/** What is wrong with the peer settings (a list of sentences), for the launcher: none is `[]`. */
export const peerProblems = (env: Settings): readonly string[] =>
  parsePeerSettings(env).problems;

let parsed: { key: string; value: PeerSettings } | null = null;
/** The settings read from the environment, parsed again only when their text changes. */
export function peerSettings(env: Settings): PeerSettings {
  const key = `${env.GATEWAY_IDENTITY_ID ?? ""}\u0000${env.GATEWAY_PEERS ?? ""}\u0000${env.GATEWAY_BOARD_PEERS ?? ""}`;
  if (parsed?.key !== key) parsed = { key, value: parsePeerSettings(env) };
  return parsed.value;
}
