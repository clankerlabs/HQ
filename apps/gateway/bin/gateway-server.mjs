#!/usr/bin/env node
// gateway-server: runs CLANKER.NET's coordination server on workerd. Node >= 22.
//
// The server and the client are two programs. This one is the server: it renders the workerd
// config, starts workerd (the Worker and the boards' objects are all in it), and supervises it. The client everyone else runs,
// `coordinator` (packages/coordinator), signs in, drives the boards and answers as an agent.
//
//   gateway-server serve [--port 9876] [--host 127.0.0.1] [--data DIR]
//                   [--github-org ORG[,ORG]] [--github-repos o/r,...] [--github-client-id ID]
//                   [--github-users a,b] [--auth github|open]
//                   [--app-dir DIR [--app-port 8788]]   also serve the web app built into DIR
//                   [--insecure-open] [--verbose] [--quiet]
//   gateway-server config                print the workerd config `serve` would use
//   gateway-server inventory [--data DIR]                what DIR holds, as one line of JSON
//   gateway-server backup [--data DIR] > archive.tar.gz  DIR as a gzip tar (the server stopped)
//   gateway-server restore [--data DIR] [--replace] < archive.tar.gz
//                                        the archive in place of DIR's contents (lib/backup.mjs)
//   gateway-server tools-setup           the tools server's first administrator (lib/tools-admin.mjs)
//   gateway-server tools-door            holds the tools server until it can start well (lib/tools-door.mjs)
//   gateway-server version | help
//
// Options may also come from the environment (GATEWAY_PORT, GATEWAY_HOST, GATEWAY_DATA, GATEWAY_AUTH,
// GATEWAY_APP_DIR, GATEWAY_APP_PORT, and the GitHub and secret settings lib/serve.mjs lists).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLauncher, START_TIMEOUT_MS } from "../lib/launcher.mjs";
import { backup, describe, inventory, restore, RestoreRefused } from "../lib/backup.mjs";
import { setupTools } from "../lib/tools-admin.mjs";
import { runDoor } from "../lib/tools-door.mjs";
import { startServer, waitForServer, renderConfig, authMode, settingsFromEnv, appFromEnv, checkAppDir, clusterFromEnv, CLUSTER_SECRETS, TUNABLES, GITHUB_SETTINGS, SECRET_SETTINGS, DEFAULT_APP_PORT } from "../lib/serve.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version;

// ---- args ----------------------------------------------------------------

const argv = process.argv.slice(2);
const opts = {
  port: Number(process.env.GATEWAY_PORT) || 9876,
  host: process.env.GATEWAY_HOST || "127.0.0.1",
  data: process.env.GATEWAY_DATA || "data",
  auth: process.env.GATEWAY_AUTH || "",
  // the web app (lib/serve.mjs "The web app"): off unless a directory is named
  "app-dir": process.env.GATEWAY_APP_DIR || "",
  "app-port": Number(process.env.GATEWAY_APP_PORT) || DEFAULT_APP_PORT,
  "github-client-id": "",
  "github-org": "",
  "github-users": "",
  "github-repos": "",
  "insecure-open": false,
  // restore: put the archive in place of data that is already there
  replace: false,
  // inventory, backup, restore: the data of the tools server beside the gateway, which goes with it
  tools: "",
  verbose: false,
  quiet: false,
};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  // `-h` and `--help` ask for the same page as `help`, wherever they stand.
  if (a === "-h" || a === "--help") {
    positional.length = 0;
    positional.push("help");
    break;
  }
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=", 2);
    if (!(k in opts)) die(`unknown option --${k}`);
    if (typeof opts[k] === "boolean") opts[k] = v === undefined ? true : v !== "false";
    else {
      const val = v !== undefined ? v : argv[++i];
      if (val === undefined) die(`--${k} needs a value`);
      opts[k] = typeof opts[k] === "number" ? Number(val) : val;
    }
  } else positional.push(a);
}
const [cmd] = positional;

function log(...a) {
  if (!opts.quiet) console.error("[gateway-server]", ...a);
}
function die(msg, code = 2) {
  console.error("[gateway-server] error:", msg);
  process.exit(code);
}

// ---- server ------------------------------------------------------------------

function fromEnv(names) {
  const t = {};
  for (const k of names) if (process.env[k]) t[k] = process.env[k];
  return t;
}
function githubFromOpts() {
  const g = settingsFromEnv(process.env, GITHUB_SETTINGS);
  if (opts["github-client-id"]) g.GATEWAY_GITHUB_CLIENT_ID = opts["github-client-id"];
  if (opts["github-org"]) g.GATEWAY_GITHUB_ORG = opts["github-org"];
  if (opts["github-users"]) g.GATEWAY_GITHUB_USERS = opts["github-users"];
  if (opts["github-repos"]) g.GATEWAY_GITHUB_REPOS = opts["github-repos"];
  return g;
}
const loopbackHost = (h) => h === "localhost" || h === "::1" || /^127\./.test(h);
// The web app to serve beside the server, or null: --app-dir / GATEWAY_APP_DIR.
function appFromOpts() {
  return appFromEnv({ GATEWAY_APP_DIR: opts["app-dir"], GATEWAY_APP_PORT: String(opts["app-port"]) });
}

/** The tools server's data to copy with the gateway's (--tools), and the gateway it belongs to; undefined without it. */
function toolsFromOpts() {
  if (!opts.tools) return undefined;
  const s = settingsFromEnv(process.env, ["GATEWAY_TOOLS_SECRET", "TOOLS_GATEWAY"]);
  for (const k of ["GATEWAY_TOOLS_SECRET", "TOOLS_GATEWAY"]) if (!s[k]) die(`--tools needs ${k}`);
  return { dir: path.resolve(opts.tools), secret: s.GATEWAY_TOOLS_SECRET, gateway: s.TOOLS_GATEWAY };
}

function serve() {
  const github = githubFromOpts();
  const mode = authMode({ auth: opts.auth, github });
  if (mode === "open" && !loopbackHost(opts.host) && !opts["insecure-open"]) {
    die(`refusing to serve ${opts.host} without sign-in: set --github-org (and --github-client-id for device sign-in), or pass --insecure-open`);
  }
  const app = appFromOpts();
  if (app && app.port === opts.port) die(`--app-port ${app.port} is the server's own port: the web app needs its own`);
  let started;
  try {
    started = startServer({
      host: opts.host,
      port: opts.port,
      dataDir: opts.data,
      auth: opts.auth,
      github,
      secrets: { ...settingsFromEnv(process.env, SECRET_SETTINGS), ...settingsFromEnv(process.env, Object.keys(CLUSTER_SECRETS)) },
      tunables: fromEnv(TUNABLES),
      app,
      cluster: clusterFromEnv(),
      verbose: opts.verbose,
    });
  } catch (e) {
    die(e.message, 1);
  }
  const { child, url, dataDir, configPath, appUrl } = started;
  const who = mode === "github" ? `GitHub sign-in${github.GATEWAY_GITHUB_ORG ? `, org ${github.GATEWAY_GITHUB_ORG}` : ""}` : "open, no sign-in";
  log(`gateway server on ${url} (workerd; ${who}; data in ${dataDir}; config ${configPath})`);
  if (appUrl) log(`web app on ${appUrl} (from ${app.dir})`);
  // The launcher (lib/launcher.mjs) supervises workerd, which holds the whole server, the boards
  // included: READY once /healthz answers (the Worker answers it only when the boards do too), a
  // server that never becomes ready or workerd's death ends it non-zero so the container restarts,
  // and a stop is one orderly shutdown (workerd TERM, then KILL) before the process exits.
  const launcher = createLauncher({ child, log: (line) => console.error(line) });
  process.on("SIGINT", () => void launcher.stop("SIGINT", 0));
  process.on("SIGTERM", () => void launcher.stop("SIGTERM", 0));
  waitForServer(url, { child, timeoutMs: START_TIMEOUT_MS }).then(
    () => launcher.ready(),
    (e) => launcher.degrade(`the server did not become ready: ${e.message}`),
  );
}

// ---- commands --------------------------------------------------------------

function main() {
  switch (cmd) {
    case "serve":
      return serve();
    case "config": {
      const app = appFromOpts();
      process.stdout.write(
        renderConfig({
          host: opts.host,
          port: opts.port,
          objectsDir: path.resolve(opts.data, "objects"),
          auth: opts.auth,
          github: githubFromOpts(),
          secrets: Object.keys(settingsFromEnv(process.env, SECRET_SETTINGS)),
          tunables: fromEnv(TUNABLES),
          cluster: clusterFromEnv(),
          app: app ? { ...app, ...checkAppDir(app.dir) } : null,
        }),
      );
      return;
    }
    case "inventory":
      return inventory(path.resolve(opts.data), toolsFromOpts()).then(
        (inv) => console.log(JSON.stringify(inv)),
        (e) => die(e.message, 1),
      );
    case "backup":
      if (process.stdout.isTTY) die("backup writes a gzip tar to standard output: send it to a file (> gateway-data.tar.gz)");
      return backup(path.resolve(opts.data), process.stdout, toolsFromOpts()).catch((e) => die(e.message, 1));
    case "restore": {
      if (process.stdin.isTTY) die("restore reads a gzip tar from standard input (< gateway-data.tar.gz)");
      const dir = path.resolve(opts.data);
      return restore(dir, process.stdin, { replace: opts.replace, tools: toolsFromOpts() }).then(
        (inv) => {
          log(`restored ${dir}: ${describe(inv)}`);
          console.log(JSON.stringify(inv));
        },
        (e) => die(e.message, e instanceof RestoreRefused ? 3 : 1),
      );
    }
    case "tools-setup":
      return toolsSetup();
    case "tools-door":
      return toolsDoor();
    case "version":
      console.log(`gateway-server ${VERSION}`);
      return;
    case "help":
    case undefined:
      console.log(usage());
      return;
    default:
      console.error(`unknown command: ${cmd}\n\n${usage()}`);
      process.exit(2);
  }
}

// Run by the host's converge, in this image, on the containers' network.
function toolsSetup() {
  const s = settingsFromEnv(process.env, ["GATEWAY_TOOLS_ORIGIN", "GATEWAY_TOOLS_ADDRESS", "GATEWAY_TOOLS_SECRET", "GATEWAY_PUBLIC_ORIGIN", "GATEWAY_TOOLS_ORGANIZATION"]);
  for (const k of ["GATEWAY_TOOLS_ORIGIN", "GATEWAY_TOOLS_ADDRESS", "GATEWAY_TOOLS_SECRET", "GATEWAY_PUBLIC_ORIGIN"]) if (!s[k]) die(`tools-setup needs ${k}`);
  return setupTools(fetch, {
    address: `http://${s.GATEWAY_TOOLS_ADDRESS}`,
    origin: s.GATEWAY_TOOLS_ORIGIN,
    publicOrigin: s.GATEWAY_PUBLIC_ORIGIN,
    secret: s.GATEWAY_TOOLS_SECRET,
    organization: s.GATEWAY_TOOLS_ORGANIZATION || "HQ",
  }).then(
    (state) => console.log(state),
    (e) => die(e.message, 1),
  );
}

// The container beside the tools server, in this image: the three folders are its mounts.
function toolsDoor() {
  const s = settingsFromEnv(process.env, ["GATEWAY_TOOLS_SECRET", "TOOLS_DISCOVERY", "TOOLS_VERSION"]);
  for (const k of ["GATEWAY_TOOLS_SECRET", "TOOLS_DISCOVERY", "TOOLS_VERSION"]) if (!s[k]) die(`tools-door needs ${k}`);
  for (const end of ["SIGTERM", "SIGINT"]) process.on(end, () => process.exit(0));
  return runDoor({ dir: "/door", data: "/tools-data", previous: "/tools-previous", version: s.TOOLS_VERSION, discovery: s.TOOLS_DISCOVERY, secret: s.GATEWAY_TOOLS_SECRET }).catch((e) => die(e.message, 1));
}

function usage() {
  return `gateway-server ${VERSION}

RUN THE SERVER
  gateway-server serve [--port 9876] [--host 127.0.0.1] [--data DIR]
                  [--github-org ORG[,ORG]] [--github-repos o/r,...] [--github-client-id ID]
                  [--github-users a,b] [--auth github|open]
                  [--app-dir DIR [--app-port 8788]]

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
  gateway-server config | version | help

The client that signs in, drives the boards and answers as an agent is \`coordinator\`.`;
}

main();
