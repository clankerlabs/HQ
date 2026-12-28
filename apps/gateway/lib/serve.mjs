// Starts the gateway server on workerd, Cloudflare's open-source Workers
// runtime (https://github.com/cloudflare/workerd). It renders a workerd
// config that embeds the server's bundle (dist/gateway.js, built from src/ by
// scripts/build.mjs), gives the Workspace, Auth and board Durable Objects SQLite
// databases under <data>/objects, binds the sign-in and timing settings, and
// runs `workerd serve` on it.
//
// With an app directory (GATEWAY_APP_DIR) the same process also serves the
// web app on a second port: see "The web app" below.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gateProblem } from "./gate.mjs";
import { parsePeerSettings } from "./peers/config.mjs";
import { startEgressRelay } from "./egress-relay.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
// The Worker's modules: ONE, the bundle esbuild writes from src/index.js and everything
// it imports (`pnpm run build`, scripts/build.mjs). The sources under src/ are not
// embedded one by one: a dependency with a module tree of its own could not be.
export const MODULES = ["gateway.js"];
export const BUNDLE_DIR = path.join(projectRoot, "dist");
export const workerSource = path.join(BUNDLE_DIR, "gateway.js");

/** Throws when the bundle is missing: the server cannot start from sources. */
export function checkBundle() {
  if (!existsSync(workerSource))
    throw new Error(`${workerSource} is missing: build the server first (pnpm run build, apps/gateway/scripts/build.mjs)`);
}

// The Durable Objects' storage identity: workerd keeps each namespace's SQLite
// files under <data>/objects/<uniqueKey>. The keys are the on-disk names of
// the namespaces in every existing volume, not a name to tidy: a new key is an
// EMPTY namespace, so changing them would lose every workspace and every
// sign-in token.
export const STORAGE_KEYS = Object.freeze({
  workspace: "clankbase-workspace",
  auth: "clankbase-auth",
  // The boards: one object per board name, and the one object that holds the list of boards (src/board/object.js).
  board: "clankbase-board",
  boardRegistry: "clankbase-board-registry",
});

// Timing settings the server reads from its bindings (milliseconds).
export const TUNABLES = [
  "GATEWAY_AGENT_OFFLINE_MS",
  "GATEWAY_AGENT_FORGET_MS",
  "GATEWAY_ALARM_MS",
  // Connected services (src/connect.js): the first wait before a revoke the issuer did not take is
  // tried again (it doubles with every failure, up to six hours).
  "GATEWAY_REVOKE_RETRY_MS",
  // The tools server (src/tools.js): how often a person who went in is asked about again (an hour).
  "GATEWAY_TOOLS_CHECK_MS",
  // Admission (src/admission.machine.js): how long GitHub being unreachable may stand in for an
  // answer before a person is shut out (24 hours by default).
  "GATEWAY_ACCESS_UNKNOWN_MS",
  // The limits on the unauthenticated sign-in endpoints (src/auth.js): a multiplier, default 1.
  "GATEWAY_OPEN_RATE_SCALE",
];
// Sign-in, GitHub App and broker settings that are not secret. They are text
// bindings in the rendered config.
export const GITHUB_SETTINGS = [
  "GATEWAY_GITHUB_CLIENT_ID",
  // Whether the device flow (`POST /auth/device`) runs (src/auth.js): on unless it says false.
  "GATEWAY_DEVICE_FLOW",
  // One organisation or a comma separated list: a member of any one signs in (src/auth.js).
  "GATEWAY_GITHUB_ORG",
  // `board=org/team-slug,...`: a board used only by the members of a GitHub team (src/board-teams.js).
  "GATEWAY_BOARD_TEAMS",
  // `board=login,login;board=login`: logins no gate admits that may use ONE board each (src/board-guests.js).
  "GATEWAY_BOARD_GUESTS",
  // The logins who manage the default board, and whether an existing one is narrowed once (src/board/object.js).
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
  // The broker epoch (src/broker.js): a counter the host's owner raises to end every pod capability.
  "GATEWAY_BROKER_EPOCH",
  // Whether a capability without an expiry proof is refused (src/broker.js): off until the pods hold one.
  "GATEWAY_BROKER_REQUIRE_EXPIRY",
  "GATEWAY_PUBLIC_ORIGIN",
  // The address a pod reaches this gateway at when it is not the public origin (src/broker.js).
  "GATEWAY_POD_ORIGIN",
  "GATEWAY_DEFAULT_WORKSPACE",
  // The pod gate (src/auth.js): the zone pod hostnames live under, and the
  // app a browser without a pod cookie is sent to sign in.
  "GATEWAY_POD_ZONE",
  "GATEWAY_APP_ORIGIN",
  // Connected services (src/connect.js): the servers a person may connect,
  // a JSON array of {name, label, url, scopes, mintUrl|null, revokeUrl|null}
  // -- the endpoints are discovered from `url` and the client id is a URL of
  // this server's own, so no secret and no registration is in it.
  "GATEWAY_CONNECT_SERVERS",
  // Peers (lib/peers/config.mjs): this gateway's name, the gateways it pins by their public keys, and the
  // boards a peer's team may use. Experimental; JSON, and no secret is in any of them.
  "GATEWAY_IDENTITY_ID",
  "GATEWAY_PEERS",
  "GATEWAY_BOARD_PEERS",
  // The tools server this host runs (src/tools.js): its public address, and where it answers this process on the
  // containers' own network (`host:port`, the `TOOLS` binding).
  "GATEWAY_TOOLS_ORIGIN",
  "GATEWAY_TOOLS_ADDRESS",
];
// Secrets. They never enter the rendered config file: each is a
// `fromEnvironment` binding, and only the workerd process's environment holds it.
export const SECRET_SETTINGS = [
  "GATEWAY_GITHUB_APP_KEY",
  "GATEWAY_BROKER_SECRET",
  // The broker secret before its last rotation, for the length of an overlap (src/keys.js): verified under, never signed with.
  "GATEWAY_BROKER_SECRET_PREVIOUS",
  "GATEWAY_GITHUB_CLIENT_SECRET",
  "GATEWAY_CONNECT_KEY",
  // The secret the app's worker signs the visitor's address under on web sign-in (src/auth.js): optional.
  "GATEWAY_EDGE_SECRET",
  // This gateway's identity: the PKCS#8 private key its peers pin the public half of (lib/peers/token.mjs).
  "GATEWAY_IDENTITY_KEY",
  // What this gateway and the tools server share: its client secret for the sign-in (src/tools.js).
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

/** The cluster settings from an environment (NAME_FILE stands in for NAME), or null when no bucket is named. */
export function clusterFromEnv(env = process.env) {
  const s = settingsFromEnv(env, CLUSTER_SETTINGS);
  return s.GATEWAY_CLUSTER_BUCKET ? s : null;
}

/** Why a cluster cannot start, or null. `secrets` holds the cluster's secrets by their GATEWAY_ names. */
export function clusterProblem({ cluster, github = {}, secrets = {} }) {
  if (!cluster) return null;
  const c = cluster;
  if (!/^(s3|gs):\/\/[^/\s]+/.test(c.GATEWAY_CLUSTER_BUCKET)) return `GATEWAY_CLUSTER_BUCKET ${JSON.stringify(c.GATEWAY_CLUSTER_BUCKET)} is not s3://bucket/prefix (or gs://bucket/prefix)`;
  if (!c.GATEWAY_CLUSTER_ADDRESS) return "a cluster node needs GATEWAY_CLUSTER_ADDRESS (host:port, on a private network) for the other nodes to reach it";
  if (!github.GATEWAY_PUBLIC_ORIGIN) return "a cluster needs GATEWAY_PUBLIC_ORIGIN, the same on every node: a board's address must not depend on which node a request came in on";
  const key = secrets.GATEWAY_CLUSTER_KEY;
  if (!key || Buffer.byteLength(key) < CLUSTER_KEY_MIN_BYTES) return `a cluster needs GATEWAY_CLUSTER_KEY (or GATEWAY_CLUSTER_KEY_FILE) of at least ${CLUSTER_KEY_MIN_BYTES} bytes, the same on every node (openssl rand -hex 32)`;
  const endpoint = c.GATEWAY_CLUSTER_ENDPOINT;
  if (endpoint && !/^https:\/\//.test(endpoint) && !(/^http:\/\//.test(endpoint) && isLoopback(endpoint))) return "GATEWAY_CLUSTER_ENDPOINT must be an https address (http only on this machine, for a test store)";
  const divisor = c.GATEWAY_CLUSTER_TIME_DIVISOR;
  if (divisor !== undefined && !/^[1-9]\d{0,3}$/.test(divisor)) return "GATEWAY_CLUSTER_TIME_DIVISOR is a whole number from 1 to 9999";
  // A lease cut short is for a test store on this machine: against a real bucket two nodes would hold it at once.
  if (divisor !== undefined && !(endpoint && /^http:\/\//.test(endpoint) && isLoopback(endpoint))) return "GATEWAY_CLUSTER_TIME_DIVISOR shortens the lease: it is allowed only against a test store on this machine (an http GATEWAY_CLUSTER_ENDPOINT on 127.0.0.1)";
  return null;
}

/** The `cluster = (...)` field of the rendered config. */
function renderCluster(c) {
  const options = [];
  if (c.GATEWAY_CLUSTER_ENDPOINT) options.push(`aws_endpoint=${c.GATEWAY_CLUSTER_ENDPOINT}`);
  if (c.GATEWAY_CLUSTER_ENDPOINT && c.GATEWAY_CLUSTER_ENDPOINT.startsWith("http://")) options.push("aws_allow_http=true");
  options.push(`aws_region=${c.GATEWAY_CLUSTER_REGION || "auto"}`);
  const fields = [`bucket = ${lit(c.GATEWAY_CLUSTER_BUCKET)}`, `bucketOptions = [${options.map(lit).join(", ")}]`, `address = ${lit(c.GATEWAY_CLUSTER_ADDRESS)}`];
  if (c.GATEWAY_CLUSTER_ADVERTISE) fields.push(`advertise = ${lit(c.GATEWAY_CLUSTER_ADVERTISE)}`);
  if (c.GATEWAY_CLUSTER_TIME_DIVISOR) fields.push(`unsafeTimeDivisor = ${Number(c.GATEWAY_CLUSTER_TIME_DIVISOR)}`);
  return `\n  # The nodes of this gateway: the boards and everything else the gateway keeps are shared through the bucket.\n  # The key and the bucket's credentials are in workerd's environment, not here.\n  cluster = (${fields.join(", ")}),`;
}

// ---- The web app ---------------------------------------------------------------
// `apps/client/` (a single-page app and its worker, apps/client/pages/_worker.js) is
// normally published to a hosted static platform. With GATEWAY_APP_DIR naming
// a directory that holds the built app -- index.html and its files, with
// `_worker.js` and `_headers` beside them, exactly the directory that platform
// is given -- this process serves it too, on GATEWAY_APP_PORT:
//
//   - `app`: the worker. Its main module is src/app/entry.js, which hands every
//     request to the directory's `_worker.js`, embedded unmodified. Its
//     `globalOutbound` is the `gateway` service of THIS process, so the worker's
//     only fetches (API_ORIGIN + a path) never leave the process, and a
//     WebSocket upgrade is answered by the gateway worker itself.
//   - `app-assets`: src/app/assets-worker.js (its logic is assets.js), the
//     worker's ASSETS binding, over
//   - `app-files`: a read-only `disk` service on the directory.
//
// Nothing here is a secret and neither app worker is bound to one; the app's
// worker cannot reach the network at all. The gateway's own socket, state and
// rendered config are the same with or without it.
export const APP_SETTINGS = ["GATEWAY_APP_DIR", "GATEWAY_APP_PORT"];
export const DEFAULT_APP_PORT = 8788;
/** The app's own modules under src/app/: the app worker's main module, then the assets worker's (main first). */
export const APP_MODULES = ["entry.js", "assets-worker.js", "assets.js"];
/** What the directory must hold for the app to start, and the one file it may hold. */
/** @public Both are read by name from tests/gateway-settings.test.ts (a `node -e` import, which knip cannot see). */
export const APP_REQUIRED_FILES = ["index.html", "_worker.js"];
/** @public */
export const APP_HEADERS_FILE = "_headers";

// The app settings from an environment: null when no directory is named (off).
export function appFromEnv(env = process.env) {
  const dir = (env.GATEWAY_APP_DIR || "").trim();
  if (!dir) return null;
  const port = Number(env.GATEWAY_APP_PORT) || DEFAULT_APP_PORT;
  return { dir: path.resolve(dir), port };
}

// Refuses a directory the app cannot be served from, naming what is missing:
// workerd's own failure for a missing embed names a config line, not a remedy.
export function checkAppDir(dir) {
  for (const f of APP_REQUIRED_FILES) {
    if (!existsSync(path.join(dir, f))) {
      throw new Error(`GATEWAY_APP_DIR ${dir} has no ${f}: it must hold the built app (apps/client/dist) with apps/client/pages/_worker.js and _headers copied into it`);
    }
  }
  return { headers: existsSync(path.join(dir, APP_HEADERS_FILE)) };
}

// Every setting from an environment, where NAME_FILE (a path) stands in for
// NAME, as compose and Kubernetes secrets mount them.
export function settingsFromEnv(env = process.env, names = [...GITHUB_SETTINGS, ...SECRET_SETTINGS]) {
  const out = {};
  for (const k of names) {
    if (env[k]) out[k] = env[k];
    else if (env[`${k}_FILE`]) out[k] = readFileSync(env[`${k}_FILE`], "utf8").replace(/\n$/, "");
  }
  return out;
}

export function workerdBinary() {
  const require = createRequire(import.meta.url);
  return path.join(path.dirname(require.resolve("workerd/package.json")), "bin", "workerd");
}

// Sign-in is on when any GitHub setting is given, or when asked for.
export function authMode({ auth, github = {} }) {
  if (auth === "github" || auth === "open") return auth;
  return github.GATEWAY_GITHUB_CLIENT_ID || github.GATEWAY_GITHUB_ORG || github.GATEWAY_GITHUB_USERS || github.GATEWAY_GITHUB_REPOS || github.GATEWAY_BOARD_TEAMS || github.GATEWAY_BOARD_GUESTS || github.GATEWAY_BOARD_PEERS
    ? "github"
    : "open";
}

/**
 * Why this configuration may not start, or null. A server in sign-in mode (a client id alone turns it
 * on) with no valid admission gate would admit every GitHub account, and a malformed gate entry must
 * never be dropped quietly: either is an error naming the setting (src/github-app.js `gateProblem`).
 * Open mode has no gate to check.
 */
export function admissionProblem({ auth, github = {} }) {
  if (authMode({ auth, github }) !== "github") {
    // A board tied to a team in a server nobody signs in to would be open to everyone: not dropped quietly.
    if (github.GATEWAY_BOARD_TEAMS) return "GATEWAY_BOARD_TEAMS ties boards to GitHub teams and needs GitHub sign-in, but this server runs without it";
    // The people of a peer's team reach a board as guests or through a link: both are a sign-in this server runs without.
    if (github.GATEWAY_BOARD_PEERS || github.GATEWAY_PEERS) return "GATEWAY_PEERS and GATEWAY_BOARD_PEERS name other gateways and need GitHub sign-in, but this server runs without it";
    // Guests of a board are people a gate did not admit: without sign-in there is no gate and nobody to be a guest of anything.
    return github.GATEWAY_BOARD_GUESTS ? "GATEWAY_BOARD_GUESTS names guests of boards and needs GitHub sign-in, but this server runs without it" : null;
  }
  return gateProblem(github);
}

/**
 * Why this gateway cannot be a peer, or null. Peers need a name and a key it signs with: an Ed25519 private key in PKCS#8 form
 * (GATEWAY_IDENTITY_KEY, or its _FILE). The key is only checked here, never printed or put in the config file.
 */
export function identityProblem({ github = {}, secrets = {} }) {
  const peers = parsePeerSettings(github);
  if (!peers.peers.size) return null;
  if (!peers.id) return "GATEWAY_PEERS needs GATEWAY_IDENTITY_ID, this gateway's own name for its peers";
  const key = secrets.GATEWAY_IDENTITY_KEY;
  if (!key) return "GATEWAY_PEERS needs GATEWAY_IDENTITY_KEY (or GATEWAY_IDENTITY_KEY_FILE): this gateway's Ed25519 private key, the same on every node of a cluster";
  try {
    const k = createPrivateKey(key);
    if (k.asymmetricKeyType !== "ed25519") return "GATEWAY_IDENTITY_KEY is not an Ed25519 private key";
  } catch {
    return "GATEWAY_IDENTITY_KEY is not a private key in PEM form (PKCS#8)";
  }
  return null;
}

const isLoopback = (u) => {
  try {
    const h = new URL(u).hostname;
    // An address, never a name: `127.evil.example` is a hostname that merely starts like one.
    return h === "localhost" || h === "::1" || h === "[::1]" || /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h);
  } catch {
    return false;
  }
};

// Every URL GATEWAY_CONNECT_SERVERS CONFIGURES (the server checks the entries
// itself): the MCP url, the mint and the revoke URL, an integration's API. What src/connect.js
// DISCOVERS from the MCP url never counts here -- a document a server serves
// can name another public host of its issuer's (on the two hosts
// src/connect.js allows), never open the local network to this process.
function connectServerUrls(raw) {
  try {
    const list = JSON.parse(String(raw || "[]"));
    return (Array.isArray(list) ? list : []).flatMap((s) => [s?.url, s?.mintUrl, s?.revokeUrl, s?.api]).filter((u) => typeof u === "string");
  } catch {
    return [];
  }
}

// Every origin GATEWAY_PEERS configures. A peer on this machine (a test's second gateway) opens the local network to
// this process; a public peer never does, and the origin is the one the operator wrote, never one a peer named.
function peerOrigins(raw) {
  try {
    const list = JSON.parse(String(raw || "[]"));
    return (Array.isArray(list) ? list : []).map((p) => p?.origin).filter((u) => typeof u === "string");
  } catch {
    return [];
  }
}

// Does the configuration itself name the local network (a test double)? Then outbound may reach it.
function allowsLocalNetwork(github) {
  return isLoopback(github.GATEWAY_GITHUB_API) || connectServerUrls(github.GATEWAY_CONNECT_SERVERS).some(isLoopback) || peerOrigins(github.GATEWAY_PEERS).some(isLoopback);
}

// A Cap'n Proto text string uses the same escapes as JSON for what we emit.
const lit = (s) => JSON.stringify(String(s));

// The `app` part of the config: three services, one socket, two workers.
// `app` is { dir, port, headers } (headers: the directory has a `_headers`).
function renderApp({ host, port, github, app }) {
  const dir = path.resolve(app.dir);
  // The origin the app's worker names the gateway by. Its fetches go to the
  // `gateway` service in this process whatever the string says, so without a
  // public origin (a local run) this socket's own address stands in.
  const apiOrigin = github.GATEWAY_PUBLIC_ORIGIN || `http://127.0.0.1:${port}`;
  const bindings = [`(name = "ASSETS", service = "app-assets")`, `(name = "API_ORIGIN", text = ${lit(apiOrigin)})`];
  if (github.GATEWAY_POD_ZONE) bindings.push(`(name = "POD_ZONE", text = ${lit(github.GATEWAY_POD_ZONE)})`);
  // The app's public origin (src/app/entry.js): what the worker believes it is served at.
  if (github.GATEWAY_APP_ORIGIN) bindings.push(`(name = "APP_ORIGIN", text = ${lit(github.GATEWAY_APP_ORIGIN)})`);
  const headers = app.headers === false ? `text = ""` : `text = embed ${lit(path.join(dir, APP_HEADERS_FILE))}`;
  const [main, assetsMain, assets] = APP_MODULES.map((m) => path.join(projectRoot, "src", "app", m));
  return {
    services: [
      `(name = "app", worker = .app),`,
      `(name = "app-assets", worker = .appAssets),`,
      `(name = "app-files", disk = (path = ${lit(dir)}, writable = false)),`,
    ],
    socket: `(name = "app", address = ${lit(`${host}:${app.port ?? DEFAULT_APP_PORT}`)}, http = (), service = "app"),`,
    workers: `
# The web app (apps/client/): src/app/entry.js in front of the directory's own
# _worker.js. Every fetch it makes goes to the gateway worker above.
const app :Workerd.Worker = (
  modules = [
    (name = "entry.js", esModule = embed ${lit(main)}),
    (name = "_worker.js", esModule = embed ${lit(path.join(dir, "_worker.js"))}),
  ],
  compatibilityDate = "2026-01-01",
  globalOutbound = "gateway",
  bindings = [
    ${bindings.join(",\n    ")},
  ],
);

# Its ASSETS binding: the directory's files, with the directory's _headers.
const appAssets :Workerd.Worker = (
  modules = [
    (name = "assets-worker.js", esModule = embed ${lit(assetsMain)}),
    (name = "assets.js", esModule = embed ${lit(assets)}),
  ],
  compatibilityDate = "2026-01-01",
  bindings = [
    (name = "FILES", service = "app-files"),
    (name = "HEADERS", ${headers}),
  ],
);
`,
  };
}

// `egress` ({ socketPath }): the machine's proxy is the only way out, so outbound fetches go to the
// relay (lib/egress-relay.mjs) on that unix socket instead of out of workerd's own network, which has
// no proxy setting. Absent, the config is byte for byte what it was.
export function renderConfig({ host = "127.0.0.1", port = 9876, objectsDir, auth, github = {}, secrets = [], tunables = {}, app = null, cluster = null, egress = null }) {
  const mode = authMode({ auth, github });
  const bindings = [
    `(name = "WORKSPACE", durableObjectNamespace = "Workspace")`,
    `(name = "AUTH", durableObjectNamespace = "Auth")`,
    `(name = "BOARD", durableObjectNamespace = "BoardObject")`,
    `(name = "BOARD_REGISTRY", durableObjectNamespace = "BoardRegistry")`,
    `(name = "GATEWAY_AUTH", text = ${lit(mode)})`,
  ];
  for (const [k, v] of Object.entries(github)) {
    if (GITHUB_SETTINGS.includes(k) && v) bindings.push(`(name = ${lit(k)}, text = ${lit(v)})`);
  }
  // The one private address this process may reach: a service of its own, never a hole in `internet`.
  const tools = github.GATEWAY_TOOLS_ADDRESS;
  if (tools) bindings.push(`(name = "TOOLS", service = "tools")`);
  for (const k of secrets) {
    if (SECRET_SETTINGS.includes(k)) bindings.push(`(name = ${lit(k)}, fromEnvironment = ${lit(k)})`);
  }
  for (const [k, v] of Object.entries(tunables)) {
    if (TUNABLES.includes(k) && v !== undefined && v !== "") bindings.push(`(name = ${lit(k)}, text = ${lit(v)})`);
  }
  // Outbound fetch reaches PUBLIC addresses. The local network (loopback,
  // private ranges) is allowed only when the GitHub API or a CONFIGURED
  // connect URL is itself on loopback (a test double) -- never because a
  // discovered OAuth document named one.
  const allow = allowsLocalNetwork(github) ? `["public", "local"]` : `["public"]`;
  // Off (no app): the config is byte for byte what it was before the app existed.
  const web = app ? renderApp({ host, port, github, app }) : null;
  return `# Generated by \`gateway-server serve\`. Run by hand with:
#   workerd serve <this file> -I /
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (${cluster ? renderCluster(cluster) : ""}
  services = [
    (name = "gateway", worker = .gateway),
    (name = "objects", disk = (path = ${lit(objectsDir)}, writable = true)),
    ${egress ? `(name = "internet", external = (address = ${lit(`unix:${egress.socketPath}`)}, http = (style = proxy)))` : `(name = "internet", network = (allow = ${allow}, tlsOptions = (trustBrowserCas = true)))`},${tools ? `\n    (name = "tools", external = (address = ${lit(tools)}, http = ())),` : ""}${web ? `\n    ${web.services.join("\n    ")}` : ""}
  ],
  sockets = [
    (name = "http", address = ${lit(`${host}:${port}`)}, http = (), service = "gateway"),${web ? `\n    ${web.socket}` : ""}
  ],
);

const gateway :Workerd.Worker = (
  modules = [
    ${MODULES.map((m) => `(name = ${lit(m)}, esModule = embed ${lit(path.join(BUNDLE_DIR, m))})`).join(",\n    ")},
  ],
  compatibilityDate = "2026-01-01",
  # The sign-in stack (Better Auth) reads Node's AsyncLocalStorage.
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [
    (className = "Workspace", uniqueKey = "${STORAGE_KEYS.workspace}", enableSql = true),
    (className = "Auth", uniqueKey = "${STORAGE_KEYS.auth}", enableSql = true),
    (className = "BoardObject", uniqueKey = "${STORAGE_KEYS.board}", enableSql = true),
    (className = "BoardRegistry", uniqueKey = "${STORAGE_KEYS.boardRegistry}", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "objects"),
  globalOutbound = "internet",
  bindings = [
    ${bindings.join(",\n    ")},
  ],
);
${web ? web.workers : ""}`;
}

// Writes <data>/workerd.capnp and starts workerd. Returns the child process
// and the URL. The caller waits for /healthz if it needs readiness. With
// `app` ({ dir, port }) the web app is served too, and `appUrl` is where.
export function startServer({ host = "127.0.0.1", port = 9876, dataDir = "data", auth, github = {}, secrets = {}, tunables = {}, app = null, cluster = null, verbose = false, stdio = "inherit", env: processEnv = process.env } = {}) {
  const refusal = admissionProblem({ auth, github }) ?? clusterProblem({ cluster, github, secrets }) ?? identityProblem({ github, secrets });
  if (refusal) throw new Error(refusal);
  if (authMode({ auth, github }) === "github" && github.GATEWAY_GITHUB_CLIENT_ID && !secrets.GATEWAY_GITHUB_CLIENT_SECRET) {
    console.error("[coordinator] warning: GATEWAY_GITHUB_CLIENT_SECRET is not set, so a GitHub token handed to POST /auth/token cannot be checked against this server's OAuth client; set it to refuse tokens of other apps");
  }
  checkBundle();
  dataDir = path.resolve(dataDir);
  const objectsDir = path.join(dataDir, "objects");
  mkdirSync(objectsDir, { recursive: true });
  const configPath = path.join(dataDir, "workerd.capnp");
  const present = Object.keys(secrets).filter((k) => SECRET_SETTINGS.includes(k) && secrets[k]);
  const web = app ? { dir: path.resolve(app.dir), port: app.port ?? DEFAULT_APP_PORT, ...checkAppDir(path.resolve(app.dir)) } : null;
  const url = `http://${host}:${port}`;
  // The machine's proxy, named the standard way (HTTPS_PROXY, NO_PROXY): outbound goes through the relay.
  const proxy = (processEnv.HTTPS_PROXY || processEnv.https_proxy || "").trim();
  const socketPath = path.join(dataDir, "egress-relay.sock");
  const relay = proxy
    ? startEgressRelay({
        socketPath,
        proxy,
        noProxy: processEnv.NO_PROXY || processEnv.no_proxy || "",
        allowLocal: allowsLocalNetwork(github),
      })
    : null;
  writeFileSync(configPath, renderConfig({ host, port, objectsDir, auth, github, secrets: present, tunables, app: web, cluster, egress: relay ? { socketPath } : null }));
  // Cluster mode is workerd's experimental one.
  const args = ["serve", ...(cluster ? ["--experimental"] : []), configPath, "-I", "/"];
  if (verbose) args.push("--verbose");
  // Secrets reach workerd through its environment only.
  const env = { ...process.env };
  for (const k of SECRET_SETTINGS) delete env[k];
  for (const k of present) env[k] = secrets[k];
  for (const k of Object.keys(CLUSTER_SECRETS)) delete env[k];
  if (cluster) for (const [k, to] of Object.entries(CLUSTER_SECRETS)) if (secrets[k]) env[to] = secrets[k];
  const child = spawn(workerdBinary(), args, { stdio, env });
  if (relay) child.once("exit", () => relay.close());
  return { child, configPath, dataDir, url, appUrl: web ? `http://${host}:${web.port}` : null, mode: authMode({ auth, github }) };
}

export async function waitForServer(url, { timeoutMs = 30000, child } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child && child.exitCode !== null) throw new Error(`workerd exited with code ${child.exitCode}`);
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server at ${url} did not become ready in ${timeoutMs} ms`);
}
