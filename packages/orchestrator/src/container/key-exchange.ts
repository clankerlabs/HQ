import { isObject } from "@clankerlabs/common/core/values";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../host/tailscale-pin.ts";

/**
 * Is a connection's key exchange the hybrid post-quantum one? Read from `tailscale status --json`.
 *
 * What the command reports, from Tailscale's own source (`ipn/ipnstate`) and changelog:
 *   - `Version` is the client's version.
 *   - Each entry of `Peer` has `Protocol`, the WireGuard session protocol of the current session
 *     with that peer: `wg-v1-ts-pqh-v1` for the hybrid handshake (ML-KEM-768 with X25519) and
 *     `wg-v1` for the standard one. It is absent when there is no session.
 *   - The field is reported from 1.106.4. The hybrid handshake itself starts at 1.106 (1.106.0 to
 *     1.106.3 use it and do not show it), and two devices use it only when BOTH run 1.106 or later.
 *
 * `--json` is read rather than the `hybrid-pq` label of `--verbose`: the label is the human
 * rendering of the same `Protocol` field, and the JSON is the form meant for programs.
 */

/** The `Protocol` of a session that used the hybrid post-quantum handshake. */
export const HYBRID_PROTOCOL = "wg-v1-ts-pqh-v1";
/** The `Protocol` of a session that used the standard WireGuard handshake. */
export const CLASSICAL_PROTOCOL = "wg-v1";
/** The first release whose `tailscale status --json` reports `Protocol`. */
const PROTOCOL_REPORTED_FROM = "1.106.4";

type KeyExchangeState =
  /** Every connection read used the hybrid handshake. */
  | "hybrid"
  /** A connection used the standard handshake. */
  | "classical"
  /** This client is older than the release that reports the protocol. */
  | "older-client"
  /** There is no connection to read: no device, a stopped client, or no session yet. */
  | "no-connection";

interface PeerExchange {
  /** The peer's device name (the first label of its DNS name). */
  name: string;
  state: "hybrid" | "classical";
}

export interface KeyExchangeReport {
  state: KeyExchangeState;
  /** This client's version (`""` when the output carried none). */
  version: string;
  /** The connections that have a session. */
  peers: PeerExchange[];
  /** One sentence: what the connection uses and, when it is not the hybrid one, what to update. */
  message: string;
}

interface StatusPeer {
  HostName?: string;
  DNSName?: string;
  Protocol?: string;
}

interface Status {
  Version?: string;
  BackendState?: string;
  Peer?: Record<string, StatusPeer> | null;
}

/**
 * Which device names a pod's tailnet hostname template stands for: `dev-{user}` is every
 * `dev-` followed by a person's name, so a developer's device finds the pod it is connected to.
 */
export function podDeviceMatcher(template: string): (name: string) => boolean {
  const re = new RegExp(
    `^${template
      .split("{user}")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[a-z0-9][a-z0-9-]*")}$`,
  );
  return (name) => re.test(name);
}

/** A field of the client's output as text: anything that is not a string reads as absent. */
const text = (v: unknown): string => (typeof v === "string" ? v : "");

const label = (name: unknown): string =>
  text(name).replace(/\.$/, "").split(".")[0] ?? "";

const peerName = (p: StatusPeer): string =>
  label(p.DNSName) || text(p.HostName) || "(unnamed)";

function parse(output: string): Status | undefined {
  try {
    const v: unknown = JSON.parse(output);
    return isObject(v) ? (v as Status) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The verdict for the output of `tailscale status --json` read ON the client whose connections
 * are asked about. With `peer`, that one device's connection; without, every connection that has
 * a session. `where` names the client for the sentence (`this device`, `the pod`).
 */
export function assessKeyExchange(
  output: string,
  opts: {
    peer?: string;
    /** Which device names `peer` stands for (default: exactly `peer`). */
    match?: (name: string) => boolean;
    where?: string;
  } = {},
): KeyExchangeReport {
  const where = opts.where ?? "this device";
  const status = parse(output);
  const version = text(status?.Version).trim();
  const none = (message: string): KeyExchangeReport => ({
    state: "no-connection",
    version,
    peers: [],
    message,
  });

  if (!status || status.BackendState !== "Running")
    return none(
      `${where} is not connected to the tailnet, so there is no connection to read: start Tailscale and run this again`,
    );

  // Only objects are peers: an output with a null or a scalar among them is read around, never thrown at.
  const all = Object.values(status.Peer ?? {}).filter(
    (p): p is StatusPeer => typeof p === "object" && p !== null,
  );
  const match = opts.match ?? ((name: string) => name === opts.peer);
  const chosen = opts.peer
    ? all.filter((p) => match(peerName(p)) || match(text(p.HostName)))
    : all;
  if (opts.peer && chosen.length === 0)
    return none(
      `${where} sees no ${opts.peer} device on the tailnet: check that the pod is up and that ${where} is on the same tailnet`,
    );

  const reported = chosen.filter((p) => text(p.Protocol) !== "");
  if (reported.length === 0) {
    // Without the field, the client's own version says what it can report.
    if (!tailscaleVersionAtLeast(version, PROTOCOL_REPORTED_FROM))
      return {
        state: "older-client",
        version,
        peers: [],
        message: tailscaleVersionAtLeast(version, TAILSCALE_MIN_VERSION)
          ? `Tailscale ${version} on ${where} uses the hybrid post-quantum key exchange with a device on ${TAILSCALE_MIN_VERSION} or later and does not show it: update Tailscale on ${where} to ${PROTOCOL_REPORTED_FROM} or later to see it`
          : `Tailscale ${version || "(unknown version)"} on ${where} uses the classical key exchange: update Tailscale on ${where} to ${PROTOCOL_REPORTED_FROM} or later`,
      };
    const first = chosen.length ? peerName(chosen[0]!) : undefined;
    return none(
      first
        ? `no connection to ${chosen.map(peerName).join(", ")} yet: open one (tailscale ping ${first}) and run this again`
        : `no device is connected to ${where} yet: open a connection and run this again`,
    );
  }

  const peers: PeerExchange[] = reported.map((p) => ({
    name: peerName(p),
    state: p.Protocol === HYBRID_PROTOCOL ? "hybrid" : "classical",
  }));
  const classical = peers.filter((p) => p.state === "classical");
  if (classical.length === 0)
    return {
      state: "hybrid",
      version,
      peers,
      message: `${peers.map((p) => p.name).join(", ")}: hybrid post-quantum key exchange (ML-KEM-768 with X25519)`,
    };

  // The standard handshake runs when either end is older than the minimum: say which end to update.
  const names = classical.map((p) => p.name).join(", ");
  const ownIsCurrent = tailscaleVersionAtLeast(version, TAILSCALE_MIN_VERSION);
  return {
    state: "classical",
    version,
    peers,
    message: ownIsCurrent
      ? `${names}: classical key exchange, so that device runs a Tailscale older than ${TAILSCALE_MIN_VERSION}: update Tailscale on ${names} to ${TAILSCALE_MIN_VERSION} or later`
      : `${names}: classical key exchange, and Tailscale ${version} on ${where} is older than ${TAILSCALE_MIN_VERSION}: update Tailscale on ${where} (and on ${names} if it is older too) to ${TAILSCALE_MIN_VERSION} or later`,
  };
}
