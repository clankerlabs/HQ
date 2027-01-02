// apps/client/e2e/harness.ts -- the built app, a REAL gateway with its boards,
// and a pod agent, on this machine, for the browser tests (chat.e2e.ts).
//
//   gateway   apps/gateway/src/server/serve.ts on workerd, open (no sign-in), so an
//             identity is `?as=` on a workspace route and the bearer's own
//             value on a board route -- what the session's token says in
//             production. The workspace's own board is made at start
//             (`POST /b`), by `owner`.
//   the app   apps/client/dist, served the way the Pages worker serves it (any path
//             that is not a file gets the shell)
//   the BFF   a few lines standing in for apps/client/pages/_worker.ts: `/auth/*`
//             answered from an `e2e_user` cookie; `/w/*`, `/connect*` and the
//             boards (`/b`, `/b/*`) forwarded to gateway as that user (a
//             `GET /connect/<name>/start` navigation turned into gateway's POST
//             and a 302 to the consent page it names; the return to
//             `/connect/<name>/callback` finished with gateway's signed-in POST
//             and a 302 to /you/connectors); the `/w/:ws/ws` socket
//             piped through. A board's answers are relayed as they arrive (its
//             event feed is a stream), an upload's raw bytes are piped, and --
//             the worker's own rule -- an upload must carry this app's Origin.
//             The real worker is executed by the root suite
//             (tests/app-worker.test.ts); what this proves is the APP against
//             the real server.
//   an agent  the coordinator client's `coordinator agent run` (packages/coordinator/src/agent/runner.ts) driving the
//             fake ACP agent its tests use (test/fake-acp.ts),
//             answering on the workspace's board.

import { generateKeyPairSync } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserType } from "playwright";
import { tempDir } from "@clankerlabs/common/testing";
import worker from "../pages/_worker.ts";

// What the harness reaches in the neighbouring programs through a path computed at run time (so
// the compiler cannot follow it): only the members it uses, at the shape it uses them.
interface GatewayServe {
  startServer(options: {
    port: number;
    dataDir: string;
    stdio: ["ignore", "pipe", "pipe"];
    github: Record<string, string>;
    secrets: Record<string, string>;
    tunables: Record<string, string>;
  }): { child: ChildProcess; url: string };
  waitForServer(url: string, options: { child: ChildProcess }): Promise<void>;
}
interface GatewayHelpers {
  fakeGithub(options: {
    users: Record<string, GatewayUser>;
    orgs: Record<string, string[]>;
    app?: {
      id: number;
      publicKey: string;
      installations: Record<string, number>;
      orgInstallations: Record<string, number>;
      teams: Record<string, string[]>;
      permissions: Record<string, Record<string, string>>;
    };
  }): Promise<{ url: string; close(): Promise<void> }>;
}
interface CoordinatorClient {
  board: () => Promise<unknown>;
}
interface CoordinatorRunner {
  harnessEnv: Record<string, string>;
  stopped: boolean;
  start(): Promise<void>;
  loop(): Promise<void>;
  stop(): Promise<void>;
}
interface CoordinatorSpaces {
  Spaces: new (
    lead: CoordinatorRunner,
    options: CoordinatorRunnerOptions,
  ) => { start(): Promise<void> };
}
interface CoordinatorAgent {
  AgentRunner: new (options: CoordinatorRunnerOptions) => CoordinatorRunner;
}
interface CoordinatorRunnerOptions {
  client: CoordinatorClient;
  harness: string;
  command: string;
  args: string[];
  cwd: string;
  stateDir: string;
  pollWaitMs: number;
  flushMs: number;
  listen: AgentListen;
  login: object | undefined;
  podFile: string | null;
  selectCommand: string | undefined;
  tryDir: string | undefined;
  hostname: string | undefined;
  log: (message: string) => void;
}
interface CoordinatorLogin {
  loginSpec(harness: string): object;
}
interface CoordinatorClientModule {
  createClient(options: {
    server: string;
    workspace: string;
    agent: string;
    root: string;
    token: string;
  }): CoordinatorClient;
}

/** A person a signed-in gateway admits, by the GitHub login and id its fake GitHub answers. */
export interface GatewayUser {
  login: string;
  id: number;
}

/** What a test may ask of the gateway the harness starts. */
export interface GatewayOptions {
  settings?: Record<string, string>;
  secrets?: Record<string, string>;
  users?: Record<string, GatewayUser>;
  /** The team's repositories (`owner/name`), which every one of `users` may write to. */
  repos?: readonly string[];
  /** GitHub teams of the organisation `acme`, which every one of `users` is in: slug -> logins. Needs `repos`. */
  teams?: Record<string, string[]>;
  tunables?: Record<string, string>;
}

export interface HarnessOptions {
  workspace?: string;
  gateway?: GatewayOptions;
  owner?: string;
}

/** Who may ask an agent: 'owner' (the default a pod runs with) or 'workspace' (anyone on the board). */
export type AgentListen = "owner" | "workspace";

export interface AgentOptions {
  mode?: string;
  signedOut?: boolean;
  code?: string;
  repo?: string | null;
  pod?: boolean;
  /** The folder where changes are tried (images/bin/factory-try), and the dev address. */
  tryDir?: string;
  hostname?: string;
  write?: { file: string; text: string } | null;
  listen?: AgentListen;
  /** Which coding agent it is: claude (default), codex or antigravity. */
  harness?: string;
}

/** A message of a board, as its server answers it: the labels a run, a question or a review carry sit in `labels`. */
export interface BoardMessage {
  id: string;
  text: string;
  channel: string;
  re: string | null;
  by: { actor: string };
  deleted?: boolean;
  labels: Record<string, unknown>;
}

/** A review comment, as its server answers it. */
export interface ReviewComment {
  id: string;
  revision: number;
  path: string;
  side: string;
  line: number;
  body: string;
  author: string;
}

/**
 * A board or workspace server's answer body, as the tests read it. Each route answers its own few
 * fields; the tests name the field their route answers.
 */
export interface BoardData {
  id: string;
  state: string;
  message: BoardMessage;
  replies: BoardMessage[];
  messages: BoardMessage[];
  threads: { message: BoardMessage }[];
  channels: { path: string }[];
  task: { id: string };
  tasks: { message: BoardMessage }[];
  comments: ReviewComment[];
  decisions: { login: string; decision: string; note: string | null }[];
}

export interface ServerAnswer {
  status: number;
  data: BoardData;
}

/** An HTTP client for the gateway as one person: `call(method, path, body?)`. */
export type GatewayCall = (
  method: string,
  p: string,
  body?: unknown,
) => Promise<ServerAnswer>;

/** The workspace's board as one person: a call, and the shorthands for posting and reading a thread. */
export interface BoardCall extends GatewayCall {
  post(
    channel: string,
    text: string,
    extra?: Record<string, unknown>,
  ): Promise<BoardMessage>;
  reply(
    re: string,
    text: string,
    labels?: Record<string, unknown>,
  ): Promise<BoardMessage>;
  thread(id: string): Promise<BoardMessage[]>;
}

/** Faults a test can switch on, each for the next N requests (or, where it is a mode, until it is cleared). */
export interface Faults {
  dropPostResponse: number;
  hangPost: number;
  dropChannelLoad: number;
  feed: null | "forbidden" | "hang" | "gone";
  feedSilent: number;
  side: null | "forbidden";
}

/** What the fake agent was prompted with, one line of its log. */
export interface AgentPrompt {
  sessionId: string;
  text: string;
  images: unknown[];
  /** What it was on; absent for an agent that offers no model. */
  model?: string;
  effort?: string | null;
}

export interface AgentHandle {
  id: string;
  dir: string;
  prompts(): AgentPrompt[];
  crash(): void;
  stop(): Promise<void>;
}

export interface Harness {
  appUrl: string;
  gwUrl: string;
  /** Where people sign in with GitHub: a signed-in harness has a GitHub of its own. */
  githubUrl: string;
  dataDir: string;
  workspace: string;
  boardName: string;
  as: (who: string) => GatewayCall;
  board: (who: string) => BoardCall;
  startAgent(id: string, options?: AgentOptions): Promise<AgentHandle>;
  dropConnections(): void;
  faults: Faults;
  readonly gatewayLog: string;
  stop(): Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const CLIENT = path.resolve(here, "..");
export const GATEWAY = path.resolve(CLIENT, "..", "gateway");
// The coordinator client (the pod agent's program), a package of its own beside the server.
export const COORDINATOR = path.resolve(
  CLIENT,
  "..",
  "..",
  "packages",
  "coordinator",
);
const DIST = path.join(CLIENT, "dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
};

// Chromium for the browser tests: Playwright's own for its version; PW_CHROMIUM
// names another binary; and where this machine has a preinstalled one that
// Playwright's version does not look for, that one.
const PREINSTALLED = "/opt/pw-browsers/chromium";
export function launchBrowser(
  chromium: BrowserType,
  args: string[] = [],
  { whole = false } = {},
): Promise<Browser> {
  const executablePath =
    process.env.PW_CHROMIUM ||
    (!existsSync(chromium.executablePath()) && existsSync(PREINSTALLED)
      ? PREINSTALLED
      : undefined);
  // Playwright's own choice without a window is the headless shell, which refuses every notification, granted or not.
  return chromium.launch({
    args,
    ...(executablePath
      ? { executablePath }
      : whole
        ? { channel: "chromium" }
        : {}),
  });
}

/** The port a listening server holds. */
export function portOf(server: net.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the server is not listening on a port");
  return address.port;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = portOf(s);
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/** The session the real worker is given for an attached page; it comes back to this server as a bearer. */
const PAGE_SESSION = "cbt_page-view-for-";

const userOf = (req: http.IncomingMessage): string | null => {
  const m =
    /(?:^|;\s*)e2e_user=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || "") ??
    new RegExp(`^Bearer ${PAGE_SESSION}([A-Za-z0-9_-]+)$`).exec(
      req.headers.authorization || "",
    );
  return m?.[1] ?? null;
};

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/** The policy the app is served with (pages/_headers), so a test meets what a person's browser does. */
const APP_POLICY =
  /^ {2}Content-Security-Policy: (.*)$/m.exec(
    readFileSync(new URL("../pages/_headers", import.meta.url), "utf8"),
  )?.[1] ?? "";

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? "", "http://x");
  let file = path.join(DIST, decodeURIComponent(url.pathname));
  if (!file.startsWith(DIST)) return sendJson(res, 400, { error: "bad path" });
  if (!existsSync(file) || statSync(file).isDirectory()) {
    const html = `${file}.html`;
    file =
      existsSync(html) && !url.pathname.includes("[")
        ? html
        : path.join(DIST, "index.html");
  }
  // A dynamic route has no file of its own: the shell, as the Pages worker does.
  if (/^\/boards(\/|$)/.test(url.pathname))
    file = path.join(DIST, "index.html");
  res.writeHead(200, {
    "content-type": TYPES[path.extname(file)] || "application/octet-stream",
    "content-security-policy": APP_POLICY,
  });
  createReadStream(file).pipe(res);
}

// `gateway.settings` / `gateway.secrets`: more of gateway's own settings (the
// names src/server/settings.ts lists), for a test that needs the server configured --
// a connected service's issuer, say.  Both origins are always told to
// gateway (GATEWAY_PUBLIC_ORIGIN, GATEWAY_APP_ORIGIN), so a hop that returns
// the browser to the app lands on this harness.
//
// `gateway.users`: `{ <github token>: { login, id } }` runs gateway SIGNED IN
// instead of open -- against gateway's own fake GitHub (test/helpers.ts),
// every user admitted by name, one gateway token minted per user at start --
// and this BFF then forwards with `Authorization: Bearer <token>` the way
// the Pages worker does, never `?as=`.  A route that only a verified token
// opens (a connected service) needs this; the chat tests run open.
//
// `owner`: who makes the workspace's board (its creator manages it; everyone
// else reads, posts, reacts and labels). Signed in, it is the first user.
export async function startHarness({
  workspace = "e2e",
  gateway = {},
  owner = "root",
}: HarnessOptions = {}): Promise<Harness> {
  const { startServer, waitForServer } = (await import(
    path.join(GATEWAY, "src", "server", "serve.ts")
  )) as GatewayServe;
  const appPort = await freePort();
  const appUrl = `http://127.0.0.1:${appPort}`;
  const gwPort = await freePort();
  const dataDir = tempDir("e2e-gw-");
  const settings = {
    GATEWAY_PUBLIC_ORIGIN: `http://127.0.0.1:${gwPort}`,
    GATEWAY_APP_ORIGIN: appUrl,
    ...(gateway.settings || {}),
  };
  const secrets: Record<string, string> = { ...(gateway.secrets || {}) };
  let gh: Awaited<ReturnType<GatewayHelpers["fakeGithub"]>> | null = null;
  const tokens: Record<string, string> = {}; // login -> gateway token, signed-in mode only
  const users = gateway.users;
  if (users) {
    const { fakeGithub } = (await import(
      path.join(GATEWAY, "test", "helpers.ts")
    )) as GatewayHelpers;
    const repos = gateway.repos ?? [];
    const keys = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const writers = Object.fromEntries(
      Object.values(users).map((u) => [u.login, "write"]),
    );
    const teams = gateway.teams ?? {};
    gh = await fakeGithub({
      users,
      orgs: { acme: Object.values(users).map((u) => u.login) },
      ...(repos.length
        ? {
            app: {
              id: 77,
              publicKey: keys.publicKey,
              installations: Object.fromEntries(repos.map((r) => [r, 1])),
              orgInstallations: { acme: 1 },
              teams: Object.fromEntries(
                Object.entries(teams).map(([slug, t]) => [`acme/${slug}`, t]),
              ),
              permissions: Object.fromEntries(repos.map((r) => [r, writers])),
            },
          }
        : {}),
    });
    if (repos.length) {
      Object.assign(settings, {
        GATEWAY_GITHUB_REPOS: repos.join(","),
        GATEWAY_GITHUB_APP_ID: "77",
      });
      Object.assign(secrets, { GATEWAY_GITHUB_APP_KEY: keys.privateKey });
    }
    if (gateway.teams) Object.assign(settings, { GATEWAY_GITHUB_ORG: "acme" });
    Object.assign(settings, {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: Object.values(users)
        .map((u) => u.login)
        .join(","),
    });
  }
  const { child, url: gwUrl } = startServer({
    port: gwPort,
    dataDir,
    stdio: ["ignore", "pipe", "pipe"],
    github: settings,
    secrets,
    tunables: gateway.tunables || {},
  });
  let gwLog = "";
  child.stdout?.on("data", (d) => (gwLog += d));
  child.stderr?.on("data", (d) => (gwLog += d));
  await waitForServer(gwUrl, { child });
  if (gh) {
    for (const [githubToken, u] of Object.entries(users ?? {})) {
      const r = await fetch(`${gwUrl}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: githubToken }),
      });
      if (r.status !== 201)
        throw new Error(
          `no gateway token for ${u.login}: HTTP ${r.status} ${await r.text()}`,
        );
      tokens[u.login] = (await r.json()).token;
    }
  }
  // The person a forwarded request acts as: the session's bearer when signed
  // in, `?as=` when open.
  const forwardAs = (
    url: URL,
    headers: Record<string, string>,
    user: string,
  ) => {
    if (tokens[user]) headers.authorization = `Bearer ${tokens[user]}`;
    else url.searchParams.set("as", user);
  };
  // On a board route an open server takes the bearer's value as the caller's name.
  const bearerOf = (user: string) => `Bearer ${tokens[user] || user}`;
  const boardName = workspace.toLowerCase();

  // The workspace's own board, made by a person (an agent's token can make none).
  const firstUser = users ? Object.values(users)[0] : undefined;
  const boardOwner = gh && firstUser ? firstUser.login : owner;
  const made = await fetch(`${gwUrl}/b`, {
    method: "POST",
    headers: {
      authorization: bearerOf(boardOwner),
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: boardName }),
  });
  if (!made.ok)
    throw new Error(
      `no board for ${workspace}: HTTP ${made.status} ${await made.text()}`,
    );

  // Faults a test can switch on, each for the next N requests: what a flaky network and a dead server do
  // to the app (the real gateway behind it stays healthy).
  //   dropPostResponse  a post lands on the board and its answer never reaches the browser
  //   hangPost          a post is never forwarded and never answered (a request that hangs)
  //   dropChannelLoad   a channel's threads are cut off with no answer (the network failed)
  //   feed              null | 'forbidden' (403) | 'hang' (the stream never answers) | 'gone' (500), for every feed request
  //   feedSilent        a feed answers its headers and then says nothing (a stream that went quiet)
  //   side              null | 'forbidden': the workspace's live socket and its event log refuse the person (403)
  const faults: Faults = {
    dropPostResponse: 0,
    hangPost: 0,
    dropChannelLoad: 0,
    feed: null,
    feedSilent: 0,
    side: null,
  };
  const takeFault = (
    name: "dropPostResponse" | "hangPost" | "dropChannelLoad" | "feedSilent",
  ) => {
    if (faults[name] > 0) {
      faults[name] -= 1;
      return true;
    }
    return false;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const user = userOf(req);
    if (url.pathname === "/auth/config")
      return sendJson(res, 200, {
        workspace,
        github: { web: true, web_flow: true },
      });
    if (url.pathname === "/auth/whoami")
      return user
        ? sendJson(res, 200, { login: user, agent: user })
        : sendJson(res, 401, { error: "no session", code: "unauthorized" });
    if (url.pathname === "/auth/logout") {
      // The session ends here too: the cookie is gone.
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "set-cookie": "e2e_user=; Path=/; Max-Age=0",
      });
      return res.end('{"ok":true}');
    }
    // Connect, as the Pages worker does it: the browser's GET navigation to
    // `/connect/<name>/start` becomes gateway's `POST …/start` -> {url}, and
    // the browser is sent to that URL (the service's consent page).
    if (
      req.method === "GET" &&
      /^\/connect\/[^/]+\/start$/.test(url.pathname)
    ) {
      if (!user)
        return sendJson(res, 401, {
          error: "no session",
          code: "unauthorized",
        });
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      const key = req.headers["idempotency-key"];
      if (typeof key === "string") headers["idempotency-key"] = key;
      forwardAs(url, headers, user);
      const up = http.request(
        `${gwUrl}${url.pathname}${url.search}`,
        { method: "POST", headers },
        (r) => {
          let text = "";
          r.on("data", (d) => (text += d));
          r.on("end", () => {
            let data = null;
            try {
              data = JSON.parse(text);
            } catch {
              data = null;
            }
            if (r.statusCode !== 200 || !data || typeof data.url !== "string") {
              res.writeHead(
                r.statusCode === 200 ? 502 : (r.statusCode ?? 502),
                {
                  "content-type": "application/json",
                  "cache-control": "no-store",
                },
              );
              return res.end(text || JSON.stringify({ error: "no url" }));
            }
            res.writeHead(302, {
              location: data.url,
              "cache-control": "no-store",
            });
            return res.end();
          });
        },
      );
      up.on("error", (e) => sendJson(res, 502, { error: e.message }));
      up.end("{}");
      return undefined;
    }
    // The return from the consent page, as the Pages worker does it: gateway sends
    // the browser here with `code` and `state`; the signed-in call that finishes the
    // connection is this server's (`POST …/callback` as the person), and the browser
    // goes on to /you/connectors with the answer's query.
    if (
      req.method === "GET" &&
      /^\/connect\/[^/]+\/callback$/.test(url.pathname)
    ) {
      if (!user) {
        res.writeHead(302, { location: "/login", "cache-control": "no-store" });
        return res.end();
      }
      const body: Record<string, string> = {};
      for (const key of ["code", "state", "error", "iss"]) {
        const value = url.searchParams.get(key);
        if (value !== null) body[key] = value;
      }
      const to = new URL(`${gwUrl}${url.pathname}`);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      forwardAs(to, headers, user);
      const failed = () => {
        res.writeHead(302, {
          location: "/you/connectors?connect_error=failed",
          "cache-control": "no-store",
        });
        res.end();
      };
      const up = http.request(to, { method: "POST", headers }, (r) => {
        let text = "";
        r.on("data", (d) => (text += d));
        r.on("end", () => {
          let back = null;
          try {
            back = new URL(JSON.parse(text).location);
          } catch {
            back = null;
          }
          if (
            r.statusCode !== 200 ||
            !back ||
            back.pathname !== "/you/connectors"
          )
            return failed();
          res.writeHead(302, {
            location: `/you/connectors${back.search}`,
            "cache-control": "no-store",
          });
          return res.end();
        });
      });
      up.on("error", failed);
      up.end(JSON.stringify(body));
      return undefined;
    }
    // An attached page in the app's frame: the real worker answers it, so its own headers are what is tested.
    if (
      user &&
      !req.headers.authorization &&
      url.searchParams.get("view") === "page"
    ) {
      const page = await worker.fetch(
        new Request(`${appUrl}${req.url}`, {
          headers: {
            cookie: `__Host-cn_session=${PAGE_SESSION}${user}`,
            "sec-fetch-dest": String(req.headers["sec-fetch-dest"]),
          },
        }),
        { API_ORIGIN: appUrl, ASSETS: { fetch: () => new Response() } },
      );
      res.writeHead(page.status, Object.fromEntries(page.headers));
      return res.end(Buffer.from(await page.arrayBuffer()));
    }
    // The boards, as the Pages worker forwards them: the session's bearer, the
    // few headers the protocol needs, the answer relayed as it arrives.
    if (url.pathname === "/b" || url.pathname.startsWith("/b/")) {
      if (!user)
        return sendJson(res, 401, {
          error: { code: "unauthorized", message: "no session" },
        });
      const upload =
        req.method === "POST" &&
        /^\/b\/[^/]+\/attachments\/?$/.test(url.pathname);
      if (upload && req.headers.origin !== appUrl)
        return sendJson(res, 403, {
          error: {
            code: "foreign_origin",
            message: "Writes come from this app only.",
          },
        });
      if (
        !upload &&
        req.method !== "GET" &&
        req.headers["content-type"] &&
        !/^application\/json\b/.test(req.headers["content-type"])
      )
        return sendJson(res, 415, {
          error: { code: "json_only", message: "Request bodies are JSON." },
        });
      const headers: Record<string, string> = {
        accept: req.headers.accept || "application/json",
        authorization: bearerOf(user),
      };
      for (const name of [
        "content-type",
        "last-event-id",
        "x-board-filename",
      ]) {
        const value = req.headers[name];
        if (typeof value === "string" && value) headers[name] = value;
      }
      const isPost =
        req.method === "POST" && /^\/b\/[^/]+\/messages\/?$/.test(url.pathname);
      const isFeed =
        req.method === "GET" &&
        /^\/b\/[^/]+\/events\/?$/.test(url.pathname) &&
        /text\/event-stream/.test(req.headers.accept || "");
      if (isPost && takeFault("hangPost")) return undefined; // never answered; the tab's abort closes it
      if (isFeed && faults.feed === "forbidden")
        return sendJson(res, 403, {
          error: { code: "forbidden", message: "no access to this board" },
        });
      if (isFeed && faults.feed === "gone")
        return sendJson(res, 500, {
          error: { code: "internal", message: "down" },
        });
      if (isFeed && faults.feed === "hang") return undefined;
      if (
        req.method === "GET" &&
        /^\/b\/[^/]+\/threads\/?$/.test(url.pathname) &&
        url.searchParams.get("channel") &&
        takeFault("dropChannelLoad")
      )
        return res.destroy();
      const dropAnswer = isPost && takeFault("dropPostResponse");
      const silent = isFeed && takeFault("feedSilent");
      const up = http.request(
        `${gwUrl}${url.pathname}${url.search}`,
        { method: req.method, headers },
        (r) => {
          if (dropAnswer) {
            // It landed; the answer is lost on the way back.
            r.resume();
            r.on("end", () => res.destroy());
            return;
          }
          const out: Record<string, string> = {
            "content-type": r.headers["content-type"] || "application/json",
            "cache-control": "no-store",
          };
          for (const name of [
            "content-disposition",
            "content-security-policy",
            "x-content-type-options",
            "content-length",
          ]) {
            const value = r.headers[name];
            if (typeof value === "string" && value) out[name] = value;
          }
          res.writeHead(r.statusCode ?? 502, out);
          if (silent) {
            // The headers and the first frame, then nothing for good.
            res.write(": connected\n\n");
            r.destroy();
            return;
          }
          r.pipe(res);
        },
      );
      up.on("error", (e) =>
        res.headersSent
          ? res.destroy()
          : sendJson(res, 502, {
              error: { code: "unreachable", message: e.message },
            }),
      );
      // A tab that goes away ends its feed upstream too.
      res.on("close", () => up.destroy());
      req.pipe(up);
      return undefined;
    }
    if (
      url.pathname === "/auth/teams" ||
      url.pathname.startsWith("/w/") ||
      url.pathname === "/connect" ||
      url.pathname.startsWith("/connect/") ||
      url.pathname.startsWith("/integrations/")
    ) {
      if (!user)
        return sendJson(res, 401, {
          error: "no session",
          code: "unauthorized",
        });
      if (
        faults.side === "forbidden" &&
        /^\/w\/[^/]+\/events\/?$/.test(url.pathname)
      )
        return sendJson(res, 403, { error: "no access", code: "forbidden" });
      const headers: Record<string, string> = {
        "content-type": req.headers["content-type"] || "application/json",
        accept: "application/json",
      };
      const key = req.headers["idempotency-key"];
      if (typeof key === "string") headers["idempotency-key"] = key;
      forwardAs(url, headers, user);
      const up = http.request(
        `${gwUrl}${url.pathname}${url.search}`,
        { method: req.method, headers },
        (r) => {
          res.writeHead(r.statusCode ?? 502, {
            "content-type": r.headers["content-type"] || "application/json",
            "cache-control": "no-store",
          });
          r.pipe(res);
        },
      );
      up.on("error", (e) => sendJson(res, 502, { error: e.message }));
      req.pipe(up);
      return undefined;
    }
    return serveStatic(req, res);
  });

  // The socket: the upgrade request, re-addressed as the user, piped both ways.
  server.on("upgrade", (req, socket: Duplex, head) => {
    const user = userOf(req);
    const url = new URL(req.url ?? "", "http://x");
    if (!user || !/^\/w\/[^/]+\/ws$/.test(url.pathname)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    if (faults.side === "forbidden") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    url.searchParams.set("agent", user);
    if (tokens[user]) url.searchParams.set("token", tokens[user]);
    const up = net.connect(gwPort, "127.0.0.1", () => {
      const lines = [
        `GET ${url.pathname}${url.search} HTTP/1.1`,
        `Host: 127.0.0.1:${gwPort}`,
      ];
      for (const [k, v] of Object.entries(req.headers)) {
        if (/^(upgrade|connection|sec-websocket-)/i.test(k))
          lines.push(`${k}: ${v}`);
      }
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const end = () => {
      up.destroy();
      socket.destroy();
    };
    up.on("error", end);
    socket.on("error", end);
  });

  await new Promise<void>((resolve) =>
    server.listen(appPort, "127.0.0.1", () => resolve()),
  );

  // An HTTP client for gateway as anyone (seeding history, asserting state).
  const as =
    (who: string): GatewayCall =>
    async (method, p, body) => {
      const u = new URL(`${gwUrl}/w/${workspace}${p}`);
      u.searchParams.set("as", who);
      const r = await fetch(u, {
        method,
        headers:
          body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const t = await r.text();
      return {
        status: r.status,
        data: (t ? JSON.parse(t) : null) as BoardData,
      };
    };

  // The workspace's board as anyone (seeding threads, asserting what was written):
  // board(who)(method, path, body) -> {status, data}; `post` and `reply` answer the message.
  const board = (who: string): BoardCall => {
    const call: GatewayCall = async (method, p, body) => {
      const r = await fetch(`${gwUrl}/b/${boardName}${p}`, {
        method,
        headers: {
          authorization: bearerOf(who),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const t = await r.text();
      let data: unknown = null;
      try {
        data = t ? JSON.parse(t) : null;
      } catch {
        data = t;
      }
      return { status: r.status, data: data as BoardData };
    };
    return Object.assign(call, {
      post: async (
        channel: string,
        text: string,
        extra: Record<string, unknown> = {},
      ) =>
        (await call("POST", "/messages", { channel, text, ...extra })).data
          .message,
      reply: async (
        re: string,
        text: string,
        labels?: Record<string, unknown>,
      ) =>
        (
          await call("POST", "/messages", {
            re,
            text,
            ...(labels ? { labels } : {}),
          })
        ).data.message,
      // A thread as a list, its first message first.
      thread: async (id: string) => {
        const t = (await call("GET", `/messages/${id}?limit=500`)).data;
        return [t.message, ...t.replies];
      },
    });
  };

  const agents: AgentHandle[] = [];
  // `signedOut`: the agent's harness is not signed in until the right code
  // (`code`) is pasted into the sign-in card (gateway's fake login CLI).
  // `repo`: a workspace repository checked out in the agent's directory,
  // with one uncommitted change.
  // `listen`: 'owner' (the default a pod runs with, GATEWAY_AGENT_LISTEN=owner:
  // only its owner and their own agents may ask it) or 'workspace' (anyone on
  // the board).
  async function startAgent(
    id: string,
    {
      mode = "ask",
      signedOut = false,
      code = "good#code",
      repo = null,
      pod = false,
      tryDir,
      hostname,
      write = null,
      listen = "owner",
      harness = "claude",
    }: AgentOptions = {},
  ): Promise<AgentHandle> {
    const { AgentRunner } = (await import(
      path.join(COORDINATOR, "src", "agent", "runner.ts")
    )) as CoordinatorAgent;
    const { Spaces } = (await import(
      path.join(COORDINATOR, "src", "agent", "spaces.ts")
    )) as CoordinatorSpaces;
    const { loginSpec } = (await import(
      path.join(COORDINATOR, "src", "agent", "login.ts")
    )) as CoordinatorLogin;
    const { createClient } = (await import(
      path.join(COORDINATOR, "src", "client", "client.ts")
    )) as CoordinatorClientModule;
    const dir = tempDir("e2e-agent-");
    const log = path.join(dir, "prompts.jsonl");
    writeFileSync(log, "");
    if (repo) {
      const work = path.join(dir, repo);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: work, stdio: "ignore" });
      mkdirSync(work);
      git("init", "-q", "-b", "main");
      writeFileSync(path.join(work, "README.md"), "hello\n");
      git("add", "README.md");
      git(
        "-c",
        "user.name=e2e",
        "-c",
        "user.email=e2e@example.invalid",
        "commit",
        "-q",
        "-m",
        "first",
      );
      writeFileSync(path.join(work, "README.md"), "hello, changed\n");
      await as(id.split(".")[0] ?? id)("PUT", `/repos/${repo}`, {
        url: "https://example.invalid/app.git",
        branch: "main",
      });
    }
    // A pod around the agent: its record, and a factory-select that rewrites
    // it the way the pod's net container does.
    let podFile: string | null = null;
    let selectCommand: string | undefined;
    if (pod) {
      const login = id.split(".")[0];
      podFile = path.join(dir, "pod.json");
      writeFileSync(
        podFile,
        JSON.stringify({
          v: 2,
          kind: "pod",
          project: `dev-${login}`,
          selected: "acme/web",
          pod: { hostname: `dev-${login}.example.test` },
          repos: [
            { kind: "container", slug: "acme/api", name: "api" },
            { kind: "container", slug: "acme/web", name: "web" },
            { kind: "workspace", slug: "acme/notes", name: "notes" },
          ],
        }),
      );
      selectCommand = path.join(dir, "factory-select");
      writeFileSync(
        selectCommand,
        `#!/bin/sh\nnode -e 'const fs=require("fs");const f=process.argv[1];const r=JSON.parse(fs.readFileSync(f,"utf8"));r.selected="acme/"+process.argv[2];fs.writeFileSync(f,JSON.stringify(r))' '${podFile}' "$1"\necho "selected: acme/$1"\n`,
        { mode: 0o755 },
      );
    }
    // The allowed tool edits this file of the repo (test/fake-acp.ts).
    if (write && repo)
      process.env.FAKE_ACP_WRITE = `${path.join(dir, repo, write.file)}=${write.text}`;
    else delete process.env.FAKE_ACP_WRITE;
    process.env.FAKE_ACP_LOG = log;
    process.env.FAKE_ACP_MODE = mode;
    if (signedOut) {
      process.env.FAKE_CREDS = path.join(dir, "creds");
      process.env.FAKE_LOGIN_CODE = code;
    } else {
      delete process.env.FAKE_CREDS;
    }
    const fakeLogin = path.join(GATEWAY, "test", "fake-login.ts");
    const login = signedOut
      ? {
          ...loginSpec("claude"),
          status: { command: process.execPath, args: [fakeLogin, "status"] },
          login: { command: process.execPath, args: [fakeLogin, "login"] },
        }
      : undefined;
    // Signed in, an agent works with a token of its owner's that names it, as the one its computer holds.
    const [person, name] = id.split(/[/.]/);
    const theirs = Object.entries(users ?? {}).find(
      ([, u]) => u.login === person,
    )?.[0];
    const minted = theirs
      ? ((await (
          await fetch(`${gwUrl}/auth/token`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ github_token: theirs, agent: name }),
          })
        ).json()) as { token: string })
      : null;
    const client = createClient({
      server: gwUrl,
      workspace,
      agent: id,
      root: dir,
      token: minted?.token ?? "",
    });
    const options: CoordinatorRunnerOptions = {
      client,
      harness,
      command: process.execPath,
      args: [path.join(GATEWAY, "test", "fake-acp.ts")],
      cwd: dir,
      stateDir: dir,
      pollWaitMs: 300,
      flushMs: 200,
      listen,
      login,
      podFile,
      selectCommand,
      tryDir,
      hostname,
      log: (m: string) =>
        process.env.E2E_VERBOSE && console.error(`[${id}]`, m),
    };
    const runner = new AgentRunner(options);
    // The fake agent answers as the adapter of its harness does, and writes what it was asked in its own log.
    runner.harnessEnv = {
      ...runner.harnessEnv,
      FAKE_ACP_HARNESS: harness,
      FAKE_ACP_LOG: log,
    };
    await runner.start();
    void new Spaces(runner, options).start();
    const loop = runner.loop();
    const handle: AgentHandle = {
      id,
      dir,
      // What the fake agent was prompted with: [{sessionId, text, images}]
      prompts: () =>
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l)),
      // The agent's process dies mid-run: it writes nothing more to the board and sends no more heartbeats, and
      // what it left (a run called working, a question waiting) stays exactly as it was.
      crash() {
        runner.stopped = true;
        client.board = async () => {
          throw new Error("the agent crashed");
        };
      },
      async stop() {
        await runner.stop().catch(() => {});
        await loop.catch(() => {});
        rmSync(dir, { recursive: true, force: true });
      },
    };
    agents.push(handle);
    return handle;
  }

  return {
    appUrl,
    gwUrl,
    githubUrl: gh?.url ?? "https://github.com",
    dataDir,
    workspace,
    boardName,
    as,
    board,
    startAgent,
    // The app's open connections cut (the live feed and what is in flight): with the browser
    // offline, the app finds out the way a person's phone does on a train.
    dropConnections: () => server.closeAllConnections(),
    faults,
    get gatewayLog() {
      return gwLog;
    },
    async stop() {
      for (const a of agents.splice(0)) await a.stop().catch(() => {});
      await new Promise((r) => server.close(r));
      server.closeAllConnections?.();
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
      // The boards this process served for the gateway: closed with it.
      if (gh) await gh.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
