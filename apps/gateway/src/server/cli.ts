#!/usr/bin/env node
// gateway-server: runs CLANKER.NET's coordination server on workerd.
//
// The server and the client are two programs. This one is the server: it renders the workerd
// config, starts workerd (the Worker and the boards' objects are all in it), and supervises it. The client everyone
// else runs, `coordinator` (packages/coordinator), signs in, drives the boards and answers as an agent.
//
// Every option may also come from the environment (GATEWAY_PORT, GATEWAY_HOST, GATEWAY_DATA, GATEWAY_AUTH,
// GATEWAY_APP_DIR, GATEWAY_APP_PORT), as do the GitHub and secret settings (settings.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { messageOf } from "@clankerlabs/common/core/values";
import { setupTools } from "../tools/admin.ts";
import {
  backup,
  describe,
  inventory,
  restore,
  type ToolsData,
} from "./backup.ts";
import { createLauncher, START_TIMEOUT_MS } from "./launcher.ts";
import { startServer, waitForServer } from "./serve.ts";
import {
  appFromEnv,
  authMode,
  CLUSTER_SECRETS,
  checkAppDir,
  clusterFromEnv,
  DEFAULT_APP_PORT,
  GITHUB_SETTINGS,
  SECRET_SETTINGS,
  type Settings,
  settingsFromEnv,
  TUNABLES,
} from "./settings.ts";
import { runDoor } from "./tools-door.ts";
import { PACKAGE_ROOT, renderConfig } from "./workerd-config.ts";

const { env } = process;
const { version: VERSION } = JSON.parse(
  readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
) as { version: string };

const USAGE = `gateway-server ${VERSION}

RUN THE SERVER
  gateway-server serve [--port 9876] [--host 127.0.0.1] [--data DIR]
                  [--github-org ORG[,ORG]] [--github-repos o/r,...] [--github-client-id ID]
                  [--github-users a,b] [--auth github|open] [--insecure-open]
                  [--app-dir DIR [--app-port ${DEFAULT_APP_PORT}]] [--verbose] [--quiet]

THE TOOLS SERVER
  gateway-server tools-setup       make its first administrator, once (GATEWAY_TOOLS_*)
  gateway-server tools-door        hold it until the sign-in answers, then hand it its credentials

THE DATA (the server stopped)
  gateway-server inventory [--data DIR]          what DIR holds, as one line of JSON
  gateway-server backup [--data DIR]             DIR as a gzip tar, on standard output
  gateway-server restore [--data DIR] [--replace]
                  a gzip tar from standard input in place of DIR's contents; refused
                  when DIR holds data, unless --replace (exit 3, nothing changed)
  each with --tools DIR: the tools server's data too (TOOLS_GATEWAY, the gateway's name, and GATEWAY_TOOLS_SECRET)

OTHER
  gateway-server config            print the workerd config \`serve\` would use
  gateway-server version | help

The client that signs in, drives the boards and answers as an agent is \`coordinator\`.`;

/** An error for whoever runs the command, and the code it exits with: 1 failed, 2 asked for something it does not do, 3 refused with nothing changed. */
class CommandError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** What the command line asks for. */
function readArguments() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        port: { type: "string", default: env.GATEWAY_PORT || "9876" },
        host: { type: "string", default: env.GATEWAY_HOST || "127.0.0.1" },
        data: { type: "string", default: env.GATEWAY_DATA || "data" },
        auth: { type: "string", default: env.GATEWAY_AUTH || "" },
        "app-dir": { type: "string", default: env.GATEWAY_APP_DIR || "" },
        "app-port": { type: "string", default: env.GATEWAY_APP_PORT || "" },
        "github-client-id": { type: "string" },
        "github-org": { type: "string" },
        "github-users": { type: "string" },
        "github-repos": { type: "string" },
        "insecure-open": { type: "boolean", default: false },
        replace: { type: "boolean", default: false },
        tools: { type: "string", default: "" },
        verbose: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    throw new CommandError(messageOf(e));
  }
}
type Options = ReturnType<typeof readArguments>["values"];

const log = ({ quiet }: Options, line: string): void => {
  if (!quiet) console.error("[gateway-server]", line);
};

/** Settings a command cannot do without. */
function needed<const Name extends string>(
  command: string,
  names: readonly Name[],
): Record<Name, string> {
  const settings = settingsFromEnv(env, names);
  const missing = names.find((name) => !settings[name]);
  if (missing) throw new CommandError(`${command} needs ${missing}`);
  return settings as Record<Name, string>;
}

/** What `serve` and `config` go by: the options, over the environment. */
function serverOptions(options: Options) {
  const port = Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new CommandError(`--port ${options.port} is not a port`);
  const named = {
    GATEWAY_GITHUB_CLIENT_ID: options["github-client-id"],
    GATEWAY_GITHUB_ORG: options["github-org"],
    GATEWAY_GITHUB_USERS: options["github-users"],
    GATEWAY_GITHUB_REPOS: options["github-repos"],
  };
  const github: Settings = {
    ...settingsFromEnv(env, GITHUB_SETTINGS),
    ...Object.fromEntries(Object.entries(named).filter(([, value]) => value)),
  };
  const tunables: Settings = Object.fromEntries(
    TUNABLES.map((name) => [name, env[name]]),
  );
  const app = appFromEnv({
    GATEWAY_APP_DIR: options["app-dir"],
    GATEWAY_APP_PORT: options["app-port"],
  });
  return {
    host: options.host,
    port,
    auth: options.auth,
    github,
    tunables,
    app,
    cluster: clusterFromEnv(env),
  };
}

const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || host === "::1" || host.startsWith("127.");

function serve(options: Options): void {
  const server = serverOptions(options);
  const { host, port, github, app } = server;
  const mode = authMode(server);
  if (mode === "open" && !isLoopbackHost(host) && !options["insecure-open"]) {
    throw new CommandError(
      `refusing to serve ${host} without sign-in: set --github-org (and --github-client-id for device sign-in), or pass --insecure-open`,
    );
  }
  if (app?.port === port)
    throw new CommandError(
      `--app-port ${app.port} is the server's own port: the web app needs its own`,
    );
  const secrets = settingsFromEnv(env, [
    ...SECRET_SETTINGS,
    ...Object.keys(CLUSTER_SECRETS),
  ]);
  const { child, url, appUrl, dataDir, configPath } = startServer({
    ...server,
    dataDir: options.data,
    secrets,
    verbose: options.verbose,
  });
  const who =
    mode === "github"
      ? `GitHub sign-in${github.GATEWAY_GITHUB_ORG ? `, org ${github.GATEWAY_GITHUB_ORG}` : ""}`
      : "open, no sign-in";
  log(
    options,
    `gateway server on ${url} (workerd; ${who}; data in ${dataDir}; config ${configPath})`,
  );
  if (appUrl) log(options, `web app on ${appUrl} (from ${app?.dir})`);

  const launcher = createLauncher({ child });
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => launcher.stop(signal, 0));
  waitForServer(url, { child, timeoutMs: START_TIMEOUT_MS }).then(
    () => launcher.ready(),
    (e: unknown) =>
      launcher.degrade(`the server did not become ready: ${messageOf(e)}`),
  );
}

function printConfig(options: Options): void {
  const { app, ...server } = serverOptions(options);
  const secrets = Object.keys(settingsFromEnv(env, SECRET_SETTINGS));
  process.stdout.write(
    renderConfig({
      ...server,
      objectsDir: path.resolve(options.data, "objects"),
      secrets,
      app: app && { ...app, ...checkAppDir(app.dir) },
    }),
  );
}

/** The tools server's data to copy with the gateway's (--tools), and the gateway it belongs to; undefined without it. */
function toolsData({ tools }: Options): ToolsData | undefined {
  if (!tools) return undefined;
  const { GATEWAY_TOOLS_SECRET: secret, TOOLS_GATEWAY: gateway } = needed(
    "--tools",
    ["GATEWAY_TOOLS_SECRET", "TOOLS_GATEWAY"],
  );
  return { dir: path.resolve(tools), secret, gateway };
}
async function printBackup(options: Options): Promise<void> {
  if (process.stdout.isTTY)
    throw new CommandError(
      "backup writes a gzip tar to standard output: send it to a file (> gateway-data.tar.gz)",
    );
  await backup(path.resolve(options.data), process.stdout, toolsData(options));
}
async function restoreData(options: Options): Promise<void> {
  if (process.stdin.isTTY)
    throw new CommandError(
      "restore reads a gzip tar from standard input (< gateway-data.tar.gz)",
    );
  const dir = path.resolve(options.data);
  const tools = toolsData(options);
  const before = inventory(dir, tools);
  if (before.holdsData && !options.replace)
    throw new CommandError(
      `${dir} already holds a gateway's data (${describe(before)}): a restore replaces all of it, so it needs --replace`,
      3,
    );
  const restored = await restore(dir, process.stdin, tools);
  log(options, `restored ${dir}: ${describe(restored)}`);
  console.log(JSON.stringify(restored));
}

/** Run by the host's converge, in this image, on the containers' network. */
async function toolsSetup(): Promise<void> {
  const settings = needed("tools-setup", [
    "GATEWAY_TOOLS_ORIGIN",
    "GATEWAY_TOOLS_ADDRESS",
    "GATEWAY_TOOLS_SECRET",
    "GATEWAY_PUBLIC_ORIGIN",
  ]);
  const state = await setupTools(fetch, {
    address: `http://${settings.GATEWAY_TOOLS_ADDRESS}`,
    origin: settings.GATEWAY_TOOLS_ORIGIN,
    publicOrigin: settings.GATEWAY_PUBLIC_ORIGIN,
    secret: settings.GATEWAY_TOOLS_SECRET,
    organization: env.GATEWAY_TOOLS_ORGANIZATION || "HQ",
  });
  console.log(state);
}
/** The container beside the tools server, in this image: the three folders are its mounts. */
function toolsDoor(): Promise<void> {
  const {
    GATEWAY_TOOLS_SECRET: secret,
    TOOLS_DISCOVERY: discovery,
    TOOLS_VERSION: version,
  } = needed("tools-door", [
    "GATEWAY_TOOLS_SECRET",
    "TOOLS_DISCOVERY",
    "TOOLS_VERSION",
  ]);
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => process.exit(0));
  return runDoor({
    dir: "/door",
    data: "/tools-data",
    previous: "/tools-previous",
    version,
    discovery,
    secret,
  });
}

const COMMANDS: ReadonlyMap<
  string,
  (options: Options) => void | Promise<void>
> = new Map([
  ["serve", serve],
  ["config", printConfig],
  [
    "inventory",
    (options: Options) =>
      console.log(
        JSON.stringify(
          inventory(path.resolve(options.data), toolsData(options)),
        ),
      ),
  ],
  ["backup", printBackup],
  ["restore", restoreData],
  ["tools-setup", toolsSetup],
  ["tools-door", toolsDoor],
  ["version", () => console.log(`gateway-server ${VERSION}`)],
  ["help", () => console.log(USAGE)],
]);

async function main(): Promise<void> {
  const { values, positionals } = readArguments();
  const [name = "help"] = values.help ? [] : positionals;
  const command = COMMANDS.get(name);
  if (!command) throw new CommandError(`unknown command: ${name}\n\n${USAGE}`);
  await command(values);
}

main().catch((e: unknown) => {
  console.error("[gateway-server] error:", messageOf(e));
  process.exit(e instanceof CommandError ? e.exitCode : 1);
});
