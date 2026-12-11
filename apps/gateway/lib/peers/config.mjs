// What this gateway is told about its peers: who it is (GATEWAY_IDENTITY_ID), the gateways it pins by
// public key (GATEWAY_PEERS) and the peer teams that may use a board (GATEWAY_BOARD_PEERS). The host spec
// writes all three (`gateway.identity`, `gateway.peers`, `gateway.boardPeers`); this file reads them.
//
// Import-free: the launcher (lib/gate.mjs, which refuses a malformed setting before the server starts) and
// the Worker (src/peers.js, which reads it on every request) both use it, so a setting is judged the same
// way in both places. Nothing here holds a secret: the private key is a separate binding (token.mjs).

/** A gateway's name for its peers: lower-case letters, digits and dashes, 1 to 31 (the shape of an id in `GATEWAYS`). */
const PEER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** A public key as a peer's entry writes it: `ed25519:` and the 32 raw bytes in base64url. */
const PEER_KEY_RE = /^ed25519:[A-Za-z0-9_-]{43}$/;
/** `org/team-slug`, the team as GitHub addresses it. */
const TEAM_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const BOARD_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** What a peer's person may do on a board unless the entry says less. Never more, and never `manage`. */
export const DEFAULT_CAN = "*=read,post,react,label";
const CAN_PERMISSIONS = new Set(["read", "post", "react", "label"]);
const CAN_CHANNEL = /^(?:\*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?)$/;

/** The most peers one gateway talks to and the most entries one board lists. */
const MAX_PEERS = 50;
const MAX_ENTRIES_PER_BOARD = 50;

/** Is this a loopback address (an address, never a name that merely starts like one)? */
const loopback = (host) => host === "localhost" || host === "[::1]" || /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host);

/** The origin of an address as the setting must write it, or a reason it is not one. https; http only on this machine. */
function originOf(text) {
  let u;
  try {
    u = new URL(String(text));
  } catch {
    return { problem: "is not an address" };
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u.hostname))) return { problem: "is not an https address (http only on this machine, for a test)" };
  if (u.username || u.password) return { problem: "holds a login" };
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return { problem: "is more than an origin (no path, query or fragment)" };
  return { origin: u.origin };
}

/** What is wrong with a ceiling in the board's own form (`*=read,post`), or null. Never `manage`, `all` or `sync`. */
export function canProblem(can) {
  const entries = String(can)
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  if (!entries.length) return "lists nothing";
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at < 1) return `entry "${entry}" is channel=permissions, like *=read,post`;
    if (!CAN_CHANNEL.test(entry.slice(0, at).trim())) return `entry "${entry}" names no channel`;
    const perms = entry
      .slice(at + 1)
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (!perms.length) return `entry "${entry}" lists no permission`;
    for (const p of perms) if (!CAN_PERMISSIONS.has(p)) return `"${p}" is not a permission a peer's person may hold (read, post, react, label)`;
  }
  return null;
}

/** The key a pin carries: its `kid` (the first 12 characters of the public key) and `x` (the key, base64url). */
const keyOf = (pin) => ({ kid: pin.slice("ed25519:".length, "ed25519:".length + 12), x: pin.slice("ed25519:".length) });

function parseJson(text, name, problems, kind) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (kind === "array" ? Array.isArray(value) : value && typeof value === "object" && !Array.isArray(value)) return value;
    problems.push(`${name} is not a JSON ${kind === "array" ? "list" : "object"}`);
  } catch {
    problems.push(`${name} is not JSON`);
  }
  return null;
}

/**
 * The three settings as one value: `{ id, peers, boards, problems }`. `peers` is a Map (id -> `{ id, origin, keys,
 * vouch, link }`); `boards` a Map (board -> `[{ peer, team, can, link }]`), `team` and `vouch` in lower case, `link`
 * already the effective one (the entry's, else the peer's, else true). A malformed entry is a problem and is dropped
 * from the maps: whoever starts the gateway refuses `problems`, and a Worker that runs anyway holds only entries that
 * are well formed.
 */
export function parsePeerSettings(env) {
  const problems = [];
  const id = String(env?.GATEWAY_IDENTITY_ID ?? "").trim();
  if (id && !PEER_ID_RE.test(id)) problems.push(`GATEWAY_IDENTITY_ID "${id}" is not a gateway name (lower-case letters, digits and dashes, 1 to 31)`);
  const peers = new Map();
  const list = parseJson(env?.GATEWAY_PEERS, "GATEWAY_PEERS", problems, "array") ?? [];
  if (list.length > MAX_PEERS) problems.push(`GATEWAY_PEERS names ${list.length} peers, at most ${MAX_PEERS}`);
  const origins = new Set();
  const kids = new Set();
  for (const [i, p] of list.slice(0, MAX_PEERS).entries()) {
    const at = `GATEWAY_PEERS entry ${i + 1}${typeof p?.id === "string" ? ` (${p.id})` : ""}`;
    const bad = [];
    if (typeof p?.id !== "string" || !PEER_ID_RE.test(p.id)) bad.push("id is not a gateway name");
    else if (peers.has(p.id)) bad.push(`id ${p.id} is listed twice`);
    else if (p.id === id) bad.push("is this gateway itself");
    const o = originOf(p?.origin);
    if (o.problem) bad.push(`origin ${o.problem}`);
    else if (origins.has(o.origin)) bad.push(`origin ${o.origin} is listed twice`);
    const pins = (typeof p?.key === "string" ? [p.key] : Array.isArray(p?.key) ? p.key : []).filter((k) => typeof k === "string");
    if (!pins.length || pins.length > 2 || pins.length !== (Array.isArray(p?.key) ? p.key.length : 1)) bad.push("key is one `ed25519:` public key, or a list of two while one is replaced");
    else if (!pins.every((k) => PEER_KEY_RE.test(k))) bad.push("key is not `ed25519:` and 43 base64url characters");
    const keys = bad.length ? [] : pins.map(keyOf);
    if (!bad.length && new Set(keys.map((k) => k.kid)).size !== keys.length) bad.push("key lists the same key twice");
    if (!bad.length && keys.some((k) => kids.has(k.kid))) bad.push("key is already the key of another peer");
    const vouch = Array.isArray(p?.vouch) ? p.vouch : p?.vouch === undefined ? [] : null;
    if (vouch === null || vouch.some((t) => typeof t !== "string" || !TEAM_RE.test(t))) bad.push("vouch is a list of org/team-slug");
    if (p?.link !== undefined && typeof p.link !== "boolean") bad.push("link is true or false");
    if (bad.length) {
      problems.push(`${at}: ${bad.join("; ")}`);
      continue;
    }
    origins.add(o.origin);
    for (const k of keys) kids.add(k.kid);
    peers.set(p.id, { id: p.id, origin: o.origin, keys, vouch: vouch.map((t) => t.toLowerCase()), link: p.link !== false });
  }
  const boards = new Map();
  const map = parseJson(env?.GATEWAY_BOARD_PEERS, "GATEWAY_BOARD_PEERS", problems, "object") ?? {};
  for (const [board, entries] of Object.entries(map)) {
    if (!BOARD_RE.test(board)) {
      problems.push(`GATEWAY_BOARD_PEERS: "${board}" is not a board name`);
      continue;
    }
    if (!Array.isArray(entries) || !entries.length || entries.length > MAX_ENTRIES_PER_BOARD) {
      problems.push(`GATEWAY_BOARD_PEERS ${board}: a list of 1 to ${MAX_ENTRIES_PER_BOARD} entries`);
      continue;
    }
    const kept = [];
    for (const e of entries) {
      const at = `GATEWAY_BOARD_PEERS ${board} entry ${typeof e?.peer === "string" ? `${e.peer} ${e?.team ?? ""}`.trim() : "?"}`;
      const peer = typeof e?.peer === "string" ? peers.get(e.peer) : undefined;
      if (!peer) problems.push(`${at}: names a peer GATEWAY_PEERS does not hold`);
      else if (typeof e.team !== "string" || !TEAM_RE.test(e.team)) problems.push(`${at}: team is org/team-slug`);
      else if (kept.some((k) => k.peer === peer.id && k.team === e.team.toLowerCase())) problems.push(`${at}: is listed twice`);
      else if (e.link !== undefined && typeof e.link !== "boolean") problems.push(`${at}: link is true or false`);
      else if (e.can !== undefined && (typeof e.can !== "string" || canProblem(e.can))) problems.push(`${at}: can ${typeof e.can === "string" ? canProblem(e.can) : "is the board's own form"}`);
      else kept.push({ peer: peer.id, team: e.team.toLowerCase(), can: e.can === undefined ? DEFAULT_CAN : String(e.can).trim(), link: e.link ?? peer.link });
    }
    if (kept.length) boards.set(board, kept);
  }
  return { id: PEER_ID_RE.test(id) ? id : "", peers, boards, problems };
}

/** What is wrong with the peer settings (a list of sentences), for the launcher: none is `[]`. */
export const peerProblems = (env) => parsePeerSettings(env).problems;

let parsed = { key: null, value: null };
/** The settings read from the environment, parsed again only when their text changes. */
export function peerSettings(env) {
  const key = `${env?.GATEWAY_IDENTITY_ID ?? ""}\u0000${env?.GATEWAY_PEERS ?? ""}\u0000${env?.GATEWAY_BOARD_PEERS ?? ""}`;
  if (parsed.key !== key) parsed = { key, value: parsePeerSettings(env) };
  return parsed.value;
}
