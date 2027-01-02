// Shared helpers for the test suites: a server per suite on a free port,
// an HTTP client, a CLI runner, and small git fixtures.
import { stripTypeScriptTypes } from "node:module";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomInt, verify, type KeyLike } from "node:crypto";
import {
  cpSync,
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GIT_ENV,
  git,
  listen,
  sleep,
  tempDir,
  waitFor,
} from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { startServer, waitForServer } from "../src/server/serve.ts";
import { findVerb } from "../../../packages/coordinator/src/commands/table.ts";

export const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
// The two programs: the client everyone runs (packages/coordinator) and the server (src/server/cli.ts).
export const CLI = path.join(
  projectRoot,
  "..",
  "..",
  "packages",
  "coordinator",
  "bin",
  "coordinator.mjs",
);
export const SERVER_CLI = path.join(projectRoot, "dist", "gateway-server.js");

/** The ports `freePort` picks from: below the range a system hands out by itself (32768 and up on Linux, 49152 elsewhere). */
export const TEST_PORTS = { from: 20000, to: 32000 };

const canBind = (port: number) =>
  new Promise<boolean>((resolve, reject) => {
    const s = createServer();
    s.once("error", (e: NodeJS.ErrnoException) =>
      e.code === "EADDRINUSE" || e.code === "EACCES"
        ? resolve(false)
        : reject(e),
    );
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

// The ports the test processes of this machine have taken, one file each. Asking whether a port can be bound is not
// enough: a port picked for a server that starts a second later looks free to the test file beside it, and the second
// server on it dies while the first one answers its health check, so a test would go on against another test's server.
const CLAIMS = path.join(tmpdir(), "cb-test-ports");
const CLAIM_MAX_AGE_MS = 60 * 60 * 1000;
const claimed = new Set<string>();
process.once("exit", () => {
  for (const file of claimed) rmSync(file, { force: true });
});

/** Takes a port for this process until it exits: true for one process only. A claim a killed process left ends after an hour. */
function claimPort(port: number): boolean {
  mkdirSync(CLAIMS, { recursive: true });
  const file = path.join(CLAIMS, String(port));
  const age =
    Date.now() -
    (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  if (age > CLAIM_MAX_AGE_MS && !claimed.has(file))
    rmSync(file, { force: true });
  try {
    writeFileSync(file, String(process.pid), { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  claimed.add(file);
  return true;
}

// A port nothing listens on and no other test was given, for a server that binds it a moment later. Not `listen(0)`: that
// port comes from the range every outgoing connection and every other `listen(0)` draws from, so the test files running
// beside this one can be given it before workerd binds it ("Address already in use"). `pick` is for the test of this.
export async function freePort(
  pick = () => randomInt(TEST_PORTS.from, TEST_PORTS.to),
) {
  for (let tries = 0; tries < 50; tries += 1) {
    const port = pick();
    if (claimPort(port) && (await canBind(port))) return port;
  }
  throw new Error(
    `no free port found between ${TEST_PORTS.from} and ${TEST_PORTS.to}`,
  );
}

// The fake ACP agent (test/fake-acp.ts) checks every line it reads and every line it
// writes against the official schema, and records what is wrong. Call this once in a test file,
// and call what it returns when the file's tests are done: a line that broke the schema fails them.
// What the fake agent reads from the environment, every knob at its default: a test sets the ones it
// means to change, and the others are not left over from an earlier test of the same file.
export const fakeAcpEnv = (env = {}) => ({
  FAKE_ACP_MODE: "ask",
  FAKE_ACP_HARNESS: "claude",
  FAKE_ACP_INITIAL_MODE: "",
  FAKE_ACP_SET_MODE: "",
  FAKE_ACP_CARRIER: "",
  FAKE_ACP_LOAD: "",
  FAKE_ACP_PROTOCOL: "",
  FAKE_ACP_OPTIONS: "",
  FAKE_ACP_TITLE: "",
  FAKE_ACP_COMMAND: "",
  FAKE_ACP_FOREIGN: "",
  FAKE_ACP_RECORD: "",
  FAKE_ACP_STDERR: "",
  INITIAL_AGENT_MODE: "",
  FAKE_ACP_SAY: "",
  FAKE_ACP_SAY_BY: "",
  FAKE_ACP_RELAY: "",
  FAKE_ACP_BETWEEN: "",
  FAKE_CREDS: "",
  FAKE_ACP_NEW_DELAY_MS: "",
  ...env,
});

export function watchAcpViolations() {
  const file = path.join(tempDir("acp-violations-"), "violations.jsonl");
  process.env.FAKE_ACP_VIOLATIONS = file;
  return () => {
    const found = existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean)
      : [];
    if (found.length)
      throw new Error(
        `${found.length} line(s) of the Agent Client Protocol broke the official schema:\n${found.slice(0, 5).join("\n")}`,
      );
  };
}

// The web app's own worker and header rules (apps/client/pages), which stand beside the built app in
// the directory a host serves. The app's build takes the worker's types out, as here.
const APP_PAGES = path.resolve(projectRoot, "..", "client", "pages");
export const APP_WORKER = stripTypeScriptTypes(
  readFileSync(path.join(APP_PAGES, "_worker.ts"), "utf8"),
);

// An app directory as the image holds it: the fixture "build" under
// test/fixtures/app plus the app's worker and header rules.
export function appDir() {
  const dir = tempDir("cb-app-");
  cpSync(path.join(projectRoot, "test", "fixtures", "app"), dir, {
    recursive: true,
  });
  writeFileSync(path.join(dir, "_worker.js"), APP_WORKER);
  copyFileSync(path.join(APP_PAGES, "_headers"), path.join(dir, "_headers"));
  return dir;
}

// The variables that name a machine's proxy. A gateway that finds one sends its outbound calls through a relay on
// a unix socket in its data folder (src/server/serve.ts), which is right for a machine behind a proxy and not what
// these suites are about: a test server runs as it would on a machine with none, so a developer's or a sandbox's
// own proxy does not change the config the tests read. egress-relay.test.ts names the one it wants itself.
const PROXY_VARS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
];
function withoutProxy(env = process.env) {
  const out = { ...env };
  for (const k of PROXY_VARS) delete out[k];
  return out;
}

// Starts workerd through src/server/serve.ts (or through src/server/cli.ts when viaCli is set).
// With `app` (a directory) the web app is served too, on `appUrl`.

/** Variables of the environment, as a test names them. */
type Vars = Record<string, string>;

export interface TestServerOptions {
  github?: Vars;
  secrets?: Vars;
  tunables?: Vars;
  cluster?: Vars | null;
  dataDir?: string;
  viaCli?: boolean;
  /** The built web app's folder. */
  app?: string;
  /** A test that must know the address before the server starts (two gateways that name each other). */
  port?: number;
}

export type TestServer = Awaited<ReturnType<typeof testServer>>;

export async function testServer({
  github = {},
  secrets = {},
  tunables = {},
  cluster = null,
  dataDir = tempDir("cb-data-"),
  viaCli = false,
  app = "",
  port: wanted,
}: TestServerOptions = {}) {
  // The suites sign in far more often than a person does: the limits on the open endpoints (src/auth/web-sign-in.ts)
  // are lifted a thousandfold unless a test names its own scale (the limit tests set it to 1).
  tunables = { GATEWAY_OPEN_RATE_SCALE: "1000", ...tunables };
  const port = wanted ?? (await freePort());
  const appPort = app ? await freePort() : 0;
  let child: ChildProcess;
  let url = `http://127.0.0.1:${port}`;
  let log = "";
  if (viaCli) {
    const appEnv = app
      ? { GATEWAY_APP_DIR: app, GATEWAY_APP_PORT: String(appPort) }
      : {};
    child = spawn(
      process.execPath,
      [SERVER_CLI, "serve", "--port", String(port), "--data", dataDir],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...withoutProxy(),
          ...tunables,
          ...github,
          ...secrets,
          ...(cluster ?? {}),
          ...appEnv,
        },
      },
    );
  } else {
    ({ child, url } = startServer({
      port,
      dataDir,
      github,
      secrets,
      tunables,
      cluster,
      app: app ? { dir: app, port: appPort } : null,
      stdio: ["ignore", "pipe", "pipe"],
      env: withoutProxy(),
    }));
  }
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  try {
    await waitForServer(url, { child });
  } catch (e) {
    // Its last words may arrive after its exit: they are all read once its streams have closed.
    const closed = new Promise((r) => child.once("close", r));
    child.kill("SIGKILL");
    await Promise.race([closed, sleep(2000)]);
    throw new Error(
      `${(e as Error).message}: ${log.trim().slice(-2000) || "it said nothing"}`,
      { cause: e },
    );
  }
  return {
    url,
    appUrl: app ? `http://127.0.0.1:${appPort}` : null,
    port,
    dataDir,
    child,
    get log() {
      return log;
    },
    async stop() {
      // A process that a signal ended has no exit code: it is gone too.
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    },
    cleanup() {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export type Client = ReturnType<typeof client>;

export function client(url: string, ws: string, { token = "" } = {}) {
  const base = `${url}/w/${ws}`;
  return async (
    method: string,
    p: string,
    body?: unknown,
    { bearer = token, raw = false } = {},
  ) => {
    const headers: Vars = {};
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (body !== undefined && !raw)
      headers["content-type"] = "application/json";
    const r = await fetch(base + p, {
      method,
      headers,
      body:
        body === undefined
          ? undefined
          : raw
            ? (body as string)
            : JSON.stringify(body),
    });
    const ct = r.headers.get("content-type") || "";
    const text = await r.text();
    const data = ct.includes("json") ? JSON.parse(text) : text;
    return { status: r.status, ok: r.ok, data };
  };
}

// Opens a WebSocket and collects parsed frames. A token is never put in the URL: a signed-in client
// asks for a single-use ticket first, as the coordinator does. `ticket` names one already minted.
export type WsClient = ReturnType<typeof wsClient>;

export function wsClient(
  url: string,
  ws: string,
  {
    agent,
    token = "",
    ticket = "",
  }: { agent?: string; token?: string; ticket?: string } = {},
) {
  const frames: Json[] = [];
  let sock: WebSocket | null = null;
  const opened = (async () => {
    let t = ticket;
    if (token && !t) {
      const r = await fetch(`${url}/auth/ws-ticket`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ workspace: ws }),
      });
      if (!r.ok) throw new Error(`no ticket: ${r.status}`);
      t = JSON.parse(await r.text()).ticket;
    }
    const u = `${url.replace(/^http/, "ws")}/w/${ws}/ws?${agent ? `agent=${agent}` : ""}${t ? `&ticket=${t}` : ""}`;
    const opening = new WebSocket(u);
    sock = opening;
    opening.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
    await new Promise((res, rej) => {
      opening.onopen = res;
      opening.onerror = () => rej(new Error("websocket error"));
    });
  })();
  // A refusal is read by the test through `opened`; an unread one must not end the process.
  opened.catch(() => {});
  return {
    get sock() {
      return sock;
    },
    frames,
    opened,
    send: (o: unknown) =>
      sock!.send(typeof o === "string" ? o : JSON.stringify(o)),
    events: (type?: string) =>
      frames
        .filter((f) => f.kind === "event" && (!type || f.event.type === type))
        .map((f) => f.event),
    async next(pred: (frame: Json) => unknown, timeoutMs = 5000) {
      return waitFor<Json>(() => frames.find(pred), {
        timeoutMs,
        every: 20,
        what: "websocket frame",
      });
    },
    close: () => sock?.close(),
  };
}

// ---- git fixtures ---------------------------------------------------------------

// A bare origin with one commit on main. Returns { origin, seed, c0 }.
export function makeRemote(dir: string) {
  const origin = path.join(dir, "origin.git");
  git(dir, "init", "--bare", "--initial-branch=main", origin);
  const seed = path.join(dir, "seed");
  git(dir, "clone", "--quiet", origin, seed);
  git(seed, "checkout", "-q", "-b", "main");
  writeFileSync(path.join(seed, "README.md"), "# demo\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "initial");
  git(seed, "push", "-q", "origin", "main");
  return { origin, seed, c0: git(seed, "rev-parse", "HEAD") };
}

export function commitAndPush(
  repoDir: string,
  file: string,
  content: string,
  message: string,
) {
  writeFileSync(path.join(repoDir, file), content);
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-q", "-m", message);
  git(repoDir, "push", "-q", "origin", "HEAD");
  return git(repoDir, "rev-parse", "HEAD");
}

// ---- CLI runner ----------------------------------------------------------------

// `--quiet` goes after the verb's words (every option does), and only to a verb that takes it.
export function quietly(args: string[]): string[] {
  const { entry, rest } = findVerb(args);
  if (!entry?.options.quiet) return args;
  return [...args.slice(0, args.length - rest.length), "--quiet", ...rest];
}

export type CliRunner = ReturnType<typeof cliRunner>;

export function cliRunner({ url, ws }: { url: string; ws: string }) {
  return function run(
    agent: string,
    root: string,
    args: string[],
    { env = {}, input }: { env?: Vars; input?: string } = {},
  ) {
    mkdirSync(root, { recursive: true });
    const r = spawnSync(process.execPath, [CLI, ...quietly(args)], {
      cwd: root,
      encoding: "utf8",
      input,
      env: {
        ...process.env,
        ...GIT_ENV,
        GATEWAY_CONFIG_DIR: path.join(root, ".gateway-config"),
        GATEWAY_SERVER: url,
        GATEWAY_WORKSPACE: ws,
        GATEWAY_AGENT: agent,
        GATEWAY_ROOT: root,
        ...env,
      },
    });
    const lines = r.stdout.trim().split("\n").filter(Boolean);
    let json: Json = null;
    try {
      json = JSON.parse(lines.at(-1)!);
    } catch {
      /* not json */
    }
    return {
      code: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      lines,
      json,
      jsonLines: () => lines.map((l) => JSON.parse(l)),
    };
  };
}

export function cliDaemon(
  { url, ws }: { url: string; ws: string },
  agent: string,
  root: string,
  args: string[],
  env: Vars = {},
) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ...GIT_ENV,
      GATEWAY_CONFIG_DIR: path.join(root, ".gateway-config"),
      GATEWAY_SERVER: url,
      GATEWAY_WORKSPACE: ws,
      GATEWAY_AGENT: agent,
      GATEWAY_ROOT: root,
      ...env,
    },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return {
    child,
    get log() {
      return out;
    },
    async stop() {
      // A process that a signal ended has no exit code: it is gone too.
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    },
  };
}

// ---- a fake GitHub ---------------------------------------------------------------
// Enough of api.github.com and github.com for sign-in: GET /user, org
// membership, and the device flow. `users` maps a GitHub token to a user;
// `orgs` maps an org to its active member logins.
// With `app: { id, publicKey, installations: {"o/r": id}, permissions: {"o/r": {login: role}} }`
// it also serves the GitHub App endpoints, checking the App's RS256 JWT.
// `app.teams` is `{ "org/slug": [logins] }`: the teams of an organisation, read with an installation token
// (`GET /orgs/:org/teams/:slug` and `.../memberships/:login`, 404 for a login that is not in the team or a
// team that does not exist). `app.teamForbidden` makes the membership read answer 403, as GitHub does for an
// App without the permission; `app.maxPermissions` makes the token request answer 422 for one it does not hold.
export interface FakeApp {
  id: number | string;
  publicKey: KeyLike;
  installations?: Record<string, number>;
  permissions?: Record<string, Record<string, string>>;
  orgInstallations?: Record<string, number>;
  teams?: Record<string, string[]>;
  teamForbidden?: boolean;
  outage?: boolean;
  maxPermissions?: Record<string, string>;
}

interface FakeGithubOptions {
  users?: Record<
    string,
    { login: string; id: number; [field: string]: unknown }
  >;
  orgs?: Record<string, string[]>;
  app?: FakeApp | null;
  foreignTokens?: string[];
}

export type FakeGithub = Awaited<ReturnType<typeof fakeGithub>>;

export async function fakeGithub({
  users = {},
  orgs = {},
  app = null,
  foreignTokens = [],
}: FakeGithubOptions = {}) {
  const minted: {
    token: string;
    installation: number;
    repositories?: string[];
    permissions?: Record<string, string>;
  }[] = []; // installation tokens handed out
  const jwtOk = (auth?: string) => {
    const t = (auth ?? "").replace(/^Bearer /, "");
    const [h, c, sig] = t.split(".");
    if (!app || !c || !sig) return false;
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    const ok = verify(
      "RSA-SHA256",
      Buffer.from(`${h}.${c}`),
      app.publicKey,
      Buffer.from(sig, "base64url"),
    );
    const now = Math.floor(Date.now() / 1000);
    return (
      ok &&
      claims.iss === String(app.id) &&
      claims.iat <= now &&
      claims.exp > now
    );
  };
  const devices = new Map<
    string,
    {
      user_code: string;
      token: string | null;
      client_id?: string;
      scope?: string;
      denied?: boolean;
    }
  >(); // by device_code
  const webCodes = new Map<string, { token: string; used: boolean }>();
  const checks: { client_id: string; basic_client_id?: string }[] = []; // the audience checks the server asked
  const webExchanges: Record<string, string | undefined>[] = []; // what the server posted to /login/oauth/access_token for a code
  const webSecret = "cs-test-secret";
  const calls: { method?: string; url?: string; auth: string | null }[] = [];
  const state = {
    membershipsDown: false,
    appCodes: new Set<string>(),
    exchangeDelayMs: 0,
  };
  let n = 0;
  const server = createHttpServer((req, res) => {
    const url = req.url ?? "";
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      calls.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization ?? null,
      });
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const user = users[token];
      // An App made with a manifest: the code is good once.
      const manifest = url.match(/^\/app-manifests\/([^/]+)\/conversions$/);
      if (req.method === "POST" && manifest)
        return state.appCodes.delete(manifest[1]!)
          ? send(201, {
              id: 7,
              slug: "team-apps",
              client_id: "Iv1.made",
              client_secret: "typed-secret-made",
              pem: "PRIVATE-KEY",
              webhook_secret: null,
            })
          : send(404, { message: "Not Found" });
      if (req.method === "GET" && req.url === "/user")
        return user
          ? send(200, user)
          : send(401, { message: "Bad credentials" });
      // GitHub's "check a token" (POST /applications/{client_id}/token, basic auth client_id:client_secret):
      // 200 with the app the token was issued to, 404 for a token of another app (or none), 401 for a wrong secret.
      const chk = url.match(/^\/applications\/([^/]+)\/token$/);
      if (req.method === "POST" && chk) {
        const [cid, sec] = Buffer.from(
          (req.headers.authorization ?? "").replace(/^Basic /, ""),
          "base64",
        )
          .toString()
          .split(":");
        checks.push({
          client_id: decodeURIComponent(chk[1]!),
          basic_client_id: cid,
        });
        if (cid !== decodeURIComponent(chk[1]!) || sec !== webSecret)
          return send(401, { message: "Bad credentials" });
        const body = JSON.parse(raw || "{}");
        const u = users[body.access_token];
        if (!u || foreignTokens.includes(body.access_token))
          return send(404, { message: "Not Found" });
        return send(200, { app: { client_id: cid, name: "gateway" }, user: u });
      }
      const om = url.match(/^\/user\/memberships\/orgs\/([^/]+)$/);
      if (req.method === "GET" && om) {
        if (!user) return send(401, { message: "Bad credentials" });
        // `membershipsDown`: GitHub fails where a person's own organisation membership is asked (an outage).
        if (state.membershipsDown)
          return send(500, { message: "Server Error" });
        return (orgs[decodeURIComponent(om[1]!)] ?? []).includes(user.login)
          ? send(200, { state: "active", role: "member" })
          : send(404, { message: "Not Found" });
      }
      if (app) {
        const inst = url.match(/^\/repos\/([^/]+\/[^/]+)\/installation$/);
        if (req.method === "GET" && inst) {
          if (!jwtOk(req.headers.authorization))
            return send(401, {
              message: "A JSON web token could not be decoded",
            });
          const id = app.installations?.[inst[1]!.toLowerCase()];
          return id ? send(200, { id }) : send(404, { message: "Not Found" });
        }
        // The App on an ORGANISATION (`app.orgInstallations: {org: id}`): its installation, and a
        // login's membership asked with an installation token. `app.outage` makes GitHub fail where
        // the gates are asked (the permission lookup and the membership), as an outage does.
        const orgInst = url.match(/^\/orgs\/([^/]+)\/installation$/);
        if (req.method === "GET" && orgInst) {
          if (!jwtOk(req.headers.authorization))
            return send(401, {
              message: "A JSON web token could not be decoded",
            });
          const id =
            app.orgInstallations?.[
              decodeURIComponent(orgInst[1]!).toLowerCase()
            ];
          return id ? send(200, { id }) : send(404, { message: "Not Found" });
        }
        const orgMember = url.match(/^\/orgs\/([^/]+)\/memberships\/([^/]+)$/);
        if (req.method === "GET" && orgMember) {
          if (app.outage) return send(500, { message: "Server Error" });
          if (
            !minted.some(
              (m) => `Bearer ${m.token}` === req.headers.authorization,
            )
          )
            return send(401, { message: "Bad credentials" });
          const members = (orgs[decodeURIComponent(orgMember[1]!)] ?? []).map(
            (m) => m.toLowerCase(),
          );
          return members.includes(
            decodeURIComponent(orgMember[2]!).toLowerCase(),
          )
            ? send(200, { state: "active", role: "member" })
            : send(404, { message: "Not Found" });
        }
        // The teams of an organisation a login is in (src/auth/github-app.ts `teamsOf`), and a team's people.
        if (req.method === "POST" && url === "/graphql") {
          const { org, login } = JSON.parse(raw).variables;
          const nodes = Object.entries(app.teams ?? {})
            .filter(
              ([key, people]) =>
                key.startsWith(`${org}/`) && people.includes(login),
            )
            .map(([key]) => ({
              slug: key.split("/")[1],
              name: key.split("/")[1],
            }));
          return send(200, { data: { organization: { teams: { nodes } } } });
        }
        const teamPeople = url.match(
          /^\/orgs\/([^/]+)\/teams\/([^/]+)\/members\?per_page=(\d+)&page=(\d+)$/,
        );
        if (req.method === "GET" && teamPeople) {
          const [, org, slug, size, page] = teamPeople;
          const from = (Number(page) - 1) * Number(size);
          return send(
            200,
            (app.teams?.[`${org}/${slug}`] ?? [])
              .slice(from, from + Number(size))
              .map((login) => ({ login })),
          );
        }
        // A team of an organisation, and a login's membership of it, asked with an installation token.
        const teamAsk = url.match(
          /^\/orgs\/([^/]+)\/teams\/([^/]+)(\/memberships\/([^/]+))?$/,
        );
        if (req.method === "GET" && teamAsk) {
          if (
            !minted.some(
              (m) => `Bearer ${m.token}` === req.headers.authorization,
            )
          )
            return send(401, { message: "Bad credentials" });
          if (app.outage) return send(500, { message: "Server Error" });
          if (app.teamForbidden)
            return send(403, {
              message: "Resource not accessible by integration",
            });
          const members =
            app.teams?.[
              `${decodeURIComponent(teamAsk[1]!)}/${decodeURIComponent(teamAsk[2]!)}`.toLowerCase()
            ];
          if (!members) return send(404, { message: "Not Found" });
          if (!teamAsk[3])
            return send(200, { slug: decodeURIComponent(teamAsk[2]!) });
          return members
            .map((m) => m.toLowerCase())
            .includes(decodeURIComponent(teamAsk[4]!).toLowerCase())
            ? send(200, { state: "active", role: "member" })
            : send(404, { message: "Not Found" });
        }
        const at = url.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
        if (req.method === "POST" && at) {
          if (!jwtOk(req.headers.authorization))
            return send(401, {
              message: "A JSON web token could not be decoded",
            });
          const body = JSON.parse(raw || "{}");
          // An installation that does not hold a requested permission: GitHub answers 422.
          const rank: Record<string, number> = { read: 1, write: 2, admin: 3 };
          const granted = app.maxPermissions;
          if (
            granted &&
            Object.entries<string>(body.permissions ?? {}).some(
              ([k, v]) => (rank[granted[k] ?? ""] ?? 0) < rank[v]!,
            )
          ) {
            return send(422, {
              message: "The permissions requested exceed the installation's",
            });
          }
          const t = {
            token: `ghs_${minted.length + 1}_${at[1]}`,
            installation: Number(at[1]),
            repositories: body.repositories,
            permissions: body.permissions,
          };
          minted.push(t);
          return send(201, {
            token: t.token,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          });
        }
        // GET /user/:id, with an installation token: the account behind an id.
        const acct = url.match(/^\/user\/(\d+)$/);
        if (req.method === "GET" && acct) {
          if (
            !minted.some(
              (m) => `Bearer ${m.token}` === req.headers.authorization,
            )
          )
            return send(401, { message: "Bad credentials" });
          const u = Object.values(users).find(
            (x) => Number(x.id) === Number(acct[1]),
          );
          return u
            ? send(200, { login: u.login, id: u.id })
            : send(404, { message: "Not Found" });
        }
        const perm = url.match(
          /^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/,
        );
        if (req.method === "GET" && perm) {
          if (app.outage) return send(500, { message: "Server Error" });
          const tok = minted.find(
            (m) => `Bearer ${m.token}` === req.headers.authorization,
          );
          if (!tok) return send(401, { message: "Bad credentials" });
          const role =
            app.permissions?.[perm[1]!.toLowerCase()]?.[
              decodeURIComponent(perm[2]!).toLowerCase()
            ];
          if (!role) return send(404, { message: "Not Found" });
          const permission =
            role === "maintain" ? "write" : role === "triage" ? "read" : role;
          return send(200, {
            permission,
            role_name: role,
            user: { login: perm[2] },
          });
        }
      }
      const form = Object.fromEntries(new URLSearchParams(raw));
      if (req.method === "POST" && req.url === "/login/device/code") {
        const device_code = `dc-${++n}`;
        const user_code = `CODE-${String(n).padStart(4, "0")}`;
        devices.set(device_code, {
          user_code,
          token: null,
          client_id: form.client_id,
          scope: form.scope,
        });
        return send(200, {
          device_code,
          user_code,
          verification_uri: `${base}/login/device`,
          expires_in: 60,
          interval: 0.05,
        });
      }
      if (
        req.method === "POST" &&
        req.url === "/login/oauth/access_token" &&
        form.code !== undefined
      ) {
        // The redirect (web) flow: a code from /login/oauth/authorize, exchanged with the client secret.
        webExchanges.push({
          client_id: form.client_id,
          client_secret: form.client_secret,
          code: form.code,
          redirect_uri: form.redirect_uri,
        });
        const w = webCodes.get(form.code);
        if (form.client_secret !== webSecret || !w || w.used)
          return send(200, { error: "bad_verification_code" });
        w.used = true;
        // `exchangeDelayMs`: GitHub takes its time over the exchange.
        return setTimeout(
          () =>
            send(200, {
              access_token: w.token,
              token_type: "bearer",
              scope: "",
            }),
          state.exchangeDelayMs,
        );
      }
      if (req.method === "POST" && req.url === "/login/oauth/access_token") {
        const d = devices.get(form.device_code ?? "");
        if (!d) return send(200, { error: "expired_token" });
        if (d.denied) return send(200, { error: "access_denied" });
        if (!d.token) return send(200, { error: "authorization_pending" });
        return send(200, {
          access_token: d.token,
          token_type: "bearer",
          scope: d.scope,
        });
      }
      send(404, { message: "Not Found" });
    });
  });
  const { url: base } = await listen(server);
  const find = (userCode: string | string | undefined) =>
    [...devices.values()].find((d) => d.user_code === userCode)!;
  return {
    url: base,
    calls,
    state,
    devices,
    minted,
    webSecret,
    webExchanges,
    checks,
    // The person approved the redirect flow on github.com: the code GitHub sends back.
    issueCode(githubToken: string) {
      const code = `wc-${++n}`;
      webCodes.set(code, { token: githubToken, used: false });
      return code;
    },
    // The person approves the code on github.com, as `githubToken`'s user.
    approve(userCode: string | string | undefined, githubToken: string) {
      find(userCode).token = githubToken;
    },
    deny(userCode: string) {
      find(userCode).denied = true;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
