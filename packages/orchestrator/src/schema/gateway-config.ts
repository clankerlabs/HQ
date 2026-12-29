/**
 * THE declaration of every value the gateway service is configured with: one
 * row per name, and every list that would otherwise be written by hand is derived from
 * it.
 *
 *   - the `gateway:` block's secret-reference fields (`schema/host.ts`),
 *   - `requiredSecrets` (`schema/preflight.ts`),
 *   - `gatewaySecretNames`, `gatewayEnv`, `GATEWAY_ENV_NAMES` and
 *     `GATEWAY_SECRET_ENV_NAMES` (`host/gateway.ts`),
 *   - the compose file's `environment:` and `secrets:` (`renderGatewayCompose`),
 *   - the rotation verb's table (`hq secrets rotate`).
 *
 * gateway (`apps/gateway/` in this repository) reads every setting from its
 * environment, and any one from a file when `NAME_FILE` names it. That decides
 * how a value travels:
 *
 *   - a PLAIN value is a compose `environment:` entry interpolated from
 *     `gateway.env`;
 *   - a CREDENTIAL is a 0400 compose `secrets:` file, and the container's
 *     environment carries only `NAME_FILE=/run/secrets/<file>`, so
 *     `docker inspect` shows no value. gateway passes the two it treats as
 *     secrets to its workerd process's environment only, never to a file.
 *
 * Adding a value is one row. `test/gateway.test.ts` fails when a row
 * names a `gateway:` field the schema does not have.
 */

import { webOrigin } from "./origin.js";
import { servesOnTailnet, tailnetAppOrigin } from "./tailnet.js";

/** Where the value comes from. */
type GatewaySource =
  /** A `secret:NAME` reference into the host's secrets provider (`<field>`). */
  | "ref"
  /** A plain value of the `gateway:` block (`<field>`). */
  | "value"
  /** Computed by the engine (the fleet's enabled repositories, the pod's workspace name, the public origin). */
  | "computed";

/** Who reads it: the container (`service`) or compose interpolation only (`compose`). */
type GatewayConsumer = "service" | "compose";

export interface GatewayConfigEntry {
  /** The name in `gateway.env` and the container's environment. */
  env: string;
  source: GatewaySource;
  /** Path under `gateway:` in the host spec (`appFrom.appId`); absent when computed. */
  field?: string;
  /** A credential: a 0400 file, never an environment value, never printed, always masked. */
  sensitive: boolean;
  consumer: GatewayConsumer;
  /** Required = a converge without it fails and `factory doctor` names it. */
  required: boolean;
  /** The provider name a reference field defaults to (`secret:NAME`). */
  defaultRef?: string;
  /** The value used when the field is unset. */
  default?: string;
  /** One line for the preflight report: what the value is for and what its absence costs. */
  why: string;
  /** The schema description of a top-level reference field. */
  describe?: string;
  /**
   * How the engine mints a new value for `hq secrets rotate`: `hex32` a random 32-byte hex
   * string, `ed25519` a PKCS#8 PEM private key (the gateway's peer identity; its public half is what
   * the peers pin).
   */
  mint?: "hex32" | "ed25519";
  /** What rotating it does to the people using gateway; asked to be confirmed with `--yes`. */
  rotateImpact?: string;
  /** Where to rotate a secret the engine cannot mint. */
  rotateAt?: string;
  /**
   * The engine alone writes this value (`secrets rotate --overlap` / `--finish`): a person never stores it
   * (the inbox, `secrets import`, the setup plan and the varlock schema leave it out), but the gateway
   * reads it and the converge publishes it.
   */
  engineWritten?: true;
  /** A comment carried into the generated compose file. */
  note?: string;
  /**
   * The row exists only on a host that serves the web app itself
   * (`gateway.app.serve: host`). On every other host it is in neither the
   * compose file nor the env file, so a host that does not opt in renders
   * exactly what it rendered before the option existed.
   *
   * `clustered`: the same, for a host whose gateway is a node of a cluster
   * (`gateway.cluster`).
   *
   * `identified`: the same, for a host whose gateway has an identity of its own among
   * other gateways (`gateway.identity`): the one value it is taken from is the peers' (experimental).
   *
   * `tools`: the same, for a host that runs a tools server beside its gateway (`gateway.tools`).
   */
  when?: "serves-app" | "clustered" | "identified" | "tools";
  /** How a structured value is written into the env file: `json` is one line of JSON (a list of peers). */
  format?: "json";
}

/** Where the gateway image holds the built web app (`apps/gateway/Dockerfile`). */
export const GATEWAY_APP_DIR = "/app/web";
/** The container port the web app answers on when the host serves it; the gateway's own is `GATEWAY_PORT`. */
export const GATEWAY_APP_PORT = 8788;
/** The container port the gateway answers on (its image's `GATEWAY_PORT`, and its health check's). */
export const GATEWAY_PORT = 8787;
/** The uid of the image's non-root `gateway` user (the gateway's Dockerfile): the owner of every credential file. */
export const GATEWAY_UID = 10001;
/** Where the image keeps ALL of the gateway's state: one SQLite file per workspace plus the token store. */
export const GATEWAY_DATA_PATH = "/data";
/** Where a credential's file appears inside the container (`NAME_FILE` names it). */
export const GATEWAY_SECRETS_PATH = "/run/secrets";

/** The compose project name: `gateway`, so `--remove-orphans` touches nothing else on the host. */
export const GATEWAY_COMPOSE_PROJECT = "gateway";

/** The named volume that holds ALL of the gateway's state (`<project>_gateway-data`). */
export const GATEWAY_DATA_VOLUME = `${GATEWAY_COMPOSE_PROJECT}_gateway-data`;

/**
 * The tools server a host may run beside its gateway (`gateway.tools`): the release this engine was
 * tried with, by digest, since nobody but its makers signs it. A newer one comes with an engine release.
 */
export const TOOLS_IMAGE =
  "ghcr.io/usefulsoftwareco/executor-selfhost:2.0.0-beta.113@sha256:2456fe34fe28841c697379707cdaad4be05b640f6bc292be43b792390717e83a";
/** Its container's name on the shared network, and the port it answers on. */
export const TOOLS_CONTAINER = "tools";
export const TOOLS_PORT = 4400;
/** All of its state (host/docker-compose.tools.yml). */
export const TOOLS_DATA_VOLUME = "tools_data";
/** The integration's name in the gateway, which no entry of the fleet's `integrations` may take. */
export const TOOLS_INTEGRATION = "tools";

/** The file a credential travels as: its environment name, lowercased (`gateway_github_app_key`). */
export function gatewaySecretFile(env: string): string {
  return env.toLowerCase();
}

export const GATEWAY_CONFIG: readonly GatewayConfigEntry[] = [
  // ── Plain configuration ────────────────────────────────────────────────────
  {
    env: "FACTORY_GATEWAY_TAG",
    source: "value",
    field: "imageTag",
    sensitive: false,
    consumer: "compose",
    required: true,
    why: "the gateway image tag; rollback is the previous exact tag",
  },
  {
    env: "GATEWAY_GITHUB_REPOS",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    why: "the fleet's enabled repositories (the pod's coordination repository first): push access to one of them admits a person",
    note: "WHO MAY SIGN IN: a person with push access to one of these repositories,\nasked of GitHub with the App (never organisation membership, a poor proxy\nfor whether the person may push), and asked again every\nGATEWAY_ACCESS_RECHECK_S seconds.",
  },
  {
    env: "GATEWAY_ADMIT",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "how the gate repositories admit a person: `any` (push access to one of them, the default, absent) or `all` (push access to every one); written only for `all`",
  },
  {
    env: "GATEWAY_PUBLIC_ORIGIN",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    why: "the origin pods are told to use (`https://<gateway.host>`)",
  },
  {
    env: "GATEWAY_POD_ORIGIN",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "the address a pod reaches this gateway at, written only where it is not the public origin (Traefik's container name, `http://traefik`, on a host that is one machine whose gateway is a `localhost` name or a device of the tailnet): the agent token a pod is handed names it",
  },
  {
    env: "GATEWAY_DEFAULT_WORKSPACE",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    why: "the workspace a client opens when it names none: the member name of the pod's coordination repository (`pod.default`, else the first enabled entry)",
  },
  {
    env: "GATEWAY_POD_ZONE",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    why: "the zone every pod hostname lives under (the host's first `dns.zones` entry): the pod gate (`GET /auth/verify`, Traefik's forwardAuth on every pod route) admits a host under it and nothing else",
  },
  {
    env: "GATEWAY_APP_ORIGIN",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    why: "the app's origin (`https://app.<zone>`): where the pod gate sends a browser without a pod cookie to sign in (`/auth/pod?next=`), and the one host that may ask for a pod ticket",
  },
  {
    env: "GATEWAY_APP_DIR",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: false,
    when: "serves-app",
    why: "where the image holds the built web app: naming it is what makes the server serve the app too (`gateway.app.serve: host`), on `GATEWAY_APP_PORT`, with the app's own worker and header rules and its gateway calls made in-process",
    note: "THE WEB APP, SERVED BY THIS HOST (`gateway.app.serve: host`): the same\nprocess answers the app's hostname on a second port. The image must be a\nrelease that carries the app; an older one ignores both values.",
  },
  {
    env: "GATEWAY_APP_PORT",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: false,
    when: "serves-app",
    why: "the container port the web app answers on; the app's route (`dynamic/app.yml`) points at the same number",
  },
  {
    env: "GATEWAY_CONNECT_SERVERS",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: false,
    default: "[]",
    why: "the HTTP MCP servers a developer may CONNECT from the app (every `agents.http[]` entry with `connect` across the fleet's enabled dev-container files, one per name): a JSON array of {name, label, url, scopes, mintUrl, revokeUrl} (an integration — `integrations[]` of the fleet file — adds `api`, the address the gateway calls) — the MCP url the gateway DISCOVERS the issuer from; its client id is a URL of its own (`/connect/<name>/client.json`), so nothing here is a secret or registered anywhere",
    note: "WHAT A DEVELOPER MAY CONNECT: each entry is an OAuth client the gateway\nacts as (public, PKCE; its client id the URL of a document it serves) at the\nissuer it discovers from the MCP url; the value it obtains is stored\nper developer under GATEWAY_CONNECT_KEY and handed to that developer's\nprovision alone (GET /broker/connections) -- except an integration, which\nthe gateway uses for that developer itself and the broker never lists.",
  },
  {
    env: "GATEWAY_GITHUB_ORG",
    source: "value",
    field: "githubOrg",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "an extra gate: only active members of this GitHub organisation (or of any one of several, comma separated) may sign in",
  },
  {
    env: "GATEWAY_BOARD_TEAMS",
    source: "value",
    field: "boardTeams",
    sensitive: false,
    consumer: "service",
    required: false,
    why: 'the boards tied to GitHub teams (`board=org/team-slug`, comma separated): only the members of a board\'s team may use it. The server asks GitHub through the App, which needs the organisation permission "Members: read"',
  },
  {
    env: "GATEWAY_BOARD_GUESTS",
    source: "value",
    field: "boardGuests",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "people who may use ONE board without passing the admission gate (`board=login`, comma separated, or `board=login,login;board=login`): a guest reaches that board and nothing else of the gateway",
  },
  {
    env: "GATEWAY_DEFAULT_MANAGERS",
    source: "value",
    field: "defaultManagers",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "the logins who manage the default board (comma separated): a new default board lets every signed-in person read, post, react and label, and only these change its grants; with none, nobody does",
  },
  {
    env: "GATEWAY_NARROW_DEFAULT_BOARD",
    source: "value",
    field: "narrowDefaultBoard",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "narrow an existing default board once: if its starting grant was never edited, everyone keeps read, post, react and label and loses manage, which goes to the logins of GATEWAY_DEFAULT_MANAGERS; off unless true",
  },
  {
    env: "GATEWAY_TOKEN_TTL_DAYS",
    source: "value",
    field: "tokenTtlDays",
    sensitive: false,
    consumer: "service",
    required: false,
    default: "30",
    why: "the lifetime of a person's gateway token",
  },
  {
    env: "GATEWAY_ACCESS_RECHECK_S",
    source: "value",
    field: "accessRecheckSeconds",
    sensitive: false,
    consumer: "service",
    required: false,
    default: "600",
    why: "how often a signed-in person's push access is asked of GitHub again",
  },
  {
    env: "GATEWAY_BROKER_TOKEN_TTL_DAYS",
    source: "value",
    field: "brokerTokenTtlDays",
    sensitive: false,
    consumer: "service",
    required: false,
    default: "7",
    why: "the lifetime of the gateway token a pod gets from the broker",
  },
  {
    env: "GATEWAY_BROKER_EPOCH",
    source: "value",
    field: "brokerEpoch",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "the broker epoch: raising it ends every broker capability handed out so far (pods must be re-provisioned); unset is epoch 0, the original capability construction",
  },
  {
    env: "GATEWAY_BROKER_REQUIRE_EXPIRY",
    source: "value",
    field: "brokerRequireExpiry",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "whether a broker capability without an expiry proof is refused; off until every pod has been provisioned again by an engine that mints one",
  },
  {
    env: "GATEWAY_DEVICE_FLOW",
    source: "value",
    field: "deviceFlow",
    sensitive: false,
    consumer: "service",
    required: false,
    why: "whether the server runs GitHub's device flow for a client that cannot (the CLI's `hq login`); set to false when nobody signs in from a CLI",
  },
  {
    env: "GATEWAY_GITHUB_APP_ID",
    source: "ref",
    field: "appFrom.appId",
    sensitive: false,
    consumer: "service",
    required: true,
    defaultRef: "secret:gatewayAppId",
    why: "the id of the GitHub App gateway acts as: the repository gate and the pod broker's installation tokens",
    rotateAt:
      "the GitHub App's settings page (Developer settings, GitHub Apps): the id belongs to the App and does not rotate; a different App is a different `hq secrets set`",
  },
  {
    env: "GATEWAY_GITHUB_CLIENT_ID",
    source: "ref",
    field: "githubClientIdFrom",
    sensitive: false,
    consumer: "service",
    required: false,
    defaultRef: "secret:gatewayGithubClientId",
    why: "the GitHub OAuth app `hq login` runs the device flow with — optional: unset, the CLI has no sign-in",
    describe:
      "The client id of a GitHub OAuth app with device flow enabled, for `hq login`. Not a secret (a device-flow client has none). The gateway's own pre-existing OAuth app is reused: enable Device Flow on its settings page.",
    rotateAt:
      "the OAuth app's settings page (Developer settings): the client id belongs to the app; a different app is a different `hq secrets set`",
  },
  {
    env: "GATEWAY_CLUSTER_BUCKET",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    when: "clustered",
    why: "the bucket and prefix the nodes of this gateway share (`s3://<bucket>/<prefix>/`): what one node makes, the others read",
    note: "THIS GATEWAY IS A NODE OF A CLUSTER (`gateway.cluster`): every host of the\ngateway carries the same bucket, prefix and key, and its own address. The\nboards, the registry and the sign-ins live on one node at a time; the others\nforward to it over the cluster port, which is published on the tailnet only.",
  },
  {
    env: "GATEWAY_CLUSTER_ADDRESS",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    when: "clustered",
    why: "where this node listens for the other nodes, inside its container (`0.0.0.0:<gateway.cluster.port>`); the port is published on the host's tailnet address only",
  },
  {
    env: "GATEWAY_CLUSTER_ADVERTISE",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    when: "clustered",
    why: "the address the OTHER nodes reach this node on: the host's tailnet name and the cluster port (`gateway.cluster.advertise` names another address)",
  },
  {
    env: "GATEWAY_CLUSTER_ENDPOINT",
    source: "value",
    field: "cluster.endpoint",
    sensitive: false,
    consumer: "service",
    required: false,
    when: "clustered",
    why: "the https address of an S3-compatible store (R2, MinIO); unset, the bucket is on AWS itself",
  },
  {
    env: "GATEWAY_CLUSTER_REGION",
    source: "value",
    field: "cluster.region",
    sensitive: false,
    consumer: "service",
    required: false,
    when: "clustered",
    default: "auto",
    why: "the store's region (`auto` for R2)",
  },
  {
    env: "GATEWAY_IDENTITY_ID",
    source: "value",
    field: "identity.id",
    sensitive: false,
    consumer: "service",
    required: true,
    when: "identified",
    why: "the name this gateway signs its peer tokens with and the peers pin (`gateway.identity.id`): the `iss` of every token it sends",
    note: "THIS GATEWAY HAS AN IDENTITY AMONG OTHER GATEWAYS (`gateway.identity`,\nexperimental): it signs short-lived tokens that name it and the gateway they\nare for, and it answers a gateway only when its operator pinned that gateway's\npublic key (`gateway.peers`). A gateway that lists no peer answers no peer.",
  },
  {
    env: "GATEWAY_PEERS",
    source: "value",
    field: "peers",
    format: "json",
    sensitive: false,
    consumer: "service",
    required: false,
    when: "identified",
    why: "the gateways this one talks to (`gateway.peers`): a JSON list of {id, origin, key, vouch, link}; the keys are public keys, not secrets",
  },
  {
    env: "GATEWAY_BOARD_PEERS",
    source: "value",
    field: "boardPeers",
    format: "json",
    sensitive: false,
    consumer: "service",
    required: false,
    when: "identified",
    why: "the teams of a peer that may use one board of this gateway (`gateway.boardPeers`): a JSON object of board -> [{peer, team, can, link}]",
  },
  {
    env: "GATEWAY_TOOLS_ORIGIN",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    when: "tools",
    why: "the public address of the tools server this host runs (`https://<gateway.tools.host>`): the gateway signs its people in there, and to nowhere else",
    note: "THE TOOLS SERVER OF THIS HOST (`gateway.tools`): the gateway is its sign-in,\nso a person has one account, and takes out a person who lost their access here.",
  },
  {
    env: "GATEWAY_TOOLS_ADDRESS",
    source: "computed",
    sensitive: false,
    consumer: "service",
    required: true,
    when: "tools",
    why: "where the tools server answers on the containers' own network (`tools:4400`): the gateway manages its members there",
  },
  // ── Credentials ─────────────────────────────────────────────────────────────
  {
    env: "GATEWAY_GITHUB_CLIENT_SECRET",
    source: "ref",
    field: "githubClientSecretFrom",
    sensitive: true,
    consumer: "service",
    required: false,
    defaultRef: "secret:gatewayGithubClientSecret",
    why: "the GitHub OAuth app's client secret: the browser app's \"Continue with GitHub\" redirect sign-in is run by Better Auth in the gateway, which exchanges GitHub's code with it and derives its own signing key from the broker secret — it also lets `POST /auth/token` refuse a GitHub token another app issued — optional: unset, only the device flow signs in (and any GitHub token of an admitted person is taken)",
    describe:
      "The client secret of the GitHub OAuth app whose client id is `githubClientIdFrom`: with it the browser app signs people in with GitHub's redirect (\"Continue with GitHub\"), the app's callback `https://<app origin>/auth/callback/github` registered on the OAuth app. The gateway's own pre-existing secret is reused. Unset = the redirect flow is off.",
    rotateAt:
      "the OAuth app's settings page, Client secrets: generate a new secret, `hq secrets set` it, converge, then delete the old one",
  },
  {
    env: "GATEWAY_GITHUB_APP_KEY",
    source: "ref",
    field: "appFrom.privateKey",
    sensitive: true,
    consumer: "service",
    required: true,
    defaultRef: "secret:gatewayAppPrivateKey",
    why: "the GitHub App's private key (PEM): it mints the short-lived installation tokens behind the repository gate and every credential the broker hands a pod",
    rotateAt:
      "the GitHub App's settings page, Private keys: generate a new key, `hq secrets set` it (the PEM on stdin), converge, then delete the old key",
  },
  {
    env: "GATEWAY_BROKER_SECRET",
    source: "ref",
    field: "brokerSecretFrom",
    sensitive: true,
    consumer: "service",
    required: true,
    defaultRef: "secret:gatewayBridgeSecret",
    why: "the key every pod's broker capability is an HMAC under (the engine mints it at provision, gateway recomputes it)",
    describe:
      "The broker key: each pod's capability is an HMAC under a key derived from it, minted by the engine at provision and recomputed by gateway on every request. The SAME seeded secret the gateway signed capabilities with, so a pod provisioned before the switch keeps working.",
    mint: "hex32",
    rotateImpact:
      "invalidates every pod's broker capability (git credentials and its gateway token) until each pod is re-provisioned (`hq container provision`)",
  },
  {
    env: "GATEWAY_BROKER_SECRET_PREVIOUS",
    source: "ref",
    field: "brokerSecretPreviousFrom",
    sensitive: true,
    consumer: "service",
    required: false,
    engineWritten: true,
    defaultRef: "secret:gatewayBridgeSecretPrevious",
    why: "the broker secret before its last rotation, kept for the length of an overlap (`hq secrets rotate GATEWAY_BROKER_SECRET --overlap`): gateway still VERIFIES pod cookies, hook URLs and broker capabilities signed under it, and signs nothing with it. Written and removed by that verb alone",
    describe:
      "The broker secret before its last rotation, written by `hq secrets rotate GATEWAY_BROKER_SECRET --overlap` and removed by `--finish`: gateway accepts what was signed under it (a pod's capability, a pod cookie, a hook URL) next to the current secret, and signs only with the current one. Never stored by hand. Unset or empty = no overlap.",
  },
  {
    env: "GATEWAY_CONNECT_KEY",
    source: "ref",
    field: "connectKeyFrom",
    sensitive: true,
    consumer: "service",
    required: false,
    defaultRef: "secret:gatewayConnectKey",
    why: "the key the gateway encrypts every developer's CONNECTED credentials under (GATEWAY_CONNECT_SERVERS) — optional: unset, Connect is off and the host store's `NAME__<LOGIN>` is the only source",
    describe:
      "The connect key: the gateway encrypts each developer's connected credentials (the `agents.http[].connect` servers) at rest under a key derived from it, so a copied volume holds nothing readable. Minted by `hq secrets rotate GATEWAY_CONNECT_KEY --yes`. Unset = Connect is off.",
    mint: "hex32",
    rotateImpact:
      "makes every stored connection unreadable: each developer connects again from the app, and the host store stands until they do",
  },
  {
    env: "GATEWAY_EDGE_SECRET",
    source: "ref",
    field: "edgeSecretFrom",
    sensitive: true,
    consumer: "service",
    required: false,
    defaultRef: "secret:gatewayEdgeSecret",
    why: "the secret the app's worker signs the visitor's address with on web sign-in (the gateway trusts that address only when the signature verifies), so one visitor cannot fill the sign-in limit for everyone — optional: unset, every web sign-in is counted under the address of the app's proxy",
    describe:
      "The edge secret: the app's worker forwards the visitor's address with a signature under it, and the gateway counts the web sign-in limit per visitor only when the signature verifies. Give the SAME value to the app's Pages project as `GATEWAY_EDGE_SECRET`. Minted by `hq secrets rotate GATEWAY_EDGE_SECRET --yes`. Unset = every web sign-in is counted under the address of the app's proxy.",
    mint: "hex32",
    rotateImpact:
      "web sign-ins fall back to one shared limit until the app's Pages project holds the same new value",
  },
  {
    env: "GATEWAY_CLUSTER_KEY",
    source: "ref",
    field: "cluster.keyFrom",
    sensitive: true,
    consumer: "service",
    required: true,
    when: "clustered",
    defaultRef: "secret:gatewayClusterKey",
    why: "the key every node of the cluster shares (32 bytes or more): the server refuses to start without it. One key per gateway, never one for two gateways on a bucket",
    describe:
      "The cluster key every node of this gateway shares, 32 bytes or more. The same value on every host of the gateway, stored in each host's own store. Each gateway on a bucket has a key of its own.",
    mint: "hex32",
    rotateImpact:
      "gives THIS host a key the other hosts of the cluster do not hold: its node cannot join them until each of them stores the same value (`hq secrets set`, the value on stdin) and has restarted on it. For a cluster of several hosts make one value yourself (`openssl rand -hex 32`) and set it on every host before any converge",
  },
  {
    env: "GATEWAY_IDENTITY_KEY",
    source: "ref",
    field: "identity.keyFrom",
    sensitive: true,
    consumer: "service",
    required: true,
    when: "identified",
    defaultRef: "secret:gatewayIdentityKey",
    why: "the private key (Ed25519, PEM) this gateway signs its peer tokens with: the same value on every node of a cluster, never in a repository, an image or a backup of the data volume",
    describe:
      "The gateway's identity key among other gateways: an Ed25519 private key (PKCS#8 PEM). Minted by `hq secrets rotate GATEWAY_IDENTITY_KEY --yes`; its public half is what the peers pin in their `gateway.peers`. The same value on every host of a cluster, stored in each host's own store. Experimental.",
    mint: "ed25519",
    rotateImpact:
      "gives this gateway a new identity: every peer that pinned the old public key refuses it until that peer pins the new one (publish the new public half first; `key` takes two entries for the change). For a cluster of several hosts store ONE value on every host before any converge",
  },
  {
    env: "GATEWAY_TOOLS_SECRET",
    source: "ref",
    field: "tools.secretFrom",
    sensitive: true,
    consumer: "service",
    required: false,
    when: "tools",
    defaultRef: "secret:gatewayToolsSecret",
    why: "the one secret the gateway and its tools server share: every key the tools server needs is derived from it (its sessions, the accounts it keeps, its administrator)",
    describe:
      "The secret the gateway and the tools server share. Made by `hq host up` (or `host converge`) when the host has none. The key that seals the connected accounts is derived from it, so keep it with the backup of the tools server's data.",
    mint: "hex32",
    rotateImpact:
      "makes every account connected in the tools server unreadable, and it refuses to start on the data it has: remove its data volume (`tools_data`) with the rotation, and everyone connects their accounts again",
  },
  {
    env: "GATEWAY_CLUSTER_ACCESS_KEY_ID",
    source: "ref",
    field: "cluster.accessKeyIdFrom",
    sensitive: true,
    consumer: "service",
    required: true,
    when: "clustered",
    defaultRef: "secret:gatewayClusterAccessKeyId",
    why: "the access key id the nodes use on the cluster's bucket",
    describe:
      "The access key id for the cluster's bucket (an S3-compatible store). Issued by the store; rotate it there.",
    rotateAt:
      "the store's own console (the bucket's access keys): create a new key, `hq secrets set` it, converge every host of the cluster, then delete the old key",
  },
  {
    env: "GATEWAY_CLUSTER_SECRET_ACCESS_KEY",
    source: "ref",
    field: "cluster.secretAccessKeyFrom",
    sensitive: true,
    consumer: "service",
    required: true,
    when: "clustered",
    defaultRef: "secret:gatewayClusterSecretAccessKey",
    why: "the secret access key the nodes use on the cluster's bucket",
    describe:
      "The secret access key for the cluster's bucket. Issued by the store; rotate it there.",
    rotateAt:
      "the store's own console (the bucket's access keys): create a new key, `hq secrets set` it, converge every host of the cluster, then delete the old key",
  },
];

/**
 * The pod gate's two computed values for a host: the zone pod hostnames
 * live under (the host's FIRST `dns.zones` entry — the one `planContainer`
 * renders hostnames in by default) and the app's origin, `https://app.<zone>`
 * (`webOrigin`: `http://app.localhost[:port]` on a host that is this machine)
 * — the same one `deploy.yml` attaches to the Pages project. On a host whose
 * ingress is a tailnet device (`ingress.provider: tailnet`) the app is that
 * device's second port: `https://<gateway.host>:8443`. Shared by
 * `gatewayEnv` (what the server is configured with) and `container/verify.ts`
 * (what a gated route's 302 must point at).
 */
export function podGateDefaults(spec: {
  dns: { zones: readonly string[] };
  transport: { local?: { port?: number | undefined } | undefined };
  ingress?: { provider: string } | undefined;
  gateway?: { host: string } | undefined;
}): {
  zone: string;
  appOrigin: string;
} {
  const zone = spec.dns.zones[0];
  if (!zone) throw new Error("the host spec lists no `dns.zones` entry");
  if (spec.ingress && servesOnTailnet({ ingress: spec.ingress })) {
    if (!spec.gateway)
      throw new Error("a tailnet host has no `gateway:` block");
    return { zone, appOrigin: tailnetAppOrigin(spec.gateway.host) };
  }
  return { zone, appOrigin: webOrigin(spec, `app.${zone}`) };
}

/** Does this host serve the web app itself (`gateway.app.serve: host`)? Absent or `external`: someone else does. */
export function hostServesApp(spec: {
  gateway?: { app?: { serve?: "host" | "external" } | undefined } | undefined;
}): boolean {
  return spec.gateway?.app?.serve === "host";
}

/**
 * The hostname the web app is served at: the host of the app origin the
 * gateway is configured with (`GATEWAY_APP_ORIGIN`, `podGateDefaults`), which
 * is where the pod gate sends a browser to sign in. One derivation, so the
 * route a host renders for its own app is the name the gate points at.
 */
export function appHostname(spec: {
  dns: { zones: readonly string[] };
  transport: { local?: { port?: number | undefined } | undefined };
  ingress?: { provider: string } | undefined;
  gateway?: { host: string } | undefined;
}): string {
  return new URL(podGateDefaults(spec).appOrigin).hostname;
}

/**
 * Does Traefik route the app's name? Yes on every host that serves the app, except one whose app is the
 * second port of its tailnet device: that device reaches the container itself and Traefik never sees the name.
 */
export function appRoutedByTraefik(spec: {
  ingress: { provider: string };
  gateway?: { app?: { serve?: "host" | "external" } | undefined } | undefined;
}): boolean {
  return hostServesApp(spec) && !servesOnTailnet(spec);
}

/** The rows a host is configured with: every row, minus those of an option it has not turned on. */
export function gatewayRowsFor(
  servesApp: boolean,
  clustered = false,
  identified = false,
  tools = false,
): GatewayConfigEntry[] {
  return GATEWAY_CONFIG.filter(
    (e) =>
      (e.when !== "serves-app" || servesApp) &&
      (e.when !== "clustered" || clustered) &&
      (e.when !== "identified" || identified) &&
      (e.when !== "tools" || tools),
  );
}

/** The rows of ONE host: its options decide which exist (`gatewayRowsFor`). */
export function gatewayRowsOf(spec: {
  gateway?: {
    cluster?: unknown;
    identity?: unknown;
    tools?: unknown;
    app?: { serve?: string };
  };
}): GatewayConfigEntry[] {
  return gatewayRowsFor(
    spec.gateway?.app?.serve === "host",
    spec.gateway?.cluster !== undefined,
    spec.gateway?.identity !== undefined,
    spec.gateway?.tools !== undefined,
  );
}

/** The cluster port when `gateway.cluster.port` names none. */
export const GATEWAY_CLUSTER_DEFAULT_PORT = 7000;
/** The container ports the gateway already answers on: a cluster port cannot be one of them. */
export const GATEWAY_RESERVED_PORTS: readonly number[] = [
  GATEWAY_PORT,
  GATEWAY_APP_PORT,
];

/** The address a cluster node publishes its port on when the host's own tailnet address is not known (a compose project that is only read). */
export const GATEWAY_CLUSTER_BIND_FALLBACK = "127.0.0.1";

/** What one gateway's cluster keeps where: the bucket, the prefix inside it and the stored key. */
export interface ClusterIdentity {
  /** The bucket's name (no `s3://`). */
  bucket: string;
  /** The prefix inside the bucket, with a trailing `/` (`api.example.com/` unless the spec names one). */
  prefix: string;
  /** The name of the stored secret holding the cluster key (no `secret:`). */
  keyRef: string;
}

/**
 * The cluster a host's `gateway.cluster` names, or `undefined` when it has none.
 * `s3://<bucket>/[prefix/]`: a bucket that names no prefix gets the gateway's own
 * public host name, so every host of one gateway shares one prefix and two gateways
 * on one bucket never share one by accident. Pure: the preflight, the fleet
 * check and the cross-fleet check read the same answer.
 */
export function clusterIdentity(spec: {
  gateway?:
    | {
        host: string;
        cluster?: { bucket: string; keyFrom?: string | undefined } | undefined;
      }
    | undefined;
}): ClusterIdentity | undefined {
  const cluster = spec.gateway?.cluster;
  if (!cluster || !spec.gateway) return undefined;
  const m = /^s3:\/\/([^/]+)\/?(.*)$/.exec(cluster.bucket);
  const bucket = m?.[1] ?? "";
  const path = (m?.[2] ?? "").replace(/^\/+|\/+$/g, "");
  const prefix = `${path === "" ? spec.gateway.host : path}/`;
  const keyFrom = cluster.keyFrom ?? "secret:gatewayClusterKey";
  return {
    bucket,
    prefix,
    keyRef: keyFrom.startsWith("secret:") ? keyFrom.slice(7) : keyFrom,
  };
}

/** `s3://<bucket>/<prefix>` as `GATEWAY_CLUSTER_BUCKET` carries it (the prefix ends in `/`). */
export function clusterBucketUrl(id: ClusterIdentity): string {
  return `s3://${id.bucket}/${id.prefix}`;
}

/**
 * What is wrong with the clusters of the hosts of ONE fleet, read together. Hosts that run the SAME
 * gateway (the same `gateway.host`) must agree on bucket, prefix and key, and all be clustered; hosts
 * that run DIFFERENT gateways must not share a bucket and prefix. One line per problem, naming the hosts.
 */
export function clusterFleetProblems(
  hosts: Readonly<
    Record<
      string,
      {
        gateway?:
          | {
              host: string;
              remote?: boolean | undefined;
              cluster?:
                | { bucket: string; keyFrom?: string | undefined }
                | undefined;
            }
          | undefined;
      }
    >
  >,
): string[] {
  const out: string[] = [];
  const names = Object.keys(hosts).sort();
  const runs = names.filter((n) => {
    const g = hosts[n]!.gateway;
    return g !== undefined && g.remote !== true;
  });
  for (let i = 0; i < runs.length; i++) {
    for (let j = i + 1; j < runs.length; j++) {
      const a = runs[i]!;
      const b = runs[j]!;
      const ga = hosts[a]!.gateway!;
      const gb = hosts[b]!.gateway!;
      const ia = clusterIdentity(hosts[a]!);
      const ib = clusterIdentity(hosts[b]!);
      if (ga.host === gb.host) {
        if (!ia !== !ib)
          out.push(
            `hosts ${a} and ${b} both run the gateway ${ga.host}, and only one of them has \`gateway.cluster\`: give both the same \`gateway.cluster\`, or give each its own \`gateway.host\``,
          );
        else if (ia && ib) {
          if (ia.bucket !== ib.bucket || ia.prefix !== ib.prefix)
            out.push(
              `hosts ${a} and ${b} both run the gateway ${ga.host} but name different clusters (\`gateway.cluster.bucket\`: ${clusterBucketUrl(ia)} and ${clusterBucketUrl(ib)}): the hosts of one gateway share one bucket and prefix`,
            );
          if (ia.keyRef !== ib.keyRef)
            out.push(
              `hosts ${a} and ${b} both run the gateway ${ga.host} but name different keys (\`gateway.cluster.keyFrom\`: ${ia.keyRef} and ${ib.keyRef}): the hosts of one gateway share one key`,
            );
        }
      } else if (
        ia &&
        ib &&
        ia.bucket === ib.bucket &&
        ia.prefix === ib.prefix
      ) {
        out.push(
          `hosts ${a} and ${b} run different gateways (${ga.host} and ${gb.host}) on the same bucket and prefix (${clusterBucketUrl(ia)}): each gateway needs a prefix of its own (and a key of its own)`,
        );
      }
    }
  }
  return out;
}

/**
 * The text a `gateway:` value is written into the env file as: a list is comma separated, a board
 * map is `board=org/team` pairs, and a row marked `format: "json"` (the peers) is one line of JSON.
 */
export function gatewayValueText(
  v: unknown,
  format?: GatewayConfigEntry["format"],
): string {
  if (format === "json") return JSON.stringify(v);
  if (Array.isArray(v)) return v.map(String).join(",");
  if (v !== null && typeof v === "object")
    return Object.entries(v as Record<string, string | string[]>)
      .flatMap(([board, teams]) =>
        (Array.isArray(teams) ? teams : [teams]).map((t) => `${board}=${t}`),
      )
      .join(",");
  return String(v);
}

/** The row for an env name; throws on one the table does not declare. */
export function gatewayEntry(env: string): GatewayConfigEntry {
  const e = GATEWAY_CONFIG.find((x) => x.env === env);
  if (!e) throw new Error(`gateway config: no row declares \`${env}\``);
  return e;
}

/** Every env name, in the order `gateway.env` is written. */
export const GATEWAY_ENV_NAMES: readonly string[] = GATEWAY_CONFIG.map(
  (e) => e.env,
);

/** The names whose values are credentials. */
export const GATEWAY_SECRET_ENV_NAMES: readonly string[] =
  GATEWAY_CONFIG.filter((e) => e.sensitive).map((e) => e.env);

/** The reference rows (a `secret:NAME` field of the block), in table order. */
export function gatewayRefEntries(): GatewayConfigEntry[] {
  return GATEWAY_CONFIG.filter((e) => e.source === "ref");
}

/** The value at a dotted path of the `gateway:` block. */
export function gatewayFieldValue(block: object, field: string): unknown {
  let cur: unknown = block;
  for (const part of field.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * The rows of the table a host with `gateway.remote` reads: the GitHub App (its pods ask for
 * organisation membership and installation tokens) and the broker secret (every pod's capability).
 * The sign-in client and the connect key belong to the host that runs the gateway.
 */
const REMOTE_GATEWAY_ENVS: ReadonlySet<string> = new Set([
  "GATEWAY_GITHUB_APP_ID",
  "GATEWAY_GITHUB_APP_KEY",
  "GATEWAY_BROKER_SECRET",
]);

/** `gatewayRefEntries()` for one host's gateway block: all of them, or the few a remote one reads. */
export function gatewayRefEntriesFor(block: {
  remote?: boolean | undefined;
  cluster?: unknown;
  identity?: unknown;
  tools?: unknown;
}): GatewayConfigEntry[] {
  const rows = gatewayRefEntries().filter(
    (r) =>
      (r.when !== "clustered" || block.cluster !== undefined) &&
      (r.when !== "identified" || block.identity !== undefined) &&
      (r.when !== "tools" || block.tools !== undefined),
  );
  return block.remote
    ? rows.filter((r) => REMOTE_GATEWAY_ENVS.has(r.env))
    : rows;
}

// ── Peers (experimental): this gateway's identity among other gateways ──────────────────────

/** A gateway's name among others, as a peer pins it (the shape of an id in the app's `GATEWAYS`). */
export const PEER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** A public key as a peer's entry writes it: `ed25519:` and the 32 raw bytes in base64url. */
export const PEER_KEY_PATTERN = /^ed25519:[A-Za-z0-9_-]{43}$/;
/** The permissions a peer's person may be given: never `manage` (nor `all` and `sync`, which include it or act as the board's). */
const PEER_CAN_PERMISSIONS = new Set(["read", "post", "react", "label"]);
const PEER_CAN_PATTERN =
  /^(?:\*|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?)$/;

/**
 * What is wrong with a ceiling written as the board's own form (`dev/=read,post;*=read`), or undefined.
 * A peer's person is never a manager of this gateway's board, so `manage`, `all` and `sync` are refused
 * here, not dropped: the operator must not believe a grant exists that does not.
 */
export function peerCeilingProblem(can: string): string | undefined {
  if (can.length > 1000) return "is at most 1000 characters";
  const seen = new Set<string>();
  const entries = can
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length === 0)
    return "lists what the peer's people may do, like `*=read,post`";
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at < 1)
      return `entry \`${entry}\` is channel-pattern=permissions, like \`*=read,post\``;
    const pattern = entry.slice(0, at).trim();
    if (!PEER_CAN_PATTERN.test(pattern) || seen.has(pattern))
      return `names \`${pattern}\` twice or it is not a channel pattern`;
    seen.add(pattern);
    const list = entry
      .slice(at + 1)
      .split(",")
      .map((p) => p.trim());
    const bad = list.find((p) => !PEER_CAN_PERMISSIONS.has(p));
    if (bad !== undefined)
      return `entry \`${entry}\` lists \`${bad}\`: a peer's people may be given read, post, react and label, never manage`;
  }
  return undefined;
}

/** One peer as the host spec writes it. */
interface PeerFacts {
  id: string;
  origin: string;
  key: string | readonly string[];
}

/** The public keys of a peer's entry, as a list (the entry takes one, or two for a rotation). */
function peerKeys(peer: Pick<PeerFacts, "key">): string[] {
  return typeof peer.key === "string" ? [peer.key] : [...peer.key];
}

/** The name of the stored secret holding a gateway's identity key (no `secret:`). */
export function identityKeyRef(spec: {
  gateway?: { identity?: { keyFrom?: string | undefined } | undefined };
}): string | undefined {
  const identity = spec.gateway?.identity;
  if (!identity) return undefined;
  const from = identity.keyFrom ?? "secret:gatewayIdentityKey";
  return from.startsWith("secret:") ? from.slice(7) : from;
}

/** The origin a gateway answers on: `https://<gateway.host>`. */
const ownOrigin = (host: string): string => `https://${host}`;

/**
 * What is wrong with the peers a host spec declares, read together (the checks a schema field cannot
 * make): one line each, with the path it is about. `identity` missing while `peers` or `boardPeers`
 * is set; two peers with one id, one origin or one key; a peer that is this gateway (its id or its
 * origin); a `boardPeers` entry naming a peer that is not declared, or listed twice.
 */
export function gatewayPeerProblems(spec: {
  gateway?:
    | {
        host: string;
        identity?: { id: string } | undefined;
        peers?: readonly PeerFacts[] | undefined;
        boardPeers?:
          | Readonly<Record<string, readonly { peer: string; team: string }[]>>
          | undefined;
      }
    | undefined;
}): { path: (string | number)[]; message: string }[] {
  const g = spec.gateway;
  if (!g) return [];
  const out: { path: (string | number)[]; message: string }[] = [];
  const peers = g.peers ?? [];
  if (!g.identity && (peers.length > 0 || g.boardPeers !== undefined))
    out.push({
      path: ["gateway", g.peers !== undefined ? "peers" : "boardPeers"],
      message:
        "`gateway.peers` and `gateway.boardPeers` need `gateway.identity`: a gateway signs the tokens it sends to its peers, so it needs a name and a key of its own (`identity: { id: <name> }`)",
    });
  if (g.boardPeers !== undefined && peers.length === 0)
    out.push({
      path: ["gateway", "boardPeers"],
      message:
        "`gateway.boardPeers` names peers, and `gateway.peers` declares none: declare each peer (id, origin, public key) first",
    });
  const ids = new Map<string, number>();
  const origins = new Map<string, number>();
  const keys = new Map<string, number>();
  peers.forEach((p, i) => {
    const at = (field: string): (string | number)[] => [
      "gateway",
      "peers",
      i,
      field,
    ];
    if (ids.has(p.id))
      out.push({
        path: at("id"),
        message: `peer \`${p.id}\` is declared twice (entries ${ids.get(p.id)! + 1} and ${i + 1}): a peer id names one gateway`,
      });
    ids.set(p.id, i);
    if (g.identity && p.id === g.identity.id)
      out.push({
        path: at("id"),
        message: `peer \`${p.id}\` is this gateway (\`gateway.identity.id\`): a gateway does not list itself`,
      });
    const origin = p.origin.toLowerCase();
    if (origin === ownOrigin(g.host))
      out.push({
        path: at("origin"),
        message: `peer \`${p.id}\` has the origin of this gateway (${p.origin}): a gateway does not list itself`,
      });
    const sameOrigin = origins.get(origin);
    if (sameOrigin !== undefined)
      out.push({
        path: at("origin"),
        message: `peers \`${peers[sameOrigin]!.id}\` and \`${p.id}\` have one origin (${p.origin}): one gateway is one peer`,
      });
    origins.set(origin, i);
    const mine = peerKeys(p);
    if (new Set(mine).size !== mine.length)
      out.push({
        path: at("key"),
        message: `peer \`${p.id}\` lists one key twice`,
      });
    for (const k of new Set(mine)) {
      const other = keys.get(k);
      if (other !== undefined && other !== i)
        out.push({
          path: at("key"),
          message: `peers \`${peers[other]!.id}\` and \`${p.id}\` pin one public key: a key belongs to one gateway`,
        });
      keys.set(k, i);
    }
  });
  for (const [board, entries] of Object.entries(g.boardPeers ?? {})) {
    const seen = new Set<string>();
    entries.forEach((e, i) => {
      if (!ids.has(e.peer))
        out.push({
          path: ["gateway", "boardPeers", board, i, "peer"],
          message: `board \`${board}\` names the peer \`${e.peer}\`, which \`gateway.peers\` does not declare`,
        });
      const k = `${e.peer}\u0000${e.team.toLowerCase()}`;
      if (seen.has(k))
        out.push({
          path: ["gateway", "boardPeers", board, i],
          message: `board \`${board}\` lists the team \`${e.team}\` of the peer \`${e.peer}\` twice`,
        });
      seen.add(k);
    });
  }
  return out;
}

/**
 * What is wrong with the identities of the hosts of ONE fleet, read together. Hosts that run the
 * SAME gateway (one `gateway.host`) must agree on the identity id and the stored key (every node of
 * a cluster signs as one gateway), as the cluster key is checked; hosts that run DIFFERENT gateways
 * must not share an identity id or a key (a key names one gateway). One line per problem, naming the hosts.
 */
export function gatewayIdentityFleetProblems(
  hosts: Readonly<
    Record<
      string,
      {
        gateway?:
          | {
              host: string;
              remote?: boolean | undefined;
              identity?:
                | { id: string; keyFrom?: string | undefined }
                | undefined;
            }
          | undefined;
      }
    >
  >,
): string[] {
  const out: string[] = [];
  const runs = Object.keys(hosts)
    .sort()
    .filter((n) => {
      const g = hosts[n]!.gateway;
      return g !== undefined && g.remote !== true;
    });
  for (let i = 0; i < runs.length; i++) {
    for (let j = i + 1; j < runs.length; j++) {
      const a = runs[i]!;
      const b = runs[j]!;
      const ga = hosts[a]!.gateway!;
      const gb = hosts[b]!.gateway!;
      const ka = identityKeyRef(hosts[a]!);
      const kb = identityKeyRef(hosts[b]!);
      if (ga.host === gb.host) {
        if (!ga.identity !== !gb.identity)
          out.push(
            `hosts ${a} and ${b} both run the gateway ${ga.host}, and only one of them has \`gateway.identity\`: give both the same \`gateway.identity\`, or give each its own \`gateway.host\``,
          );
        else if (ga.identity && gb.identity) {
          if (ga.identity.id !== gb.identity.id)
            out.push(
              `hosts ${a} and ${b} both run the gateway ${ga.host} but sign as different gateways (\`gateway.identity.id\`: ${ga.identity.id} and ${gb.identity.id}): the hosts of one gateway share one identity`,
            );
          if (ka !== kb)
            out.push(
              `hosts ${a} and ${b} both run the gateway ${ga.host} but name different identity keys (\`gateway.identity.keyFrom\`: ${ka} and ${kb}): the hosts of one gateway share one key`,
            );
        }
      } else if (ga.identity && gb.identity) {
        if (ga.identity.id === gb.identity.id)
          out.push(
            `hosts ${a} and ${b} run different gateways (${ga.host} and ${gb.host}) with one \`gateway.identity.id\` (${ga.identity.id}): each gateway is named once`,
          );
        if (ka === kb)
          out.push(
            `hosts ${a} and ${b} run different gateways (${ga.host} and ${gb.host}) with one identity key (\`${ka}\`): each gateway signs with a key of its own`,
          );
      }
    }
  }
  return out;
}

/** What is wrong with a host's \`gateway.tools\`, one line for each thing (the checks a schema field cannot make). */
export function gatewayToolsProblems(spec: {
  dns: { zones: readonly string[] };
  transport: {
    provider: string;
    local?: { port?: number | undefined } | undefined;
  };
  ingress: { provider: string };
  gateway?:
    | {
        host: string;
        remote?: boolean | undefined;
        cluster?: unknown;
        tools?: { host: string } | undefined;
        defaultManagers?: readonly string[] | undefined;
      }
    | undefined;
}): string[] {
  const g = spec.gateway;
  if (!g?.tools) return [];
  const { host } = g.tools;
  const out: string[] = [];
  if (!g.defaultManagers?.length)
    out.push(
      "`gateway.tools` needs somebody who may add apps: name their GitHub logins, for example `gateway.defaultManagers: [your-login]`",
    );
  if (g.remote || g.cluster !== undefined)
    out.push(
      `\`gateway.tools\` runs beside the one gateway that signs its people in: drop \`gateway.${g.remote ? "remote" : "cluster"}\`, or run the tools server on a host of its own and list it in the fleet file's \`integrations\``,
    );
  if (
    !["cloudflare-tunnel", "direct", "caddy-direct"].includes(
      spec.ingress.provider,
    )
  )
    out.push(
      `\`gateway.tools\` needs a public name of its own, which \`ingress.provider: ${spec.ingress.provider}\` does not give it: use \`cloudflare-tunnel\`, \`direct\` or \`caddy-direct\``,
    );
  if (!spec.dns.zones.some((z) => host.endsWith(`.${z}`)))
    out.push(
      `\`gateway.tools.host\` must be under one of dns.zones [${spec.dns.zones.join(", ")}]`,
    );
  if (host === g.host || (spec.dns.zones[0] && host === appHostname(spec)))
    out.push(
      `\`gateway.tools.host\` is \`${host}\`, a name the gateway or the app already answers: the tools server needs one of its own, for example \`tools.${spec.dns.zones[0]}\``,
    );
  return out;
}
