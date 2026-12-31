// Starts the gateway server on workerd, Cloudflare's open-source Workers runtime (https://github.com/cloudflare/workerd):
// checks the settings, writes the config (`workerd-config.ts`) and runs `workerd serve` on it.
import {
  type ChildProcess,
  spawn,
  type StdioOptions,
} from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startEgressRelay } from "./egress-relay.ts";
import {
  type AppPlace,
  admissionProblem,
  allowsLocalNetwork,
  authMode,
  CLUSTER_SECRETS,
  checkAppDir,
  clusterProblem,
  DEFAULT_APP_PORT,
  identityProblem,
  SECRET_SETTINGS,
  type Settings,
} from "./settings.ts";
import { BUNDLE_DIR, renderConfig, WORKER_MODULES } from "./workerd-config.ts";

const WARN_NO_CLIENT_SECRET =
  "[gateway-server] warning: GATEWAY_GITHUB_CLIENT_SECRET is not set, so a GitHub token handed to POST /auth/token cannot be checked against this server's OAuth client; set it to refuse tokens of other apps";
const ASK_AGAIN_MS = 150;

/** Throws when the bundle is missing: workerd cannot start from sources. */
export function checkBundle(): void {
  const missing = WORKER_MODULES.map((module) =>
    path.join(BUNDLE_DIR, module),
  ).find((file) => !existsSync(file));
  if (missing)
    throw new Error(
      `${missing} is missing: build the server first (pnpm run build, apps/gateway/scripts/build.ts)`,
    );
}

export const workerdBinary = (): string =>
  path.join(
    path.dirname(
      createRequire(import.meta.url).resolve("workerd/package.json"),
    ),
    "bin",
    "workerd",
  );

export interface ServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly dataDir?: string;
  readonly auth?: string | undefined;
  readonly github?: Settings;
  readonly secrets?: Settings;
  readonly tunables?: Settings;
  /** The web app to serve too, on a port of its own. */
  readonly app?: { readonly dir: string; readonly port?: number } | null;
  readonly cluster?: Settings | null;
  readonly verbose?: boolean;
  readonly stdio?: StdioOptions;
  /** Where the proxy that is this server's only way out is named, the standard way. */
  readonly env?: Settings;
}
export interface StartedServer {
  readonly child: ChildProcess;
  readonly configPath: string;
  readonly dataDir: string;
  readonly url: string;
  readonly appUrl: string | null;
}

/** The environment of workerd: the only way its secrets reach it. */
function workerdEnv(secrets: Settings, inCluster: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [...SECRET_SETTINGS, ...Object.keys(CLUSTER_SECRETS)])
    delete env[name];
  for (const name of SECRET_SETTINGS)
    if (secrets[name]) env[name] = secrets[name];
  if (inCluster)
    for (const [name, workerdName] of Object.entries(CLUSTER_SECRETS))
      if (secrets[name]) env[workerdName] = secrets[name];
  return env;
}

/** Writes <data>/workerd.capnp and starts workerd on it. It answers a moment later: `waitForServer`. */
export function startServer({
  host = "127.0.0.1",
  port = 9876,
  dataDir = "data",
  auth,
  github = {},
  secrets = {},
  tunables = {},
  app = null,
  cluster = null,
  verbose = false,
  stdio = "inherit",
  env = process.env,
}: ServerOptions = {}): StartedServer {
  const problem =
    admissionProblem({ auth, github }) ??
    clusterProblem({ cluster, github, secrets }) ??
    identityProblem({ github, secrets });
  if (problem) throw new Error(problem);
  if (
    authMode({ auth, github }) === "github" &&
    github.GATEWAY_GITHUB_CLIENT_ID &&
    !secrets.GATEWAY_GITHUB_CLIENT_SECRET
  )
    console.error(WARN_NO_CLIENT_SECRET);
  checkBundle();

  const data = path.resolve(dataDir);
  const objectsDir = path.join(data, "objects");
  mkdirSync(objectsDir, { recursive: true });
  const place: AppPlace | null = app && {
    dir: path.resolve(app.dir),
    port: app.port ?? DEFAULT_APP_PORT,
  };
  const served = place && { ...place, ...checkAppDir(place.dir) };

  const proxy = (env.HTTPS_PROXY || env.https_proxy || "").trim();
  const socketPath = path.join(data, "egress-relay.sock");
  const relay = proxy
    ? startEgressRelay({
        socketPath,
        proxy,
        noProxy: env.NO_PROXY || env.no_proxy || "",
        allowLocal: allowsLocalNetwork(github),
      })
    : null;

  const configPath = path.join(data, "workerd.capnp");
  const present = SECRET_SETTINGS.filter((name) => secrets[name]);
  writeFileSync(
    configPath,
    renderConfig({
      host,
      port,
      objectsDir,
      auth,
      github,
      secrets: present,
      tunables,
      app: served,
      cluster,
      egress: relay && { socketPath },
    }),
  );
  // Cluster mode is workerd's experimental one.
  const args = [
    "serve",
    ...(cluster ? ["--experimental"] : []),
    configPath,
    "-I",
    "/",
    ...(verbose ? ["--verbose"] : []),
  ];
  const child = spawn(workerdBinary(), args, {
    stdio,
    env: workerdEnv(secrets, !!cluster),
  });
  if (relay) child.once("exit", () => relay.close());
  return {
    child,
    configPath,
    dataDir: data,
    url: `http://${host}:${port}`,
    appUrl: place && `http://${host}:${place.port}`,
  };
}

const isHealthy = (url: string): Promise<boolean> =>
  fetch(`${url}/healthz`).then(
    ({ ok }) => ok,
    () => false,
  );

/** Resolves once the server at `url` answers that it is healthy; rejects when `child` ends first, or it takes too long. */
export async function waitForServer(
  url: string,
  {
    timeoutMs = 30_000,
    child,
  }: { readonly timeoutMs?: number; readonly child?: ChildProcess } = {},
): Promise<void> {
  for (
    const deadline = Date.now() + timeoutMs;
    Date.now() < deadline;
    await sleep(ASK_AGAIN_MS)
  ) {
    if (child && child.exitCode !== null)
      throw new Error(`workerd exited with code ${child.exitCode}`);
    if (await isHealthy(url)) return;
  }
  throw new Error(`server at ${url} did not become ready in ${timeoutMs} ms`);
}
