// The settings of the server, read from an environment, and why a set of them may not start. Each list names what
// `gateway-server serve` passes on to the Worker, and how: as text in the rendered config, or as a secret.
import { createPrivateKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parsePeerSettings } from "../peers/config.ts";
import { gateProblem } from "../shared/gate.ts";
import { at, list, parseJson } from "../shared/json.ts";

/** Settings by name. One that is not set is left out, or empty. */
export type Settings = Readonly<Record<string, string | undefined>>;

// Timing settings the server reads from its bindings (milliseconds).
export const TUNABLES = [
  "GATEWAY_AGENT_OFFLINE_MS",
  "GATEWAY_AGENT_FORGET_MS",
  "GATEWAY_ALARM_MS",
  // Connected services (src/connect): the first wait before a revoke the issuer did not take is
  // tried again (it doubles with every failure, up to six hours).
  "GATEWAY_REVOKE_RETRY_MS",
  // The tools server (src/tools): how often a person who went in is asked about again (an hour).
  "GATEWAY_TOOLS_CHECK_MS",
  // Admission (src/auth/admission-lifecycle.ts): how long GitHub being unreachable may stand in for an
  // answer before a person is shut out (24 hours by default).
  "GATEWAY_ACCESS_UNKNOWN_MS",
  // The limits on the unauthenticated sign-in endpoints (src/auth): a multiplier, default 1.
  "GATEWAY_OPEN_RATE_SCALE",
];
// Sign-in, GitHub App and broker settings that are not secret. They are text
// bindings in the rendered config.
export const GITHUB_SETTINGS = [
  "GATEWAY_GITHUB_CLIENT_ID",
  // Whether the device flow (`POST /auth/device`) runs (src/auth): on unless it says false.
  "GATEWAY_DEVICE_FLOW",
  // One organisation or a comma separated list: a member of any one signs in (src/auth).
  "GATEWAY_GITHUB_ORG",
  // `board=org/team-slug,...`: a board used only by the members of a GitHub team (src/board/teams.ts).
  "GATEWAY_BOARD_TEAMS",
  // `board=login,login;board=login`: logins no gate admits that may use ONE board each (src/board/guests.ts).
  "GATEWAY_BOARD_GUESTS",
  // The logins who manage the default board, and whether an existing one is narrowed once (src/board/object.ts).
  "GATEWAY_DEFAULT_MANAGERS",
  "GATEWAY_NARROW_DEFAULT_BOARD",
  "GATEWAY_GITHUB_USERS",
  "GATEWAY_GITHUB_REPOS",
  "GATEWAY_ADMIT",
  "GATEWAY_GITHUB_API",
  "GATEWAY_GITHUB_URL",
  "GATEWAY_GITHUB_APP_ID",
  "GATEWAY_TOKEN_TTL_DAYS",
  "GATEWAY_ACCESS_RECHECK_S",
  "GATEWAY_BROKER_TOKEN_TTL_DAYS",
  // The broker epoch (src/broker): a counter the host's owner raises to end every pod capability.
  "GATEWAY_BROKER_EPOCH",
  // Whether a capability without an expiry proof is refused (src/broker): off until the pods hold one.
  "GATEWAY_BROKER_REQUIRE_EXPIRY",
  "GATEWAY_PUBLIC_ORIGIN",
  // The address a pod reaches this gateway at when it is not the public origin (src/broker).
  "GATEWAY_POD_ORIGIN",
  "GATEWAY_DEFAULT_WORKSPACE",
  // The pod gate (src/auth): the zone pod hostnames live under, and the
  // app a browser without a pod cookie is sent to sign in.
  "GATEWAY_POD_ZONE",
  "GATEWAY_APP_ORIGIN",
  // Connected services (src/connect): the servers a person may connect,
  // a JSON array of {name, label, url, scopes, mintUrl|null, revokeUrl|null}
  // -- the endpoints are discovered from `url` and the client id is a URL of
  // this server's own, so no secret and no registration is in it.
  "GATEWAY_CONNECT_SERVERS",
  // Peers (src/peers/config.ts): this gateway's name, the gateways it pins by their public keys, and the
  // boards a peer's team may use. Experimental; JSON, and no secret is in any of them.
  "GATEWAY_IDENTITY_ID",
  "GATEWAY_PEERS",
  "GATEWAY_BOARD_PEERS",
  // The tools server this host runs (src/tools): its public address, and where it answers this process on the
  // containers' own network (`host:port`, the `TOOLS` binding).
  "GATEWAY_TOOLS_ORIGIN",
  "GATEWAY_TOOLS_ADDRESS",
];
// Secrets. They never enter the rendered config file: each is a
// `fromEnvironment` binding, and only the workerd process's environment holds it.
export const SECRET_SETTINGS = [
  "GATEWAY_GITHUB_APP_KEY",
  "GATEWAY_BROKER_SECRET",
  // The broker secret before its last rotation, for the length of an overlap (src/shared/keys.ts): verified under, never signed with.
  "GATEWAY_BROKER_SECRET_PREVIOUS",
  "GATEWAY_GITHUB_CLIENT_SECRET",
  "GATEWAY_CONNECT_KEY",
  // The secret the app's worker signs the visitor's address under on web sign-in (src/auth): optional.
  "GATEWAY_EDGE_SECRET",
  // This gateway's identity: the PKCS#8 private key its peers pin the public half of (src/peers/token.ts).
  "GATEWAY_IDENTITY_KEY",
  // What this gateway and the tools server share: its client secret for the sign-in (src/tools).
  "GATEWAY_TOOLS_SECRET",
];

// ---- Clusters: more than one node ------------------------------------------------
// Several gateway nodes can share the boards, the workspace and the sign-ins: workerd's cluster mode
// keeps each Durable Object on one node (its leader) and any node forwards a request to it. The shared
// state lives in an S3-compatible bucket (conditional writes), each node renews a lease there, and a
// node that stops hands its objects to the others. It is off unless a bucket is named.
//
// Every node carries the SAME settings but its own address. A node's data directory starts empty (workerd
// refuses one that holds Durable Objects from before cluster mode), and GATEWAY_PUBLIC_ORIGIN is required:
// a board's address is the one every node gives, not the one a request came in on.
/** @public Read by name from tests/gateway-settings.test.ts (a `node -e` import, which knip cannot see). */
export const CLUSTER_SETTINGS = [
  "GATEWAY_CLUSTER_BUCKET", // s3://bucket/prefix
  "GATEWAY_CLUSTER_ENDPOINT", // the store's https address (R2, MinIO, ...); AWS itself when unset
  "GATEWAY_CLUSTER_REGION",
  "GATEWAY_CLUSTER_ADDRESS", // host:port this node listens on for the other nodes (a private network)
  "GATEWAY_CLUSTER_ADVERTISE", // host:port the other nodes reach this node at, when not the address
  // For tests only: divides the lease and takeover waits (workerd's `unsafeTimeDivisor`).
  "GATEWAY_CLUSTER_TIME_DIVISOR",
];
// What the nodes share and what reaches the bucket. They go to workerd through its environment only.
export const CLUSTER_SECRETS = {
  GATEWAY_CLUSTER_KEY: "WORKERD_CLUSTER_KEY",
  GATEWAY_CLUSTER_ACCESS_KEY_ID: "AWS_ACCESS_KEY_ID",
  GATEWAY_CLUSTER_SECRET_ACCESS_KEY: "AWS_SECRET_ACCESS_KEY",
};
const CLUSTER_KEY_MIN_BYTES = 32;

/** Every setting named, from an environment where NAME_FILE (a path) stands in for NAME, as compose mounts secrets. */
export function settingsFromEnv(
  env: Settings,
  names: readonly string[],
): Settings {
  const read = (name: string): string | undefined => {
    const file = env[`${name}_FILE`];
    return (
      env[name] ||
      (file ? readFileSync(file, "utf8").replace(/\n$/, "") : undefined)
    );
  };
  return Object.fromEntries(
    names.map((name) => [name, read(name)]).filter(([, value]) => value),
  );
}

// ---- sign-in -------------------------------------------------------------------

export type AuthMode = "github" | "open";

/** Any of these turns sign-in on by itself. */
const TURNS_SIGN_IN_ON = [
  "GATEWAY_GITHUB_CLIENT_ID",
  "GATEWAY_GITHUB_ORG",
  "GATEWAY_GITHUB_USERS",
  "GATEWAY_GITHUB_REPOS",
  "GATEWAY_BOARD_TEAMS",
  "GATEWAY_BOARD_GUESTS",
  "GATEWAY_BOARD_PEERS",
];

/** Sign-in is on when any GitHub setting is given, or when asked for. */
export function authMode({
  auth,
  github = {},
}: {
  readonly auth?: string | undefined;
  readonly github?: Settings;
}): AuthMode {
  if (auth === "github" || auth === "open") return auth;
  return TURNS_SIGN_IN_ON.some((name) => github[name]) ? "github" : "open";
}

/**
 * Why this configuration may not start, or null. A server in sign-in mode (a client id alone turns it
 * on) with no valid admission gate would admit every GitHub account, and a malformed gate entry must
 * never be dropped quietly: either is an error naming the setting (`gateProblem`).
 * Open mode has no gate to check.
 */
export function admissionProblem({
  auth,
  github = {},
}: {
  readonly auth?: string | undefined;
  readonly github?: Settings;
}): string | null {
  if (authMode({ auth, github }) !== "github") {
    // A board tied to a team in a server nobody signs in to would be open to everyone: not dropped quietly.
    if (github.GATEWAY_BOARD_TEAMS)
      return "GATEWAY_BOARD_TEAMS ties boards to GitHub teams and needs GitHub sign-in, but this server runs without it";
    // The people of a peer's team reach a board as guests or through a link: both are a sign-in this server runs without.
    if (github.GATEWAY_BOARD_PEERS || github.GATEWAY_PEERS)
      return "GATEWAY_PEERS and GATEWAY_BOARD_PEERS name other gateways and need GitHub sign-in, but this server runs without it";
    // Guests of a board are people a gate did not admit: without sign-in there is no gate and nobody to be a guest of anything.
    return github.GATEWAY_BOARD_GUESTS
      ? "GATEWAY_BOARD_GUESTS names guests of boards and needs GitHub sign-in, but this server runs without it"
      : null;
  }
  return gateProblem(github);
}

/**
 * Why this gateway cannot be a peer, or null. Peers need a name and a key it signs with: an Ed25519 private key in PKCS#8 form
 * (GATEWAY_IDENTITY_KEY, or its _FILE). The key is only checked here, never printed or put in the config file.
 */
export function identityProblem({
  github = {},
  secrets = {},
}: {
  readonly github?: Settings;
  readonly secrets?: Settings;
}): string | null {
  const peers = parsePeerSettings(github);
  if (!peers.peers.size) return null;
  if (!peers.id)
    return "GATEWAY_PEERS needs GATEWAY_IDENTITY_ID, this gateway's own name for its peers";
  const key = secrets.GATEWAY_IDENTITY_KEY;
  if (!key)
    return "GATEWAY_PEERS needs GATEWAY_IDENTITY_KEY (or GATEWAY_IDENTITY_KEY_FILE): this gateway's Ed25519 private key, the same on every node of a cluster";
  try {
    return createPrivateKey(key).asymmetricKeyType === "ed25519"
      ? null
      : "GATEWAY_IDENTITY_KEY is not an Ed25519 private key";
  } catch {
    return "GATEWAY_IDENTITY_KEY is not a private key in PEM form (PKCS#8)";
  }
}

// ---- the local network -----------------------------------------------------------

/** Whether a URL names this machine: by an address, never by a name that merely starts like one (`127.evil.example`). */
function isLoopback(url: string | undefined): boolean {
  if (!url || !URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(hostname)
  );
}

/** The addresses a setting's JSON list CONFIGURES, under `keys` of each entry. */
const configuredUrls = (
  setting: string | undefined,
  keys: readonly string[],
): string[] =>
  list(parseJson(setting || "[]"))
    .flatMap((entry) => keys.map((key) => at(entry, key)))
    .filter((url) => typeof url === "string");

/**
 * Whether the configuration itself names this machine (a test double, a second gateway beside this one): then the Worker
 * may reach the local network. An address somebody else's server names never counts: a document an authorization server
 * publishes can point the Worker at another public host, never into this network.
 */
export const allowsLocalNetwork = (github: Settings): boolean =>
  [
    github.GATEWAY_GITHUB_API,
    ...configuredUrls(github.GATEWAY_CONNECT_SERVERS, [
      "url",
      "mintUrl",
      "revokeUrl",
      "api",
    ]),
    ...configuredUrls(github.GATEWAY_PEERS, ["origin"]),
  ].some(isLoopback);

// ---- clusters ------------------------------------------------------------------

/** The cluster settings from an environment (NAME_FILE stands in for NAME), or null when no bucket is named. */
export function clusterFromEnv(env: Settings): Settings | null {
  const cluster = settingsFromEnv(env, CLUSTER_SETTINGS);
  return cluster.GATEWAY_CLUSTER_BUCKET ? cluster : null;
}

/** Why a cluster cannot start, or null. `secrets` holds the cluster's secrets by their GATEWAY_ names. */
export function clusterProblem({
  cluster,
  github = {},
  secrets = {},
}: {
  readonly cluster: Settings | null;
  readonly github?: Settings;
  readonly secrets?: Settings;
}): string | null {
  if (!cluster) return null;
  if (!/^(s3|gs):\/\/[^/\s]+/.test(cluster.GATEWAY_CLUSTER_BUCKET ?? ""))
    return `GATEWAY_CLUSTER_BUCKET ${JSON.stringify(cluster.GATEWAY_CLUSTER_BUCKET)} is not s3://bucket/prefix (or gs://bucket/prefix)`;
  if (!cluster.GATEWAY_CLUSTER_ADDRESS)
    return "a cluster node needs GATEWAY_CLUSTER_ADDRESS (host:port, on a private network) for the other nodes to reach it";
  if (!github.GATEWAY_PUBLIC_ORIGIN)
    return "a cluster needs GATEWAY_PUBLIC_ORIGIN, the same on every node: a board's address must not depend on which node a request came in on";
  const key = secrets.GATEWAY_CLUSTER_KEY;
  if (!key || Buffer.byteLength(key) < CLUSTER_KEY_MIN_BYTES)
    return `a cluster needs GATEWAY_CLUSTER_KEY (or GATEWAY_CLUSTER_KEY_FILE) of at least ${CLUSTER_KEY_MIN_BYTES} bytes, the same on every node (openssl rand -hex 32)`;
  // A store without TLS is a test's, on this machine.
  const endpoint = cluster.GATEWAY_CLUSTER_ENDPOINT;
  const isTestStore = !!endpoint?.startsWith("http://") && isLoopback(endpoint);
  if (endpoint && !endpoint.startsWith("https://") && !isTestStore)
    return "GATEWAY_CLUSTER_ENDPOINT must be an https address (http only on this machine, for a test store)";
  const divisor = cluster.GATEWAY_CLUSTER_TIME_DIVISOR;
  if (divisor !== undefined && !/^[1-9]\d{0,3}$/.test(divisor))
    return "GATEWAY_CLUSTER_TIME_DIVISOR is a whole number from 1 to 9999";
  // A lease cut short is for a test store on this machine: against a real bucket two nodes would hold it at once.
  if (divisor !== undefined && !isTestStore)
    return "GATEWAY_CLUSTER_TIME_DIVISOR shortens the lease: it is allowed only against a test store on this machine (an http GATEWAY_CLUSTER_ENDPOINT on 127.0.0.1)";
  return null;
}

// ---- The web app ---------------------------------------------------------------
// `apps/client/` (a single-page app and its worker, apps/client/pages/_worker.js) is
// normally published to a hosted static platform. With GATEWAY_APP_DIR naming
// a directory that holds the built app -- index.html and its files, with
// `_worker.js` and `_headers` beside them, exactly the directory that platform
// is given -- this process serves it too, on GATEWAY_APP_PORT:
//
//   - `app`: the worker. Its main module is dist/app/entry.js, which hands every
//     request to the directory's `_worker.js`, embedded unmodified. Its
//     `globalOutbound` is the `gateway` service of THIS process, so the worker's
//     only fetches (API_ORIGIN + a path) never leave the process, and a
//     WebSocket upgrade is answered by the gateway worker itself.
//   - `app-assets`: dist/app/assets-worker.js, the
//     worker's ASSETS binding, over
//   - `app-files`: a read-only `disk` service on the directory.
//
// Nothing here is a secret and neither app worker is bound to one; the app's
// worker cannot reach the network at all. The gateway's own socket, state and
// rendered config are the same with or without it.
export const APP_SETTINGS = ["GATEWAY_APP_DIR", "GATEWAY_APP_PORT"];
export const DEFAULT_APP_PORT = 8788;
/** What the directory must hold for the app to start, and the one file it may hold. */
/** @public Both are read by name from tests/gateway-settings.test.ts (a `node -e` import, which knip cannot see). */
export const APP_REQUIRED_FILES = ["index.html", "_worker.js"];
/** @public */
export const APP_HEADERS_FILE = "_headers";

/** Where the web app is on the disk, and the port it is served on. */
export interface AppPlace {
  readonly dir: string;
  readonly port: number;
}

/** The app settings from an environment: null when no directory is named (off). */
export function appFromEnv(env: Settings): AppPlace | null {
  const dir = env.GATEWAY_APP_DIR?.trim();
  return dir
    ? {
        dir: path.resolve(dir),
        port: Number(env.GATEWAY_APP_PORT) || DEFAULT_APP_PORT,
      }
    : null;
}

/**
 * Refuses a directory the app cannot be served from, naming what is missing: workerd's own failure for a
 * missing embed names a config line, not a remedy.
 */
export function checkAppDir(dir: string): { readonly headers: boolean } {
  for (const file of APP_REQUIRED_FILES) {
    if (!existsSync(path.join(dir, file))) {
      throw new Error(
        `GATEWAY_APP_DIR ${dir} has no ${file}: it must hold the built app (apps/client/dist) with apps/client/pages/_worker.js and _headers copied into it`,
      );
    }
  }
  return { headers: existsSync(path.join(dir, APP_HEADERS_FILE)) };
}
