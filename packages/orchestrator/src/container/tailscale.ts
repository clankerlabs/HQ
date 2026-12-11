import { usesPrivateNetwork } from "../providers/access/index.js";
import type { HostSpec } from "../schema/host.js";
import { secretName } from "../schema/refs.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import {
  isHostDeviceName,
  isOwnDeviceRegistration,
  NO_DEVICE_CLAIMS,
  devicesOf,
  preauthKeyRequest,
  type DeviceClaims,
  type TailnetDevice,
} from "../providers/access/tailscale.js";
import { hostDir } from "../host/layout.js";
import { shellQuote } from "../host/converge.js";

/**
 * The container's Tailscale device — RUNNER SIDE, like the host's
 * (`providers/access/tailscale.ts`): mint one tagged, single-use,
 * pre-authorised key per provision and hand it to the container as
 * `TAILSCALE_AUTH_KEY`; the tailnet state volume keeps the node key across
 * restarts, so a used key on a later boot is harmless.
 *
 * DEVICE MATCHING IS EXACT. A name that merely CONTAINS or STARTS WITH
 * `dev-<user>` is not a match, so removing `dev-al` cannot remove
 * `dev-alice`, and `alice-repoA` stays distinct from `alice-repoAB`.
 * A device is the container's iff
 * its first label is the rendered hostname exactly, or that name with the
 * `-N` suffix Tailscale appends when a name is re-registered before the old
 * record is gone. `isHostDeviceName` is that predicate; it is shared with
 * the host prune so the two can never disagree.
 */
const OAUTH_TOKEN_URL = "https://api.tailscale.com/api/v2/oauth/token";
const KEYS_URL = "https://api.tailscale.com/api/v2/tailnet/-/keys";
const DEVICES_URL = "https://api.tailscale.com/api/v2/tailnet/-/devices";
const DEVICE_URL = (id: string) =>
  `https://api.tailscale.com/api/v2/device/${encodeURIComponent(id)}`;

export interface TailscaleClient {
  fetch: FetchLike;
  clientId: string;
  clientSecret: string;
}

export function tailscaleClient(
  spec: HostSpec,
  secrets: Record<string, string>,
  fetch: FetchLike,
): TailscaleClient | undefined {
  const ts = spec.access.tailscale;
  if (!usesPrivateNetwork(spec) || !ts) return undefined;
  const clientId = secrets[secretName(ts.oauthFrom.clientId)];
  const clientSecret = secrets[secretName(ts.oauthFrom.clientSecret)];
  if (!clientId || !clientSecret)
    throw new Error(
      `host ${spec.id}: the Tailscale OAuth client (${secretName(ts.oauthFrom.clientId)} / ${secretName(ts.oauthFrom.clientSecret)}) is not resolved`,
    );
  return { fetch, clientId, clientSecret };
}

async function accessToken(c: TailscaleClient): Promise<string> {
  const res = await c.fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `client_id=${encodeURIComponent(c.clientId)}&client_secret=${encodeURIComponent(c.clientSecret)}`,
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale OAuth token exchange failed: HTTP ${res.status} — check the client id/secret and scopes (auth_keys write, devices write)`,
    );
  const token = (JSON.parse(text) as { access_token?: string }).access_token;
  if (!token)
    throw new Error("Tailscale OAuth token exchange returned no access_token");
  return token;
}

/** The container's device-name predicate: `name.split('.')[0] === hostname || /^hostname-\d+$/`. */
export function isContainerDeviceName(
  hostname: string,
  deviceName: string,
): boolean {
  return isHostDeviceName(hostname, deviceName);
}

/**
 * Pure selection, exported for the behavioural test. With the other pods' claims a
 * `-N` registration another pod holds is never selected.
 */
export function selectContainerDevices(
  hostname: string,
  devices: readonly TailnetDevice[],
  claims: DeviceClaims = NO_DEVICE_CLAIMS,
): TailnetDevice[] {
  return devices.filter((d) => isOwnDeviceRegistration(hostname, d, claims));
}

export type { DeviceClaims };
export { NO_DEVICE_CLAIMS };

/**
 * What the OTHER pods of this host hold on the tailnet: each record's device id and device name.
 * The script prints `pod-claim=<project>:<hostname>:<deviceId>` for every v2 record but the
 * project's own (`EXCEPT`); the device id is empty for a record written before ids were kept.
 */
export function deviceClaimsScript(
  spec: HostSpec,
  exceptProject: string,
): string {
  return `set -u
EXCEPT=${shellQuote(exceptProject)}
for f in ${shellQuote(`${hostDir(spec)}/containers`)}/*/container.json; do
  [ -f "$f" ] || continue
  p=$(basename "$(dirname "$f")")
  [ "$p" = "$EXCEPT" ] && continue
  jq -r --arg p "$p" 'select(.v == 2) | "pod-claim=\\($p):\\(.pod.tailscaleHostname // ""):\\(.pod.tailscaleDeviceId // "")"' "$f" 2>/dev/null || true
done
`;
}

export function parseDeviceClaims(output: string): DeviceClaims {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const m of output.matchAll(
    /^pod-claim=([^:\n]*):([^:\n]*):([^:\n]*)$/gm,
  )) {
    if (m[2]) names.add(m[2]);
    if (m[3]) ids.add(m[3]);
  }
  return { ids, names };
}

/** Read all exact/suffixed registrations for a container hostname. */
export async function listContainerDevices(
  hostname: string,
  c: TailscaleClient,
  claims: DeviceClaims = NO_DEVICE_CLAIMS,
): Promise<TailnetDevice[]> {
  const token = await accessToken(c);
  const res = await c.fetch(DEVICES_URL, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale device list failed for "${hostname}": HTTP ${res.status}`,
    );
  const devices = devicesOf(text);
  return selectContainerDevices(hostname, devices, claims);
}

/** The tag a pod's device joins with: `podTag`, else the host's own `tag`. */
export function podTag(ts: {
  tag: string;
  podTag?: string | undefined;
}): string {
  return ts.podTag ?? ts.tag;
}

export async function mintContainerAuthKey(
  spec: HostSpec,
  c: TailscaleClient,
  description: string,
): Promise<string> {
  const ts = spec.access.tailscale;
  if (!usesPrivateNetwork(spec) || !ts)
    throw new Error("mintContainerAuthKey needs `access.provider: tailscale`");
  const token = await accessToken(c);
  const res = await c.fetch(KEYS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(preauthKeyRequest(podTag(ts), description)),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale key creation failed: HTTP ${res.status} — the OAuth client must be allowed to mint ${podTag(ts)} keys (auth_keys write)`,
    );
  const key = (JSON.parse(text) as { key?: string }).key;
  if (!key) throw new Error("Tailscale key creation returned no key");
  return key;
}

export interface RemoveDevicesResult {
  removed: TailnetDevice[];
  failed: TailnetDevice[];
}

/**
 * Delete the devices that ARE this container, nothing else: the device its record names by
 * id (whatever it is called now), and the duplicates of its own name (exact or `-N`) that no
 * other pod's record claims (with an id recorded, only the offline ones). A device another pod's
 * record names is never deleted, by any rule.
 */
export async function removeContainerDevices(
  hostname: string,
  c: TailscaleClient,
  opts: {
    log?: (line: string) => void;
    keep?: (d: TailnetDevice) => boolean;
    /** The device id this pod's record holds. */
    deviceId?: string | undefined;
    /** What the other pods' records hold (`parseDeviceClaims`). */
    claims?: DeviceClaims | undefined;
  } = {},
): Promise<RemoveDevicesResult> {
  const log = opts.log ?? (() => {});
  const token = await accessToken(c);
  const res = await c.fetch(DEVICES_URL, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`Tailscale device list failed: HTTP ${res.status}`);
  const devices = devicesOf(text);
  const result: RemoveDevicesResult = { removed: [], failed: [] };
  const claims = opts.claims ?? NO_DEVICE_CLAIMS;
  // The record's id is the authority. Another host of the same tailnet can hold a pod of the same login under
  // the same name, so with an id a device matched by NAME alone goes only when it is offline (a leftover of ours);
  // a live one is someone else's. A record from before ids were kept has only the name to go by.
  const ours = devices.filter(
    (d) =>
      !claims.ids.has(d.id) &&
      ((opts.deviceId !== undefined && d.id === opts.deviceId) ||
        (isOwnDeviceRegistration(hostname, d, claims) &&
          (opts.deviceId === undefined || d.online === false))),
  );
  for (const d of ours) {
    if (opts.keep?.(d)) {
      log(`keeping tailnet device ${d.name}`);
      continue;
    }
    const del = await c.fetch(DEVICE_URL(d.id), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    // Gone between the list and the delete is gone: the device is what was asked for.
    if (del.ok || del.status === 404) {
      result.removed.push(d);
      log(`removed tailnet device ${d.name}`);
    } else {
      result.failed.push(d);
      log(`failed to remove tailnet device ${d.name}: HTTP ${del.status}`);
    }
  }
  return result;
}
