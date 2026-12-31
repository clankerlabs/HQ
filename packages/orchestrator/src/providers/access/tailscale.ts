import type { HostSpec } from "../../schema/host.ts";
import { tailscaleHostname } from "../../host/layout.ts";
import type { FetchLike } from "../ingress/cloudflare-tunnel.ts";

/**
 * `access.provider: tailscale` — RUNNER SIDE ONLY. Nothing here is a Pulumi
 * resource and nothing here goes into cloud-init.
 *
 * The OAuth CLIENT (id + secret) never goes into `userData`: Hetzner user
 * data is readable from the metadata endpoint by any process on the server
 * and is stored in Pulumi state as a plain input, so a long-lived credential
 * with `devices:write` on the whole tailnet would sit in two places it has no
 * reason to be. Instead the runner exchanges the client for a short-lived
 * access token, mints ONE tagged, single-use, pre-authorised key that
 * expires in an hour, and hands that key to the converge over SSH. The host
 * ever sees only a key that can join once as its own tag.
 *
 * Device PRUNE: a rebuilt host re-joins under the same name and Tailscale
 * disambiguates with `-N`, so the tailnet grows `<host>`, `<host>-1`, `<host>-7`.
 * The prune matches the host's device name EXACTLY or with a `-N` suffix —
 * never a prefix: `startswith("<host>")` would also match `<host>-gateway`,
 * or a container named after the host. Historical registrations are deleted only after `staleDays`,
 * except for an explicitly offline registration under the host's exact name,
 * which is safe to remove immediately.
 */
const OAUTH_TOKEN_URL = "https://api.tailscale.com/api/v2/oauth/token";
export const KEYS_URL = "https://api.tailscale.com/api/v2/tailnet/-/keys";
export const DEVICES_URL = "https://api.tailscale.com/api/v2/tailnet/-/devices";
export const DEVICE_URL = (id: string) =>
  `https://api.tailscale.com/api/v2/device/${encodeURIComponent(id)}`;

export const PREAUTH_KEY_TTL_SECONDS = 3600;
const DEFAULT_STALE_DAYS = 14;

export interface TailscaleClient {
  fetch: FetchLike;
  clientId: string;
  clientSecret: string;
}

export async function accessToken(c: TailscaleClient): Promise<string> {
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

/** The request body for a minted key — exported so a test pins single-use, non-ephemeral, pre-authorised, tagged, TTL. */
export function preauthKeyRequest(tag: string, description: string) {
  return {
    capabilities: {
      devices: {
        create: {
          reusable: false,
          ephemeral: false,
          preauthorized: true,
          tags: [tag],
        },
      },
    },
    expirySeconds: PREAUTH_KEY_TTL_SECONDS,
    description,
  };
}

/**
 * Mint a tagged pre-auth key for `spec`'s host device. NON-ephemeral on
 * purpose: an ephemeral device is removed the moment it goes offline, so a
 * reboot would delete the record while tailscaled is down and the host would
 * fall off the tailnet for good.
 */
export async function mintHostAuthKey(
  spec: HostSpec,
  c: TailscaleClient,
): Promise<string> {
  const ts = spec.access.tailscale;
  if (spec.access.provider !== "tailscale" || !ts)
    throw new Error("mintHostAuthKey needs `access.provider: tailscale`");
  const token = await accessToken(c);
  const res = await c.fetch(KEYS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(
      preauthKeyRequest(ts.tag, `orchestrator host ${spec.id} converge`),
    ),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale key creation failed: HTTP ${res.status} ${text.trim().slice(0, 300)} — the OAuth client must be allowed to mint ${ts.tag} keys (auth_keys write)`,
    );
  const key = (JSON.parse(text) as { key?: string }).key;
  if (!key) throw new Error("Tailscale key creation returned no key");
  return key;
}

/**
 * A tagged, single-use, pre-authorised, NON-ephemeral key for ONE device that is none of the host's own
 * (the gateway's device of `ingress.provider: tailnet`, `providers/ingress/tailnet.ts`): the same request as
 * the host's, with the tag the caller names. Non-ephemeral for the host's reason: a restart must not
 * delete the record of a device whose state is kept.
 */
export async function mintTaggedAuthKey(
  c: TailscaleClient,
  tag: string,
  description: string,
): Promise<string> {
  const token = await accessToken(c);
  const res = await c.fetch(KEYS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(preauthKeyRequest(tag, description)),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale key creation failed: HTTP ${res.status} ${text.trim().slice(0, 300)} — the OAuth client must be allowed to mint ${tag} keys (auth_keys write)`,
    );
  const key = (JSON.parse(text) as { key?: string }).key;
  if (!key) throw new Error("Tailscale key creation returned no key");
  return key;
}

/** Every device of the tailnet the OAuth client may read (`devices:core` read). */
export async function readTailnetDevices(
  c: TailscaleClient,
): Promise<TailnetDevice[]> {
  const token = await accessToken(c);
  const res = await c.fetch(DEVICES_URL, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale device list failed: HTTP ${res.status} — the OAuth client must be allowed to read devices (devices:core read)`,
    );
  return devicesOf(text);
}

/** How long a runner's join key lives: it is used once, seconds after it is minted. */
const RUNNER_KEY_TTL_SECONDS = 600;

/**
 * The request body for the RUNNER's key — exported so a test pins the
 * difference from the host's: EPHEMERAL (the node is deleted the moment it
 * goes offline — a job that is cancelled leaves nothing behind),
 * single-use, pre-authorised, the SAME tag as the host (so the tailnet ACL
 * that lets the host's tag reach itself is the only rule needed), ten
 * minutes.
 */
export function runnerKeyRequest(tag: string, description: string) {
  return {
    capabilities: {
      devices: {
        create: {
          reusable: false,
          ephemeral: true,
          preauthorized: true,
          tags: [tag],
        },
      },
    },
    expirySeconds: RUNNER_KEY_TTL_SECONDS,
    description,
  };
}

/**
 * Mint the key the runner joins with for one job (host/tailnet.ts).
 * Ephemeral by default; `{ ephemeral: false }` is the fallback when the
 * tailnet refuses an ephemeral key (some policies do: HTTP 400): the node is then deleted by name after the
 * logout (`removeNamedDevices`). The API's own message is in the error.
 */
export async function mintRunnerAuthKey(
  spec: HostSpec,
  c: TailscaleClient,
  opts: { ephemeral?: boolean } = {},
): Promise<string> {
  const ts = spec.access.tailscale;
  if (spec.access.provider !== "tailscale" || !ts)
    throw new Error("mintRunnerAuthKey needs `access.provider: tailscale`");
  const ephemeral = opts.ephemeral !== false;
  // Letters, digits, spaces and hyphens only: the API answers 400
  // "description had invalid characters" to anything else.
  const body = runnerKeyRequest(
    ts.tag,
    `orchestrator host ${spec.id} runner ${ephemeral ? "ephemeral" : "single-use"}`,
  );
  body.capabilities.devices.create.ephemeral = ephemeral;
  const token = await accessToken(c);
  const res = await c.fetch(KEYS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale runner key creation (${ephemeral ? "ephemeral" : "non-ephemeral"}) failed: HTTP ${res.status} ${text.trim().slice(0, 300)} — the OAuth client must be allowed to mint ${ts.tag} keys (auth_keys write)`,
    );
  const key = (JSON.parse(text) as { key?: string }).key;
  if (!key) throw new Error("Tailscale runner key creation returned no key");
  return key;
}

export interface TailnetDevice {
  id: string;
  /** FQDN, `host.tailnet.ts.net`. */
  name: string;
  hostname?: string;
  /** Tailnet IPv4/IPv6 addresses currently assigned to the device. */
  addresses?: string[];
  /** Whether the device is currently connected to the tailnet. */
  online?: boolean;
  /** What the API now reports in place of `online`. */
  connectedToControl?: boolean;
  lastSeen?: string;
  tags?: string[];
}

/** A device list as the API sends it, with `online` filled from `connectedToControl` where only that is sent. */
export function devicesOf(body: string): TailnetDevice[] {
  const devices =
    (JSON.parse(body) as { devices?: TailnetDevice[] }).devices ?? [];
  return devices.map((d) =>
    d.online === undefined && d.connectedToControl !== undefined
      ? { ...d, online: d.connectedToControl }
      : d,
  );
}

/** The device-name predicate: exactly `hostname`, or `hostname-N`. Never a prefix. */
export function isHostDeviceName(
  hostname: string,
  deviceName: string,
): boolean {
  const label = deviceName.split(".")[0] ?? deviceName;
  if (label === hostname) return true;
  if (!label.startsWith(`${hostname}-`)) return false;
  return /^\d+$/.test(label.slice(hostname.length + 1));
}

/**
 * What the OTHER pods of a host hold on the tailnet: the device ids their records name and
 * the device names they were given. Read from the host's records, never guessed.
 */
export interface DeviceClaims {
  ids: ReadonlySet<string>;
  /** First labels of the other pods' device names (`dev-al-2`). */
  names: ReadonlySet<string>;
}

export const NO_DEVICE_CLAIMS: DeviceClaims = {
  ids: new Set(),
  names: new Set(),
};

/**
 * Is `device` a registration of the pod named `hostname`? The exact name, or the `-N` suffix
 * Tailscale appends when the name is registered again before the old record is gone — and the
 * suffix form only when the device is not another pod's:
 *
 *   - another pod's record names its id, or its name is the other pod's own device name
 *     (login `al-2`'s pod is `dev-al-2`: the `-2` is a login, not a duplicate of `dev-al`);
 *   - the machine reports a hostname of its own that is not ours.
 *
 * Without claims the pattern alone decides, as before.
 */
export function isOwnDeviceRegistration(
  hostname: string,
  device: TailnetDevice,
  claims: DeviceClaims = NO_DEVICE_CLAIMS,
): boolean {
  if (!isHostDeviceName(hostname, device.name)) return false;
  const label = device.name.split(".")[0] ?? device.name;
  if (label === hostname) return true;
  if (claims.ids.has(device.id)) return false;
  if (claims.names.has(label)) return false;
  if (device.hostname !== undefined && device.hostname !== hostname)
    return false;
  return true;
}

/** Pure selection, exported for the test: which of `devices` the prune would delete `now`. */
export function selectStaleHostDevices(
  spec: HostSpec,
  devices: TailnetDevice[],
  now: Date,
  staleDays = DEFAULT_STALE_DAYS,
): TailnetDevice[] {
  const hostname = tailscaleHostname(spec);
  const cutoff = now.getTime() - staleDays * 86_400_000;
  return devices.filter((d) => {
    const label = d.name.split(".")[0] ?? d.name;
    if (!isHostDeviceName(hostname, d.name)) return false;
    // A rebuilt host can leave a recently-seen, offline registration under
    // the exact name while Tailscale gives the live replacement a `-N`
    // suffix. Remove only that exact offline record immediately; do not
    // apply this exception to suffixed or merely unreported devices.
    if (d.online === false && label === hostname) return true;
    const seen = d.lastSeen ? Date.parse(d.lastSeen) : NaN;
    // "never seen" is stale; an unparseable timestamp is NOT (learned nothing ≠ safe to delete).
    if (d.lastSeen && Number.isNaN(seen)) return false;
    return !d.lastSeen || seen < cutoff;
  });
}

/** Every registration of the host's own names, exact or suffixed, removed during a hostname repair. */
export function selectHostDevicesForRepair(
  spec: HostSpec,
  devices: TailnetDevice[],
): TailnetDevice[] {
  const hostnames = [tailscaleHostname(spec), spec.namePrefix];
  return devices.filter((d) =>
    hostnames.some((hostname) => isHostDeviceName(hostname, d.name)),
  );
}

export interface PruneResult {
  deleted: TailnetDevice[];
  failed: TailnetDevice[];
}

async function listTailnetDevices(
  c: TailscaleClient,
): Promise<{ token: string; devices: TailnetDevice[] }> {
  const token = await accessToken(c);
  const res = await c.fetch(DEVICES_URL, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`Tailscale device list failed: HTTP ${res.status}`);
  return {
    token,
    devices: devicesOf(text),
  };
}

async function deleteTailnetDevices(
  c: TailscaleClient,
  token: string,
  devices: TailnetDevice[],
  log: (s: string) => void,
): Promise<PruneResult> {
  const result: PruneResult = { deleted: [], failed: [] };
  for (const d of devices) {
    const del = await c.fetch(DEVICE_URL(d.id), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (del.ok) {
      result.deleted.push(d);
      log(
        `pruned stale tailnet device ${d.name} (last seen ${d.lastSeen ?? "never"})`,
      );
    } else {
      result.failed.push(d);
      log(`failed to delete tailnet device ${d.name}: HTTP ${del.status}`);
    }
  }
  return result;
}

/**
 * Remove every registration in the host's exact/suffixed name families before
 * a hostname repair. This intentionally includes an online suffixed node:
 * leaving it registered makes the next `tailscale up --hostname=<exact>` become
 * another suffix.
 */
export async function removeHostDevicesForRepair(
  spec: HostSpec,
  c: TailscaleClient,
  opts: { log?: (s: string) => void } = {},
): Promise<PruneResult> {
  const { token, devices } = await listTailnetDevices(c);
  return deleteTailnetDevices(
    c,
    token,
    selectHostDevicesForRepair(spec, devices),
    opts.log ?? (() => {}),
  );
}

/** Remove only the explicitly named registrations supplied by an operator. */
export async function removeNamedDevices(
  names: readonly string[],
  c: TailscaleClient,
  opts: { log?: (s: string) => void } = {},
): Promise<PruneResult> {
  const wanted = new Set(names.map((name) => name.split(".")[0]!));
  const { token, devices } = await listTailnetDevices(c);
  return deleteTailnetDevices(
    c,
    token,
    devices.filter((d) => wanted.has(d.name.split(".")[0]!)),
    opts.log ?? (() => {}),
  );
}

export async function pruneStaleHostDevices(
  spec: HostSpec,
  c: TailscaleClient,
  opts: { now?: Date; staleDays?: number; log?: (s: string) => void } = {},
): Promise<PruneResult> {
  const log = opts.log ?? (() => {});
  const { token, devices } = await listTailnetDevices(c);
  const stale = selectStaleHostDevices(
    spec,
    devices,
    opts.now ?? new Date(),
    opts.staleDays,
  );
  return deleteTailnetDevices(c, token, stale, log);
}

/** The tailnet's policy file as JSON (`policy_file` read scope on the OAuth client). */
export async function readTailnetPolicy(
  c: TailscaleClient,
): Promise<Record<string, unknown>> {
  const token = await accessToken(c);
  const res = await c.fetch("https://api.tailscale.com/api/v2/tailnet/-/acl", {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `Tailscale policy read failed: HTTP ${res.status} — the OAuth client needs the policy_file read scope`,
    );
  return JSON.parse(text) as Record<string, unknown>;
}
