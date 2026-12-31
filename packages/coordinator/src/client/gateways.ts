// More than one gateway: a person in two teams holds a sign-in on each team's gateway, and a board is
// named by the gateway it lives on. This file is the address rules, plain functions the CLI and the MCP
// server share (the saved sign-ins and whose token goes where are in credentials.ts, beside credentials.json).
//
// The rule underneath all of it: a token belongs to the gateway that minted it and is sent there and
// nowhere else. The home gateway's token (GATEWAY_TOKEN, `--token-stdin`, the saved login of the
// default server) is never the answer for another origin. And it is sent over https only, or over
// plain http to this machine (cleartextProblem).

const BOARD_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** `https://host[:port]` of a server text, or null: only http(s), no sign-in in the address, no path. */
export function originOf(text: unknown): string | null {
  let u: URL;
  try {
    u = new URL(String(text));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || !u.hostname) return null;
  return u.origin;
}

/** A host of this machine: localhost, 127.0.0.0/8 or ::1 (as a URL's hostname gives it). */
export function isLoopback(hostname: unknown): boolean {
  const h = String(hostname ?? "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return (
    h === "localhost" ||
    h === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

/**
 * Why a secret (a gateway token, a GitHub token) may not be sent to `url`, or null when it may: over
 * https, or over plain http to this machine only. Anyone on the path reads plain http.
 */
export function cleartextProblem(url: string | URL): string | null {
  let u: URL;
  try {
    u = new URL(String(url));
  } catch {
    return null;
  }
  if (u.protocol !== "http:" || isLoopback(u.hostname)) return null;
  return `${u.origin} is plain http: a token goes to a gateway over https only (or over http to this machine: localhost, 127.0.0.0/8, ::1)`;
}

/** Do two server texts name the same gateway? (The scheme, host and port decide; a trailing slash does not.) */
export function sameServer(a: string, b: string): boolean {
  const x = originOf(a);
  const y = originOf(b);
  return x !== null && x === y;
}

/** Where a board is: its gateway, its name there, and whether that gateway is the default one. */
export interface BoardAddress {
  server: string;
  board: string;
  home: boolean;
}

/**
 * The board an address names, and the gateway it lives on.
 *
 *   ops                              a board of the default gateway
 *   ops@https://api.acme.example     a board of another gateway
 *   https://api.acme.example/b/ops   the address `hq board url` prints
 *
 * -> {server, board, home}: `home` is true when the gateway is the default one (or the address names none).
 * Throws an Error that says what is wrong and what to write.
 */
export function parseBoardAddress(
  text: string,
  { server = "" }: { server?: string } = {},
): BoardAddress {
  const raw = text.trim();
  const fix =
    "write a board name (ops), a board on another gateway as ops@https://host, or the address `hq board url` prints";
  if (!raw) throw new Error(`no board named: ${fix}`);
  let name = raw;
  let target: string | null = null;
  if (/^https?:\/\//i.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`"${raw}" is not a board address: ${fix}`);
    }
    const m = /^\/b\/([^/]+)\/?$/.exec(u.pathname);
    if (!m || u.search || u.hash)
      throw new Error(
        `"${raw}" is not a board address (it should end in /b/<board>): ${fix}`,
      );
    name = decodeURIComponent(m[1] ?? "");
    target = u.origin;
    if (originOf(raw) === null)
      throw new Error(`"${raw}" is not a board address: ${fix}`);
  } else if (raw.includes("@")) {
    const at = raw.indexOf("@");
    name = raw.slice(0, at);
    target = originOf(raw.slice(at + 1));
    if (target === null)
      throw new Error(
        `"${raw.slice(at + 1)}" is not a gateway address (https://host): ${fix}`,
      );
  }
  name = name.toLowerCase();
  if (!BOARD_NAME.test(name))
    throw new Error(
      `"${name}" is not a board name (lower-case letters, digits and dashes): ${fix}`,
    );
  const base = originOf(server) ?? server.replace(/\/+$/, "");
  if (target === null) return { server: base, board: name, home: true };
  return { server: target, board: name, home: target === originOf(server) };
}
