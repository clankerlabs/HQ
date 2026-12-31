// The config workerd runs the server from: the Worker's bundle, its Durable Objects over SQLite files on the disk, its
// bindings, and the web app beside it when there is one.
import { existsSync } from "node:fs";
import path from "node:path";
import {
  APP_HEADERS_FILE,
  type AppPlace,
  allowsLocalNetwork,
  authMode,
  DEFAULT_APP_PORT,
  GITHUB_SETTINGS,
  SECRET_SETTINGS,
  type Settings,
  TUNABLES,
} from "./settings.ts";

/** The nearest folder above `dir` with a package.json: this package's, from its sources and from its bundle alike. */
function packageRoot(dir = import.meta.dirname): string {
  return existsSync(path.join(dir, "package.json"))
    ? dir
    : packageRoot(path.dirname(dir));
}
export const PACKAGE_ROOT = packageRoot();
export const BUNDLE_DIR = path.join(PACKAGE_ROOT, "dist");
/** The Worker's modules: one, the bundle `pnpm run build` writes from src/index.ts and everything it imports. */
export const WORKER_MODULES = ["gateway.js"];
/** The web app's own modules, bundled from src/app: the app worker's main module, then the worker of its files. */
const APP_MODULES = ["app/entry.js", "app/assets-worker.js"] as const;

/** The version of the Workers API every worker here is written for, Node's own modules included: https://developers.cloudflare.com/workers/configuration/compatibility-dates/ */
const COMPATIBILITY_DATE = "2026-12-01";

/**
 * The Durable Objects' storage identity: workerd keeps each namespace's SQLite files under
 * <data>/objects/<uniqueKey>. The keys are the on-disk names of the namespaces in every existing volume, not a
 * name to tidy: a new key is an EMPTY namespace, so changing them would lose every workspace and every sign-in token.
 */
export const STORAGE_KEYS = {
  workspace: "clankbase-workspace",
  auth: "clankbase-auth",
  // The boards: one object per board name, and the one object that holds the list of boards (src/board).
  board: "clankbase-board",
  boardRegistry: "clankbase-board-registry",
} as const;

/** The web app as the config needs it: `headers` says whether its directory has a `_headers`. */
interface ServedApp extends Omit<AppPlace, "port"> {
  readonly port?: number;
  readonly headers?: boolean;
}
export interface ConfigInput {
  readonly host?: string;
  readonly port?: number;
  /** Where the Durable Objects' databases are kept. */
  readonly objectsDir: string;
  readonly auth?: string | undefined;
  readonly github?: Settings;
  /** The NAMES of the secrets that are set: their values are in workerd's environment alone. */
  readonly secrets?: readonly string[];
  readonly tunables?: Settings;
  readonly app?: ServedApp | null;
  readonly cluster?: Settings | null;
  /** The unix socket of the relay to the proxy that is this server's only way out (egress-relay.ts). */
  readonly egress?: { readonly socketPath: string } | null;
}

/** A text of the config: Cap'n Proto's escapes are JSON's, for what is written here. */
const literal = (value: unknown): string => JSON.stringify(String(value));
const textBinding = (name: string, value: unknown): string =>
  `(name = ${literal(name)}, text = ${literal(value)})`;
const embedded = (name: string, file: string): string =>
  `(name = ${literal(name)}, esModule = embed ${literal(file)})`;
/** The settings of `names` that have a value, as text bindings. */
const textBindings = (settings: Settings, names: readonly string[]): string[] =>
  Object.entries(settings).flatMap(([name, value]) =>
    names.includes(name) && value ? [textBinding(name, value)] : [],
  );

/** The `cluster = (...)` field: the nodes that share this gateway's objects through a bucket. */
function renderCluster(cluster: Settings): string {
  const {
    GATEWAY_CLUSTER_ENDPOINT: endpoint,
    GATEWAY_CLUSTER_ADVERTISE: advertise,
    GATEWAY_CLUSTER_TIME_DIVISOR: divisor,
  } = cluster;
  const options = [
    ...(endpoint ? [`aws_endpoint=${endpoint}`] : []),
    ...(endpoint?.startsWith("http://") ? ["aws_allow_http=true"] : []),
    `aws_region=${cluster.GATEWAY_CLUSTER_REGION || "auto"}`,
  ];
  const fields = [
    `bucket = ${literal(cluster.GATEWAY_CLUSTER_BUCKET)}`,
    `bucketOptions = [${options.map(literal).join(", ")}]`,
    `address = ${literal(cluster.GATEWAY_CLUSTER_ADDRESS)}`,
    ...(advertise ? [`advertise = ${literal(advertise)}`] : []),
    ...(divisor ? [`unsafeTimeDivisor = ${Number(divisor)}`] : []),
  ];
  return `
  # The nodes of this gateway: the boards and everything else the gateway keeps are shared through the bucket.
  # The key and the bucket's credentials are in workerd's environment, not here.
  cluster = (${fields.join(", ")}),`;
}

/** The web app's part of the config: three services, one socket, two workers. */
function renderApp(
  {
    host,
    port,
    github,
  }: {
    readonly host: string;
    readonly port: number;
    readonly github: Settings;
  },
  app: ServedApp,
) {
  const dir = path.resolve(app.dir);
  const bindings = [
    `(name = "ASSETS", service = "app-assets")`,
    // The origin the app's worker names the gateway by. Its fetches go to the `gateway` service in this process
    // whatever it says, so without a public origin (a local run) this socket's own address stands in.
    textBinding(
      "API_ORIGIN",
      github.GATEWAY_PUBLIC_ORIGIN || `http://127.0.0.1:${port}`,
    ),
    ...(github.GATEWAY_POD_ZONE
      ? [textBinding("POD_ZONE", github.GATEWAY_POD_ZONE)]
      : []),
    // What the worker believes it is served at (src/app/entry.ts).
    ...(github.GATEWAY_APP_ORIGIN
      ? [textBinding("APP_ORIGIN", github.GATEWAY_APP_ORIGIN)]
      : []),
  ];
  const headers =
    app.headers === false
      ? `text = ""`
      : `text = embed ${literal(path.join(dir, APP_HEADERS_FILE))}`;
  const [entry, assets] = APP_MODULES.map((module) =>
    path.join(BUNDLE_DIR, module),
  ) as [string, string];
  return {
    services: `
    (name = "app", worker = .app),
    (name = "app-assets", worker = .appAssets),
    (name = "app-files", disk = (path = ${literal(dir)}, writable = false)),`,
    socket: `
    (name = "app", address = ${literal(`${host}:${app.port ?? DEFAULT_APP_PORT}`)}, http = (), service = "app"),`,
    workers: `
# The web app (apps/client/): src/app/entry.ts in front of the directory's own
# _worker.js. Every fetch it makes goes to the gateway worker above.
const app :Workerd.Worker = (
  modules = [
    ${embedded("entry.js", entry)},
    ${embedded("_worker.js", path.join(dir, "_worker.js"))},
  ],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  globalOutbound = "gateway",
  bindings = [
    ${bindings.join(",\n    ")},
  ],
);

# Its ASSETS binding: the directory's files, with the directory's _headers.
const appAssets :Workerd.Worker = (
  modules = [
    ${embedded("assets-worker.js", assets)},
  ],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  bindings = [
    (name = "FILES", service = "app-files"),
    (name = "HEADERS", ${headers}),
  ],
);
`,
  };
}

/** The whole config, as text. */
export function renderConfig({
  host = "127.0.0.1",
  port = 9876,
  objectsDir,
  auth,
  github = {},
  secrets = [],
  tunables = {},
  app,
  cluster,
  egress,
}: ConfigInput): string {
  const tools = github.GATEWAY_TOOLS_ADDRESS;
  const bindings = [
    `(name = "WORKSPACE", durableObjectNamespace = "Workspace")`,
    `(name = "AUTH", durableObjectNamespace = "Auth")`,
    `(name = "BOARD", durableObjectNamespace = "BoardObject")`,
    `(name = "BOARD_REGISTRY", durableObjectNamespace = "BoardRegistry")`,
    textBinding("GATEWAY_AUTH", authMode({ auth, github })),
    ...textBindings(github, GITHUB_SETTINGS),
    // The one private address the Worker may reach: a service of its own, never a hole in `internet`.
    ...(tools ? [`(name = "TOOLS", service = "tools")`] : []),
    ...secrets
      .filter((name) => SECRET_SETTINGS.includes(name))
      .map(
        (name) =>
          `(name = ${literal(name)}, fromEnvironment = ${literal(name)})`,
      ),
    ...textBindings(tunables, TUNABLES),
  ];
  const network = allowsLocalNetwork(github)
    ? `["public", "local"]`
    : `["public"]`;
  const internet = egress
    ? `external = (address = ${literal(`unix:${egress.socketPath}`)}, http = (style = proxy))`
    : `network = (allow = ${network}, tlsOptions = (trustBrowserCas = true))`;
  const web = app ? renderApp({ host, port, github }, app) : null;
  return `# Generated by \`gateway-server serve\`. Run by hand with:
#   workerd serve <this file> -I /
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (${cluster ? renderCluster(cluster) : ""}
  services = [
    (name = "gateway", worker = .gateway),
    (name = "objects", disk = (path = ${literal(objectsDir)}, writable = true)),
    (name = "internet", ${internet}),${tools ? `\n    (name = "tools", external = (address = ${literal(tools)}, http = ())),` : ""}${web?.services ?? ""}
  ],
  sockets = [
    (name = "http", address = ${literal(`${host}:${port}`)}, http = (), service = "gateway"),${web?.socket ?? ""}
  ],
);

const gateway :Workerd.Worker = (
  modules = [
    ${WORKER_MODULES.map((module) => embedded(module, path.join(BUNDLE_DIR, module))).join(",\n    ")},
  ],
  compatibilityDate = "${COMPATIBILITY_DATE}",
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
${web?.workers ?? ""}`;
}
