// Connected services (src/connect): the server as an OAuth client against a
// fake issuer -- the client metadata document it serves (its URL IS the client
// id), the discovery of the issuer's endpoints from the MCP url (RFC 9728, then
// RFC 8414 / OIDC, every refusal), the authorize URL it assembles (PKCE S256, a
// single-use state), the callback (the code exchange, the mint, the sealed
// row), what GET /connect shows, what the broker hands a pod, Disconnect
// (revocation when discovered), and the 503 without GATEWAY_CONNECT_KEY. The
// server runs through the CLI so the key reaches it as GATEWAY_CONNECT_KEY_FILE,
// like on a host.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import {
  standIn,
  listen,
  sleep,
  tempDir,
  waitFor,
} from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, fakeGithub } from "./helpers.ts";
import { connectRoutes } from "../src/connect/routes.ts";
import {
  connectServers,
  serviceLabel,
  serviceHost,
} from "../src/connect/servers.ts";
import { discover, resourceMetadataOf } from "../src/connect/discovery.ts";
import { mintSummary, MAX_WORKSPACES } from "../src/connect/summary.ts";
import { pkcePair } from "../src/connect/oauth.ts";
import { sealValue, connectKey } from "../src/connect/vault.ts";
import { podCapability } from "./kit.ts";

const USERS = {
  ghp_octo: { login: "OctoCat", id: 1001 },
  ghp_hubot: { login: "hubot", id: 1002 },
};
const BROKER_SECRET = "a-broker-secret-of-at-least-32-characters!";
const CONNECT_KEY = randomBytes(32).toString("hex");
const PUBLIC_ORIGIN = "https://api.clanker.test";
const APP_ORIGIN = "https://app.clanker.test";
const b64u = (b: NonSharedBuffer) => Buffer.from(b).toString("base64url");
const clientIdOf = (name: string) =>
  `${PUBLIC_ORIGIN}/connect/${name}/client.json`;

let gh: Awaited<ReturnType<typeof fakeGithub>>;
let issuer: Awaited<ReturnType<typeof fakeIssuer>>;
let srv: Awaited<ReturnType<typeof startConnectServer>>;
let dir: string;
let octo: string; // octocat's gateway token
let hubot: string;

// Enough of an OAuth 2.1 server for a public client: the discovery documents
// (RFC 9728 protected-resource metadata, RFC 8414 / OIDC issuer metadata, one
// table of paths below), the token endpoint (authorization_code with PKCE,
// refresh_token), a mint endpoint behind the bearer and RFC 7009 revocation.
// The consent page is the browser's business: a test "approves" by issuing a
// code for a challenge. It listens TWICE: `base` is the MCP resource's
// origin and `asBase` a second host, where the `clanker` server's issuer
// lives under a path (`<asBase>/auth`, its endpoints `<asBase>/auth/oauth2/*`)
// as on the real service -- the routes are the same on both, the host is what
// the gateway checks. Every other server is a path of `base`, so each
// discovery is its own (the gateway caches per server).
async function fakeIssuer() {
  const codes = new Map(); // code -> { challenge, used }
  const tokens = new Map(); // access token -> { refresh, n }
  const refreshes = new Map(); // refresh token -> n
  const exchanges: Record<string, string | undefined>[] = [];
  const mints: {
    bearer: string;
    workspaceHeader: string | string[] | null;
    contentType: string | undefined;
    body: string;
  }[] = [];
  const revocations: { [k: string]: string }[] = [];
  const registrations: Json[] = []; // what POST /register was sent, and the id it gave
  const keyRevocations: { method: string; bearer: string; body: string }[] = []; // DELETE /keys/pod with the key as the bearer
  const live = new Set(); // keys minted and not yet revoked
  const gets: string[] = []; // every GET path, in order
  const probes: { url: string | undefined; authorization: string | null }[] =
    []; // every unauthenticated request a server's own url answered with a challenge
  let n = 0; // tokens
  let c = 0; // codes
  const state: {
    expiresIn: number;
    mintExtra: (() => object) | null;
    mintRefusal?: { status: number; code: string } | null;
    revokeDown?: boolean;
    refreshDelayMs?: number;
    delayNextExchange?: number;
    redirect?: Set<string> | null;
  } = { expiresIn: 3600, mintExtra: null }; // mintExtra(): what the mint answers beside `key`
  // Paths that answer a redirect to /captured instead of what they do (state.redirect), and every request
  // that reached /captured: a redirect that was followed carried its credential there.
  const captured: {
    method: string | undefined;
    authorization: string | null;
    body: string;
  }[] = [];
  let base = "";
  let asBase = "";
  // The identifier each server's own metadata gives itself (its `resource`).
  const resourceOf = (name?: string) =>
    ({ clanker: `${base}/mcp/`, quiet: `${base}/quiet/mcp` })[name!] ??
    `${base}/${name}`;
  const asDoc = (issuerUrl: string, extra = {}) => ({
    issuer: issuerUrl,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    revocation_endpoint: `${base}/revoke`,
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    ...extra,
  });
  // path -> () => [status, body, contentType?, headers?]; anything else under /.well-known is a 404.
  const docs = (): Record<
    string,
    () => [
      status: number,
      body: unknown,
      contentType?: string,
      headers?: Record<string, string>,
    ]
  > => ({
    // clanker: the MCP url has a path (path-inserted resource metadata); its
    // issuer is on the SECOND host, with a path.
    "/.well-known/oauth-protected-resource/mcp": () => [
      200,
      {
        resource: `${base}/mcp/`,
        authorization_servers: [`${asBase}/auth`],
        scopes_supported: ["apikey:pod"],
      },
    ],
    "/.well-known/oauth-authorization-server/auth": () => [
      200,
      asDoc(`${asBase}/auth`, {
        authorization_endpoint: `${asBase}/auth/oauth2/authorize`,
        token_endpoint: `${asBase}/auth/oauth2/token`,
        revocation_endpoint: `${asBase}/auth/oauth2/revoke`,
      }),
    ],
    // plain: no path-inserted document (the root one answers), the issuer's
    // metadata only as `<issuer path>/.well-known/openid-configuration`.
    "/.well-known/oauth-protected-resource": () => [
      200,
      { resource: `${base}/plain`, authorization_servers: [`${base}/tenant`] },
    ],
    "/tenant/.well-known/openid-configuration": () => [
      200,
      asDoc(`${base}/tenant`),
    ],
    // quiet: no revocation endpoint, no scopes; the second document form.
    "/.well-known/oauth-protected-resource/quiet/mcp": () => [
      200,
      {
        resource: `${base}/quiet/mcp`,
        authorization_servers: [`${base}/quiet-as`],
      },
    ],
    "/.well-known/openid-configuration/quiet-as": () => [
      200,
      asDoc(`${base}/quiet-as`, { revocation_endpoint: undefined }),
    ],
    // registers: no client documents, client ids are handed out (RFC 7591); badreg's registration answers without one.
    "/.well-known/oauth-protected-resource/registers": () => [
      200,
      {
        resource: `${base}/registers`,
        authorization_servers: [`${base}/registers-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/registers-as": () => [
      200,
      asDoc(`${base}/registers-as`, {
        client_id_metadata_document_supported: undefined,
        registration_endpoint: `${base}/register`,
      }),
    ],
    "/.well-known/oauth-protected-resource/badreg": () => [
      200,
      {
        resource: `${base}/badreg`,
        authorization_servers: [`${base}/badreg-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/badreg-as": () => [
      200,
      asDoc(`${base}/badreg-as`, {
        client_id_metadata_document_supported: undefined,
        registration_endpoint: `${base}/register-bad`,
      }),
    ],
    // the refusals
    "/.well-known/oauth-protected-resource/nocimd": () => [
      200,
      {
        resource: `${base}/nocimd`,
        authorization_servers: [`${base}/nocimd-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/nocimd-as": () => [
      200,
      asDoc(`${base}/nocimd-as`, {
        client_id_metadata_document_supported: undefined,
      }),
    ],
    "/.well-known/oauth-protected-resource/nos256": () => [
      200,
      {
        resource: `${base}/nos256`,
        authorization_servers: [`${base}/nos256-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/nos256-as": () => [
      200,
      asDoc(`${base}/nos256-as`, {
        code_challenge_methods_supported: ["plain"],
      }),
    ],
    "/.well-known/oauth-protected-resource/noas": () => [
      200,
      { resource: `${base}/noas` },
    ],
    "/.well-known/oauth-protected-resource/moved": () => [
      302,
      {},
      "application/json",
      { location: `${base}/.well-known/oauth-protected-resource/mcp` },
    ],
    "/.well-known/oauth-protected-resource/huge": () => [
      200,
      {
        resource: `${base}/huge`,
        authorization_servers: [`${base}/auth`],
        pad: "x".repeat(70 * 1024),
      },
    ],
    "/.well-known/oauth-protected-resource/html": () => [
      200,
      "<html>sign in</html>",
      "text/html",
    ],
    "/.well-known/oauth-protected-resource/third": () => [
      200,
      {
        resource: `${base}/third`,
        authorization_servers: [`${base}/third-as`],
      },
    ],
    // the token endpoint on a THIRD host (localhost:<port> is neither 127.0.0.1:<port> host)
    "/.well-known/oauth-authorization-server/third-as": () => [
      200,
      asDoc(`${base}/third-as`, {
        token_endpoint: base.replace("127.0.0.1", "localhost") + "/token",
      }),
    ],
    "/.well-known/oauth-protected-resource/liar": () => [
      200,
      { resource: `${base}/liar`, authorization_servers: [`${base}/liar-as`] },
    ],
    "/.well-known/oauth-authorization-server/liar-as": () => [
      200,
      asDoc(`${base}/someone-else`),
    ],
    // RFC 9728 section 3.3: the document must describe the server it was asked for.
    "/.well-known/oauth-protected-resource/elsewhere": () => [
      200,
      { resource: `${base}/another`, authorization_servers: [`${base}/auth`] },
    ],
    "/.well-known/oauth-protected-resource/noresource": () => [
      200,
      { authorization_servers: [`${base}/auth`] },
    ],
    // named: the server's own 401 says where its metadata is (no well-known document exists for it).
    "/meta/named.json": () => [
      200,
      {
        resource: `${base}/named`,
        authorization_servers: [`${base}/named-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/named-as": () => [
      200,
      asDoc(`${base}/named-as`),
    ],
    // namedfar: the 401 names a document on ANOTHER host; it is not asked, the well-known one is.
    "/.well-known/oauth-protected-resource/namedfar": () => [
      200,
      {
        resource: `${base}/namedfar`,
        authorization_servers: [`${base}/namedfar-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/namedfar-as": () => [
      200,
      asDoc(`${base}/namedfar-as`),
    ],
    // isspar: the issuer says its authorization responses carry `iss` (RFC 9207).
    "/.well-known/oauth-protected-resource/isspar": () => [
      200,
      {
        resource: `${base}/isspar`,
        authorization_servers: [`${base}/isspar-as`],
      },
    ],
    "/.well-known/oauth-authorization-server/isspar-as": () => [
      200,
      asDoc(`${base}/isspar-as`, {
        authorization_response_iss_parameter_supported: true,
      }),
    ],
  });
  // What each server's unauthenticated request is answered with (the header of the 401), by path.
  const challenges = (): Record<string, string> => ({
    "/named": `Bearer realm="named", error="invalid_token", resource_metadata="${base}/meta/named.json"`,
    "/namedfar": `Bearer resource_metadata="${base.replace("127.0.0.1", "localhost")}/meta/namedfar.json"`,
  });
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (
        status: number,
        body?: unknown,
        type = "application/json",
        headers = {},
      ) => {
        res.writeHead(status, { "content-type": type, ...headers });
        res.end(typeof body === "string" ? body : JSON.stringify(body));
      };
      const form = Object.fromEntries(new URLSearchParams(raw));
      if (req.url === "/captured") {
        captured.push({
          method: req.method,
          authorization: req.headers.authorization ?? null,
          body: raw,
        });
        return send(200, {});
      }
      if (state.redirect?.has(req.url!))
        return send(302, {}, "application/json", {
          location: `${req.headers.host ? `http://${req.headers.host}` : base}/captured`,
        });
      if (req.method === "POST" && req.url! in challenges()) {
        probes.push({
          url: req.url,
          authorization: req.headers.authorization ?? null,
        });
        return send(401, { error: "unauthorized" }, "application/json", {
          "www-authenticate": challenges()[req.url!],
        });
      }
      if (req.method === "GET") {
        gets.push(req.url!);
        const doc = (req.headers.host ?? "").startsWith("localhost")
          ? null
          : docs()[req.url!];
        if (doc) return send(...doc());
      }
      if (req.method === "POST" && req.url === "/register-bad")
        return send(201, { client_name: "no id" });
      if (req.method === "POST" && req.url === "/register") {
        const client_id = `registered-${registrations.length + 1}`;
        registrations.push({
          ...JSON.parse(raw),
          given: client_id,
          authorization: req.headers.authorization ?? null,
        });
        return send(201, { client_id });
      }
      if (
        req.method === "POST" &&
        (req.url === "/token" || req.url === "/auth/oauth2/token")
      ) {
        // A slow issuer, for the races: a refresh grant, or the NEXT code exchange, answers after a delay.
        const delay =
          form.grant_type === "refresh_token"
            ? (state.refreshDelayMs ?? 0)
            : (state.delayNextExchange ?? 0);
        if (form.grant_type !== "refresh_token") state.delayNextExchange = 0;
        const dsend = (...a: Parameters<typeof send>) =>
          delay ? setTimeout(() => send(...a), delay) : send(...a);
        exchanges.push({
          ...form,
          contentType: req.headers["content-type"],
          at: `http://${req.headers.host}${req.url}`,
        });
        if (form.grant_type === "authorization_code") {
          const c = codes.get(form.code);
          const want =
            c &&
            b64u(
              createHash("sha256")
                .update(form.code_verifier ?? "")
                .digest(),
            );
          if (
            !c ||
            c.used ||
            want !== c.challenge ||
            form.client_id !== (c.clientId ?? clientIdOf(c.name)) ||
            form.redirect_uri !== `${PUBLIC_ORIGIN}/connect/${c.name}/callback`
          ) {
            return dsend(400, { error: "invalid_grant" });
          }
          // RFC 8707: a token request names the server the token is for; this issuer binds it.
          if (form.resource !== resourceOf(c.name))
            return dsend(400, { error: "invalid_target" });
          c.used = true;
          const access = `at-${++n}`;
          tokens.set(access, { n });
          refreshes.set(`rt-${n}`, n);
          return dsend(200, {
            access_token: access,
            token_type: "bearer",
            expires_in: state.expiresIn,
            refresh_token: `rt-${n}`,
          });
        }
        if (form.grant_type === "refresh_token") {
          if (
            !refreshes.has(form.refresh_token) ||
            !/^https:\/\/api\.clanker\.test\/connect\/[a-z]+\/client\.json$/.test(
              form.client_id ?? "",
            )
          )
            return dsend(400, { error: "invalid_grant" });
          if (form.resource !== resourceOf(form.client_id!.split("/")[4]))
            return dsend(400, { error: "invalid_target" });
          const access = `at-${++n}`;
          tokens.set(access, { n });
          return dsend(200, {
            access_token: access,
            token_type: "bearer",
            expires_in: 3600,
          });
        }
        return dsend(400, { error: "unsupported_grant_type" });
      }
      if (req.method === "POST" && req.url === "/mint") {
        const bearer = (req.headers.authorization ?? "").replace(
          /^Bearer /,
          "",
        );
        mints.push({
          bearer,
          workspaceHeader: req.headers["x-workspace-id"] ?? null,
          contentType: req.headers["content-type"],
          body: raw,
        });
        if (!tokens.has(bearer))
          return send(401, { error: { code: "UNAUTHORIZED" } });
        if (state.mintRefusal)
          return send(state.mintRefusal.status, {
            error: {
              code: state.mintRefusal.code,
              message: "TEXT-OF-THE-SERVICE",
            },
          });
        const key = `ck_pod_${tokens.get(bearer).n}`;
        live.add(key);
        const extra = state.mintExtra
          ? state.mintExtra()
          : {
              account: { id: "acct_7", label: "Ada at Acme" },
              workspaces: [
                { id: "ws_1", label: "Acme" },
                { id: "ws_2", label: "Acme Labs" },
              ],
              // the issuer's own host (the second listener): the same site
              manageUrl: `${asBase}/auth/connections/pod`,
            };
        return send(201, { key, name: "pod:octocat via gateway", ...extra });
      }
      if (req.method === "DELETE" && req.url === "/keys/pod") {
        const bearer = (req.headers.authorization ?? "").replace(
          /^Bearer /,
          "",
        );
        keyRevocations.push({ method: req.method, bearer, body: raw });
        if (state.revokeDown)
          return send(503, { error: { code: "UNAVAILABLE" } });
        if (!live.delete(bearer))
          return send(401, { error: { code: "UNAUTHORIZED" } });
        return send(204, {});
      }
      if (
        req.method === "POST" &&
        (req.url === "/revoke" || req.url === "/auth/oauth2/revoke")
      ) {
        revocations.push(form);
        return send(200, {});
      }
      send(404, { error: "not_found" });
    });
  });
  base = (await listen(server)).url;
  // The second host: the same handler on another port (another `host`).
  const second = createServer((req, res) => server.emit("request", req, res));
  asBase = (await listen(second)).url;
  return {
    url: base,
    asUrl: asBase,
    exchanges,
    mints,
    revocations,
    registrations,
    keyRevocations,
    captured,
    live,
    gets,
    probes,
    state,
    // The person allowed it on the consent page: the code the issuer sends back for that challenge.
    issueCode(
      name: string,
      challenge: string | null,
      clientId?: null | string,
    ) {
      const code = `code-${++c}`;
      codes.set(code, { name, challenge, clientId, used: false });
      return code;
    },
    close: () =>
      Promise.all([
        new Promise((r) => server.close(r)),
        new Promise((r) => second.close(r)),
      ]),
  };
}

const FAILING = [
  "nocimd",
  "nos256",
  "noas",
  "moved",
  "huge",
  "html",
  "third",
  "liar",
  "elsewhere",
  "noresource",
  "nothing",
];
// Servers whose discovery works in a way of its own: the header of the 401, the same on another host, an `iss` answer.
const DISCOVERABLE = ["named", "namedfar", "isspar", "registers", "badreg"];
// What each row says is the service's host: the hostname of its own url (the test issuer is on loopback).
const ISSUER_HOST = "127.0.0.1";
const serversJson = (base: string) =>
  JSON.stringify([
    {
      name: "clanker",
      label: "Clanker",
      url: `${base}/mcp/`,
      scopes: ["apikey:pod"],
      mintUrl: `${base}/mint`,
      revokeUrl: `${base}/keys/pod`,
    },
    {
      name: "plain",
      label: "A plain OAuth server",
      url: `${base}/plain`,
      scopes: ["read"],
      mintUrl: null,
    },
    { name: "quiet", url: `${base}/quiet/mcp` },
    // `nothing` is asked on another host name of the same server, where no document exists at all.
    ...FAILING.map((name) => ({
      name,
      url: `${name === "nothing" ? base.replace("127.0.0.1", "localhost") : base}/${name}`,
      scopes: ["read"],
    })),
    ...DISCOVERABLE.map((name) => ({
      name,
      url: `${base}/${name}`,
      scopes: ["read"],
    })),
    // dropped: a bad name, no url, a url that is not https (nor loopback), the retired shape
    { name: "Bad Name", url: `${base}/mcp/` },
    { name: "nourl", scopes: ["read"] },
    { name: "ftp", url: "ftp://x/mcp" },
    {
      name: "retired",
      authorizeUrl: `${base}/authorize`,
      tokenUrl: `${base}/token`,
      clientId: "x",
      scopes: ["read"],
    },
  ]);

async function api(
  method: string,
  p: string,
  {
    token = "",
    body,
    follow = false,
  }: { token?: string; body?: unknown; follow?: boolean } = {},
) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(srv.url + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: follow ? "follow" : "manual",
  });
  const ct = r.headers.get("content-type") ?? "";
  return {
    status: r.status,
    location: r.headers.get("location"),
    data: ct.includes("json")
      ? await r.text().then(JSON.parse)
      : await r.text(),
  };
}
const signIn = async (githubToken: string, agent?: string) =>
  (
    await api("POST", "/auth/token", {
      body: { github_token: githubToken, agent },
    })
  ).data;
// What the app does when the browser comes back from the service: the person's own signed-in call
// (`POST /connect/:name/callback`; the GET at the gateway's origin is only the hop, tested on its own).
// `location` is where the app sends the browser, so a finished call reads as the 302 it ends in.
const callbackOf = async (name: string, q: object, token = octo) => {
  const r = await api("POST", `/connect/${name}/callback`, { token, body: q });
  return {
    ...r,
    status: r.data?.location ? 302 : r.status,
    location: r.data?.location ?? null,
  };
};
const errorOf = (r: { location: string }) =>
  new URL(r.location).searchParams.get("connect_error");

// The engine's capability (packages/orchestrator/src/container/broker.ts), node:crypto.
const capability = (subject: string, repos: string[], secret = BROKER_SECRET) =>
  podCapability(secret, subject, repos);
async function brokerRead(
  subject: string,
  {
    method = "GET",
    secret,
    query = "",
  }: { method?: string; secret?: string; query?: string } = {},
) {
  const repos = ["clankerlabs/hq"];
  const r = await fetch(`${srv.url}/broker/connections${query}`, {
    method,
    headers: {
      authorization: `Bearer ${capability(subject, repos, secret)}`,
      "x-factory-subject": subject,
      "x-factory-repos": repos.join(","),
    },
  });
  const ct = r.headers.get("content-type") ?? "";
  return {
    status: r.status,
    stage: r.headers.get("x-factory-broker-stage"),
    data: ct.includes("json")
      ? await r.text().then(JSON.parse)
      : await r.text(),
  };
}
const auditLines = () =>
  srv.log
    .split("\n")
    .filter((l) => l.startsWith('{"connect":'))
    .map((l) => JSON.parse(l));

// The server as a host runs it: through the CLI, the connect key as GATEWAY_CONNECT_KEY_FILE. A revoke
// that failed is retried after GATEWAY_REVOKE_RETRY_MS, short here so a test can wait for it.
function startConnectServer(dataDir?: string) {
  return testServer({
    viaCli: true,
    dataDir,
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat,hubot",
      GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
      GATEWAY_APP_ORIGIN: APP_ORIGIN,
      GATEWAY_CONNECT_SERVERS: serversJson(issuer.url),
      GATEWAY_PEOPLE_MAY_ALLOW: "true",
    },
    secrets: {
      GATEWAY_BROKER_SECRET: BROKER_SECRET,
      GATEWAY_CONNECT_KEY_FILE: path.join(dir, "connect.key"),
    },
    tunables: { GATEWAY_REVOKE_RETRY_MS: "1500" },
  });
}

before(async () => {
  gh = await fakeGithub({ users: USERS });
  issuer = await fakeIssuer();
  dir = tempDir("cb-connect-");
  writeFileSync(path.join(dir, "connect.key"), CONNECT_KEY + "\n", {
    mode: 0o600,
  });
  srv = await startConnectServer();
  octo = (await signIn("ghp_octo")).token;
  hubot = (await signIn("ghp_hubot")).token;
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
  await issuer?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("without GATEWAY_CONNECT_KEY every /connect route is a 503, and the broker read says connect is off", async () => {
  const bare = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
      GATEWAY_CONNECT_SERVERS: serversJson(issuer.url),
    },
    secrets: { GATEWAY_BROKER_SECRET: BROKER_SECRET },
  });
  try {
    const t = (
      await (
        await fetch(`${bare.url}/auth/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ github_token: "ghp_octo" }),
        })
      )
        .text()
        .then(JSON.parse)
    ).token;
    for (const [method, p] of [
      ["GET", "/connect"],
      ["POST", "/connect/clanker/start"],
      ["DELETE", "/connect/clanker"],
      ["GET", "/connect/clanker/callback?code=x&state=y"],
      ["GET", "/connect/clanker/client.json"],
    ]) {
      const r = await fetch(`${bare.url}${p}`, {
        method,
        headers: { authorization: `Bearer ${t}` },
        redirect: "manual",
      });
      assert.equal(r.status, 503, `${method} ${p}`);
      assert.match(await r.text(), /not configured/);
    }
    assert.ok(
      !readFileSync(path.join(bare.dataDir, "workerd.capnp"), "utf8").includes(
        "GATEWAY_CONNECT_KEY",
      ),
      "no key, no binding",
    );
    const repos = ["clankerlabs/hq"];
    const r = await fetch(`${bare.url}/broker/connections`, {
      headers: {
        authorization: `Bearer ${capability("github:1001", repos)}`,
        "x-factory-subject": "github:1001",
        "x-factory-repos": repos.join(","),
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-factory-broker-stage"), "connect-off");
    assert.deepEqual(await r.text().then(JSON.parse), {
      version: 0,
      connections: [],
      addresses: [],
    });
    // Nor may a person allow an address where the managers did not say so.
    const asked = await fetch(`${bare.url}/addresses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${t}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ host: "api.stripe.com" }),
    });
    assert.equal(asked.status, 403);
    assert.equal((await asked.text().then(JSON.parse)).code, "managers_decide");
  } finally {
    await bare.stop();
    bare.cleanup();
  }
});

test("the key is a fromEnvironment binding, never in the rendered config or a file of the server's", () => {
  const cfg = readFileSync(path.join(srv.dataDir, "workerd.capnp"), "utf8");
  assert.ok(
    cfg.includes(
      '(name = "GATEWAY_CONNECT_KEY", fromEnvironment = "GATEWAY_CONNECT_KEY")',
    ),
  );
  assert.ok(!cfg.includes(CONNECT_KEY));
  assert.ok(
    cfg.includes('(name = "GATEWAY_CONNECT_SERVERS", text = '),
    "the servers are a plain text binding",
  );
  assert.match(
    cfg,
    /allow = \["public", "local"\]/,
    "a loopback issuer is reachable in a test",
  );
});

test("GET /connect: the declared servers (a bad entry dropped), none connected; a person's own token only", async () => {
  assert.equal((await api("GET", "/connect")).status, 401);
  const agent = (await signIn("ghp_octo", "bot")).token;
  assert.equal(
    (await api("GET", "/connect", { token: agent })).data.code,
    "person_only",
  );
  const r = await api("GET", "/connect", { token: octo });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    servers: [
      {
        name: "clanker",
        label: "Clanker",
        service: "Clanker",
        host: ISSUER_HOST,
        purpose: "agents",
        connected: false,
      },
      {
        name: "plain",
        label: "A plain OAuth server",
        service: "A plain OAuth server",
        host: ISSUER_HOST,
        purpose: "agents",
        connected: false,
      },
      {
        name: "quiet",
        label: "quiet",
        service: "quiet",
        host: ISSUER_HOST,
        purpose: "agents",
        connected: false,
      },
      ...FAILING.map((name) => ({
        name,
        label: name,
        service: name,
        host: name === "nothing" ? "localhost" : ISSUER_HOST,
        purpose: "agents",
        connected: false,
      })),
      ...DISCOVERABLE.map((name) => ({
        name,
        label: name,
        service: name,
        host: ISSUER_HOST,
        purpose: "agents",
        connected: false,
      })),
    ],
  });
  assert.equal(
    (await api("POST", "/connect/nope/start", { token: octo, body: {} })).data
      .code,
    "unknown_server",
  );
  assert.equal(
    (await api("GET", "/connect/clanker", { token: octo })).status,
    405,
  );
});

test("the client document: PUBLIC (no sign-in), the URL it is served at IS its client_id, the callback its one redirect URI, a public PKCE client, cached five minutes", async () => {
  const r = await fetch(`${srv.url}/connect/clanker/client.json`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type")!, /^application\/json/);
  assert.equal(r.headers.get("cache-control"), "public, max-age=300");
  assert.deepEqual(await r.text().then(JSON.parse), {
    client_id: "https://api.clanker.test/connect/clanker/client.json",
    client_name: "Clanker on api.clanker.test",
    client_uri: "https://api.clanker.test",
    redirect_uris: ["https://api.clanker.test/connect/clanker/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "apikey:pod",
  });
  // A bearer changes nothing (nobody's token is needed or read).
  const withToken = await fetch(`${srv.url}/connect/clanker/client.json`, {
    headers: { authorization: `Bearer ${octo}` },
  });
  assert.equal(withToken.status, 200);
  // No scopes declared: no `scope` member at all.
  const quiet = await (await fetch(`${srv.url}/connect/quiet/client.json`))
    .text()
    .then(JSON.parse);
  assert.equal(quiet.client_name, "quiet on api.clanker.test");
  assert.ok(!("scope" in quiet));
  assert.equal(quiet.client_id, clientIdOf("quiet"));
  // A name the servers do not list, or one the server dropped: 404. Only GET (and HEAD).
  for (const n of ["nope", "retired", "Bad%20Name"])
    assert.equal(
      (await fetch(`${srv.url}/connect/${n}/client.json`)).status,
      404,
      n,
    );
  assert.equal(
    (await fetch(`${srv.url}/connect/clanker/client.json`, { method: "POST" }))
      .status,
    405,
  );
  assert.equal(
    (await fetch(`${srv.url}/connect/clanker/client.json`, { method: "HEAD" }))
      .status,
    200,
  );
});

test("discovery: an issuer without client metadata documents or PKCE S256 is `unsupported`; a redirect, an oversized or non-JSON answer, no document at all, another issuer's metadata or an endpoint on a third host is `discovery` -- audited, no state kept, nothing exchanged", async () => {
  const want = {
    nocimd: "unsupported",
    nos256: "unsupported",
    noas: "unsupported",
    moved: "discovery",
    huge: "discovery",
    html: "discovery",
    third: "discovery",
    liar: "discovery",
    elsewhere: "discovery",
    noresource: "discovery",
    nothing: "discovery",
  };
  const before = issuer.exchanges.length;
  for (const [name, code] of Object.entries(want)) {
    const r = await api("POST", `/connect/${name}/start`, {
      token: octo,
      body: {},
    });
    assert.equal(r.status, 502, `${name}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.code, code, name);
    assert.ok(
      !JSON.stringify(r.data).includes("<html>"),
      "never the server's own text",
    );
    assert.ok(
      auditLines().some(
        (l) =>
          l.connect === name &&
          l.login === "octocat" &&
          l.outcome === `refused:${code}`,
      ),
      name,
    );
  }
  assert.equal(issuer.exchanges.length, before);
  // `moved` was asked once and the redirect not followed.
  assert.equal(
    issuer.gets.filter((g) => g === "/.well-known/oauth-protected-resource/mcp")
      .length <= 1,
    true,
  );
  // A failure is not cached: asked again, asked again.
  const n = issuer.gets.filter(
    (g) => g === "/.well-known/oauth-protected-resource/nocimd",
  ).length;
  await api("POST", "/connect/nocimd/start", { token: octo, body: {} });
  assert.equal(
    issuer.gets.filter(
      (g) => g === "/.well-known/oauth-protected-resource/nocimd",
    ).length,
    n + 1,
  );
});

let state1: string;
let challenge1: string;
test("start: discovery (path-inserted resource metadata, an issuer on a second host with a path), then the authorize URL carries response_type=code, the URL client id, this origin's callback, the scopes, a state and an S256 challenge", async () => {
  // A body is ignored, a leftover `workspace` field included: the service decides what the connection covers.
  const r = await api("POST", "/connect/clanker/start", {
    token: octo,
    body: { workspace: "no spaces" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const u = new URL(r.data.url);
  assert.equal(
    u.origin + u.pathname,
    `${issuer.asUrl}/auth/oauth2/authorize`,
    "the DISCOVERED authorization endpoint, on the issuer's own host",
  );
  const q = Object.fromEntries(u.searchParams);
  assert.equal(q.response_type, "code");
  assert.equal(
    q.client_id,
    "https://api.clanker.test/connect/clanker/client.json",
    "the client id is the document's URL",
  );
  assert.equal(q.redirect_uri, `${PUBLIC_ORIGIN}/connect/clanker/callback`);
  assert.equal(q.scope, "apikey:pod");
  assert.equal(q.code_challenge_method, "S256");
  assert.match(q.state!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.code_challenge!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    q.resource,
    `${issuer.url}/mcp/`,
    "RFC 8707: the identifier the server's own metadata gives it",
  );
  assert.deepEqual(Object.keys(q).sort(), [
    "client_id",
    "code_challenge",
    "code_challenge_method",
    "redirect_uri",
    "resource",
    "response_type",
    "scope",
    "state",
  ]);
  state1 = q.state!;
  challenge1 = q.code_challenge!;
  assert.deepEqual(
    issuer.gets.filter(
      (g) =>
        g === "/.well-known/oauth-protected-resource/mcp" ||
        g === "/.well-known/oauth-authorization-server/auth",
    ),
    [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server/auth",
    ],
    "RFC 9728 at the MCP url's path, then RFC 8414 at the issuer's",
  );
  // A second start is a new state and a new challenge.
  const again = new URL(
    (
      await api("POST", "/connect/clanker/start", { token: octo, body: {} })
    ).data.url,
  );
  assert.notEqual(again.searchParams.get("state"), state1);
  assert.notEqual(again.searchParams.get("code_challenge"), challenge1);
  assert.equal(
    (await api("GET", "/connect/clanker/start", { token: octo })).status,
    405,
  );
  // Cached for the hour: three starts, one discovery.
  assert.equal(
    issuer.gets.filter((g) => g === "/.well-known/oauth-protected-resource/mcp")
      .length,
    1,
  );
  assert.equal(
    issuer.gets.filter(
      (g) => g === "/.well-known/oauth-authorization-server/auth",
    ).length,
    1,
  );
});

test("callback: a state this server did not mint, one for another service, or none at all is refused before the issuer is asked", async () => {
  const before = issuer.exchanges.length;
  let r = await callbackOf("clanker", { code: "code-x", state: "nope" });
  assert.equal(r.status, 302);
  assert.equal(
    new URL(r.location).origin + new URL(r.location).pathname,
    `${APP_ORIGIN}/you/connectors`,
  );
  assert.equal(errorOf(r), "state");
  r = await callbackOf("clanker", { code: "code-x" });
  assert.equal(errorOf(r), "state");
  // A valid state presented at the OTHER service's callback: spent, and refused.
  const other = new URL(
    (
      await api("POST", "/connect/clanker/start", { token: octo, body: {} })
    ).data.url,
  ).searchParams.get("state");
  assert.equal(
    errorOf(await callbackOf("plain", { code: "code-x", state: other })),
    "state",
  );
  assert.equal(
    errorOf(await callbackOf("clanker", { code: "code-x", state: other })),
    "state",
    "spent on the first presentation",
  );
  assert.equal(
    errorOf(await callbackOf("nope", { code: "code-x", state: other })),
    "unknown_server",
  );
  assert.equal(issuer.exchanges.length, before, "nothing was exchanged");
  assert.ok(
    auditLines().some(
      (l) => l.connect === "clanker" && l.outcome === "refused:state",
    ),
  );
});

test("callback: the code is exchanged with the verifier, the mint endpoint is called with the bearer (and no workspace), the KEY is stored sealed beside the answer's summary, and the browser lands on the app", async () => {
  const code = issuer.issueCode("clanker", challenge1);
  const r = await callbackOf("clanker", { code, state: state1 });
  assert.equal(r.status, 302, JSON.stringify(r.data));
  assert.equal(r.location, `${APP_ORIGIN}/you/connectors?connected=clanker`);
  const x = issuer.exchanges.at(-1);
  assert.equal(
    x!.at,
    `${issuer.asUrl}/auth/oauth2/token`,
    "the discovered token endpoint, on the issuer's host",
  );
  assert.equal(x!.contentType, "application/x-www-form-urlencoded");
  assert.equal(x!.grant_type, "authorization_code");
  assert.equal(x!.code, code);
  assert.equal(x!.client_id, clientIdOf("clanker"));
  assert.equal(x!.redirect_uri, `${PUBLIC_ORIGIN}/connect/clanker/callback`);
  assert.equal(
    b64u(createHash("sha256").update(x!.code_verifier!).digest()),
    challenge1,
    "the verifier is the challenge's preimage",
  );
  assert.equal(
    x!.resource,
    `${issuer.url}/mcp/`,
    "the token request names the resource too",
  );
  assert.equal(x!.client_secret, undefined, "a public client: no secret");
  assert.deepEqual(issuer.mints.at(-1), {
    bearer: "at-1",
    workspaceHeader: null,
    contentType: "application/json",
    body: "{}",
  });
  // The same state again: refused (single use), nothing exchanged.
  const n = issuer.exchanges.length;
  assert.equal(
    errorOf(
      await callbackOf("clanker", {
        code: issuer.issueCode("clanker", challenge1),
        state: state1,
      }),
    ),
    "state",
  );
  assert.equal(issuer.exchanges.length, n);

  const list = await api("GET", "/connect", { token: octo });
  const row = list.data.servers.find(
    (s: { name: string }) => s.name === "clanker",
  );
  assert.equal(row.connected, true);
  assert.equal(row.login, "octocat");
  assert.ok(Number.isInteger(row.since) && Date.now() - row.since < 60_000);
  assert.deepEqual(row, {
    name: "clanker",
    label: "Clanker",
    service: "Clanker",
    host: ISSUER_HOST,
    purpose: "agents",
    connected: true,
    login: "octocat",
    since: row.since,
    account: { id: "acct_7", label: "Ada at Acme" },
    workspaces: [
      { id: "ws_1", label: "Acme" },
      { id: "ws_2", label: "Acme Labs" },
    ],
    manageUrl: `${issuer.asUrl}/auth/connections/pod`,
  });
  assert.ok(!("workspace" in row));
  assert.equal(
    list.data.servers.find((s: { name: string }) => s.name === "plain")
      .connected,
    false,
  );
  // hubot sees nothing of it.
  assert.equal(
    (await api("GET", "/connect", { token: hubot })).data.servers.every(
      (s: { connected: unknown }) => !s.connected,
    ),
    true,
  );
  assert.ok(
    auditLines().some(
      (l) =>
        l.connect === "clanker" &&
        l.login === "octocat" &&
        l.outcome === "connected",
    ),
  );
});

test("the raw storage holds the row sealed: no key, no token, no verifier in any file; nor in the log", () => {
  const files: string[] = [];
  const walk = (d: string) =>
    readdirSync(d).forEach((f) =>
      statSync(path.join(d, f)).isDirectory()
        ? walk(path.join(d, f))
        : files.push(path.join(d, f)),
    );
  walk(srv.dataDir);
  let sealed = false;
  for (const f of files) {
    const bytes = readFileSync(f).toString("latin1");
    for (const secret of [
      "ck_pod_",
      "at-1",
      "rt-1",
      issuer.exchanges.at(-1)!.code_verifier,
      CONNECT_KEY,
    ]) {
      assert.ok(
        !bytes.includes(secret!),
        `${path.relative(srv.dataDir, f)} holds ${secret}`,
      );
    }
    if (/v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{20,}/.test(bytes)) sealed = true;
  }
  assert.ok(sealed, "a sealed blob is on disk");
  for (const secret of ["ck_pod_", "at-1", "rt-1", CONNECT_KEY])
    assert.ok(!srv.log.includes(secret), `the log holds ${secret}`);
});

test("the broker hands the capability's SUBJECT its own connections and nothing else's", async () => {
  let r = await brokerRead("github:1001");
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.stage, "granted");
  assert.deepEqual(
    r.data,
    {
      version: 1,
      connections: [{ name: "clanker", value: "ck_pod_1" }],
      addresses: [],
    },
    "one connect: version 1",
  );
  r = await brokerRead("github:1002");
  assert.deepEqual(r.data, { version: 0, connections: [], addresses: [] });
  r = await brokerRead("github:1001", {
    secret: "another secret of at least 32 chars!!",
  });
  assert.equal(r.status, 401);
  assert.equal(r.stage, "authenticate");
  r = await brokerRead("github:1001", { method: "POST" });
  assert.equal(r.status, 405);
  r = await brokerRead("github:4040");
  assert.equal(r.status, 404, "a person nobody knows");
  const reads = auditLines().filter((l) => l.connect === "read");
  assert.ok(reads.some((l) => l.subject === "github:1001" && l.count === 1));
  assert.ok(reads.some((l) => l.subject === "github:1002" && l.count === 0));
  assert.ok(!srv.log.includes("ck_pod_1"));
});

test("a server without a mint endpoint stores the OAuth tokens, and the broker refreshes one about to expire", async () => {
  issuer.state.expiresIn = 120; // within the 5-minute refresh window
  const mark = issuer.gets.length;
  const u = new URL(
    (
      await api("POST", "/connect/plain/start", { token: octo, body: {} })
    ).data.url,
  );
  assert.equal(u.searchParams.get("scope"), "read");
  assert.equal(u.searchParams.get("client_id"), clientIdOf("plain"));
  // The path-inserted resource document is absent: the root one, then the issuer's third form.
  const asked = issuer.gets.slice(mark);
  assert.deepEqual(asked, [
    "/.well-known/oauth-protected-resource/plain",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server/tenant",
    "/.well-known/openid-configuration/tenant",
    "/tenant/.well-known/openid-configuration",
  ]);
  const code = issuer.issueCode("plain", u.searchParams.get("code_challenge"));
  const r = await callbackOf("plain", {
    code,
    state: u.searchParams.get("state"),
  });
  assert.equal(r.location, `${APP_ORIGIN}/you/connectors?connected=plain`);
  const issued = issuer.exchanges.at(-1);
  assert.equal(
    issuer.mints.length,
    1,
    "no mint endpoint, no mint (the one mint is clanker's)",
  );
  const before = issuer.exchanges.length;
  const read = await brokerRead("github:1001");
  const plain = read.data.connections.find(
    (c: { name: string }) => c.name === "plain",
  );
  assert.ok(plain, JSON.stringify(read.data));
  const refresh = issuer.exchanges.at(-1);
  assert.equal(issuer.exchanges.length, before + 1, "one refresh grant");
  assert.equal(refresh!.grant_type, "refresh_token");
  assert.equal(refresh!.client_id, clientIdOf("plain"));
  assert.equal(
    refresh!.resource,
    `${issuer.url}/plain`,
    "a refresh names the resource as well",
  );
  assert.match(refresh!.refresh_token!, /^rt-/);
  // The issuer numbers tokens: the exchange minted at-k / rt-k, the refresh at-(k+1).
  const k = Number(refresh!.refresh_token!.slice(3));
  assert.equal(
    plain.value,
    `at-${k + 1}`,
    "the refreshed token, not the issued one",
  );
  assert.notEqual(plain.value, `at-${k}`);
  assert.equal(issued!.grant_type, "authorization_code");
  // The refreshed token lives an hour: the next read refreshes nothing.
  const again = await brokerRead("github:1001");
  assert.equal(issuer.exchanges.length, before + 1);
  assert.equal(
    again.data.connections.find((c: { name: string }) => c.name === "plain")
      .value,
    plain.value,
  );
  issuer.state.expiresIn = 3600;
});

test("callback: the issuer's refusals become short codes, never its text", async () => {
  const start = async () =>
    new URL(
      (
        await api("POST", "/connect/clanker/start", { token: octo, body: {} })
      ).data.url,
    ).searchParams;
  let q = await start();
  const r = await callbackOf("clanker", {
    state: q.get("state"),
    error: "access_denied",
    error_description: "The user said no in so many words",
  });
  assert.equal(errorOf(r), "denied");
  assert.ok(!r.location.includes("so many words"));
  q = await start();
  assert.equal(
    errorOf(
      await callbackOf("clanker", {
        state: q.get("state"),
        code: "code-never-issued",
      }),
    ),
    "bad_code",
  );
  q = await start();
  assert.equal(
    errorOf(
      await callbackOf("clanker", {
        state: q.get("state"),
        error: "server_error",
      }),
    ),
    "token",
  );
  const refused = auditLines()
    .filter(
      (l) =>
        l.connect === "clanker" &&
        l.login === "octocat" &&
        l.outcome.startsWith("refused:"),
    )
    .map((l) => l.outcome);
  for (const o of ["refused:denied", "refused:bad_code", "refused:token"])
    assert.ok(refused.includes(o), o);
});

test("DELETE: a minted key revokes itself at revokeUrl (DELETE, the key as the bearer); an OAuth row goes to the discovered revocation endpoint; the row goes either way, 204", async () => {
  let r = await api("DELETE", "/connect/clanker", { token: hubot });
  assert.equal(
    r.status,
    204,
    "hubot holds none: nothing to revoke, still a 204",
  );
  assert.equal(issuer.keyRevocations.length, 0);
  assert.equal(issuer.revocations.length, 0);
  r = await api("DELETE", "/connect/clanker", { token: octo });
  assert.equal(r.status, 204);
  assert.deepEqual(
    issuer.keyRevocations,
    [{ method: "DELETE", bearer: "ck_pod_1", body: "" }],
    "one DELETE with the key as the bearer",
  );
  assert.equal(
    issuer.revocations.length,
    0,
    "a key is not an OAuth token: never the RFC 7009 endpoint",
  );
  assert.ok(!issuer.live.has("ck_pod_1"), "the issuer no longer holds it");
  assert.equal(
    (await api("GET", "/connect", { token: octo })).data.servers.find(
      (s: { name: string }) => s.name === "clanker",
    ).connected,
    false,
  );
  assert.deepEqual(
    (await brokerRead("github:1001")).data.connections.map(
      (c: { name: unknown }) => c.name,
    ),
    ["plain"],
  );
  assert.ok(
    auditLines().some(
      (l) =>
        l.connect === "clanker" &&
        l.login === "octocat" &&
        l.outcome === "disconnected" &&
        l.revoked === true,
    ),
  );
  // The OAuth row: RFC 7009 with every token it holds.
  r = await api("DELETE", "/connect/plain", { token: octo });
  assert.equal(r.status, 204);
  assert.equal(issuer.revocations.length, 2);
  assert.deepEqual(
    issuer.revocations.map((x) => [
      x.token_type_hint,
      x.client_id,
      /^(at|rt)-/.test(x.token!),
    ]),
    [
      ["access_token", clientIdOf("plain"), true],
      ["refresh_token", clientIdOf("plain"), true],
    ],
  );
  assert.equal(issuer.keyRevocations.length, 1);
  assert.deepEqual((await brokerRead("github:1001")).data.connections, []);
  assert.ok(
    auditLines().some(
      (l) =>
        l.connect === "plain" &&
        l.outcome === "disconnected" &&
        l.revoked === true,
    ),
  );
  // A key the issuer cannot revoke right now (503): the row still goes, revoked: false.
  const u = new URL(
    (
      await api("POST", "/connect/clanker/start", { token: octo, body: {} })
    ).data.url,
  );
  await callbackOf("clanker", {
    code: issuer.issueCode("clanker", u.searchParams.get("code_challenge")),
    state: u.searchParams.get("state"),
  });
  assert.equal((await brokerRead("github:1001")).data.connections.length, 1);
  issuer.state.revokeDown = true;
  r = await api("DELETE", "/connect/clanker", { token: octo });
  assert.equal(r.status, 204);
  issuer.state.revokeDown = false;
  assert.equal(issuer.keyRevocations.length, 2);
  assert.deepEqual((await brokerRead("github:1001")).data.connections, []);
  assert.ok(
    auditLines().some(
      (l) =>
        l.connect === "clanker" &&
        l.outcome === "disconnected" &&
        l.revoked === false,
    ),
  );
  // No revocation endpoint discovered, no revokeUrl: the row goes, nothing is posted.
  const u2 = new URL(
    (
      await api("POST", "/connect/quiet/start", { token: octo, body: {} })
    ).data.url,
  );
  assert.equal(
    u2.searchParams.get("scope"),
    null,
    "no scopes, no scope parameter",
  );
  assert.equal(
    (
      await callbackOf("quiet", {
        code: issuer.issueCode("quiet", u2.searchParams.get("code_challenge")),
        state: u2.searchParams.get("state"),
      })
    ).location,
    `${APP_ORIGIN}/you/connectors?connected=quiet`,
  );
  r = await api("DELETE", "/connect/quiet", { token: octo });
  assert.equal(r.status, 204);
  assert.equal(issuer.revocations.length, 2);
  assert.ok(
    auditLines().some(
      (l) =>
        l.connect === "quiet" &&
        l.outcome === "disconnected" &&
        l.revoked === false,
    ),
  );
  assert.deepEqual((await brokerRead("github:1001")).data.connections, []);
  assert.equal(
    (await api("DELETE", "/connect/nope", { token: octo })).data.code,
    "unknown_server",
  );
  assert.equal((await api("DELETE", "/connect/plain")).status, 401);
});

// One full connect of `name` for octocat: start, the issuer's code, the callback.
async function connectOnce(name: string) {
  const u = new URL(
    (
      await api("POST", `/connect/${name}/start`, { token: octo, body: {} })
    ).data.url,
  );
  const r = await callbackOf(name, {
    code: issuer.issueCode(name, u.searchParams.get("code_challenge")),
    state: u.searchParams.get("state"),
  });
  assert.equal(r.location, `${APP_ORIGIN}/you/connectors?connected=${name}`);
}

test("the broker long-poll: `since` equal to the version holds the read until a connect or a disconnect moves it, or `wait` runs out; any other `since` answers at once; one connection per server", async () => {
  const first = await brokerRead("github:1001");
  assert.deepEqual(first.data.connections, []);
  const v0 = first.data.version;
  assert.ok(
    Number.isInteger(v0) && v0 > 1,
    `every connect and disconnect so far moved it: ${v0}`,
  );

  // Nothing changes: held for `wait`, then the same version and the same (empty) connections.
  let t = Date.now();
  let r = await brokerRead("github:1001", { query: `?since=${v0}&wait=1` });
  assert.ok(Date.now() - t >= 900, `held about a second: ${Date.now() - t} ms`);
  assert.deepEqual(r.data, { version: v0, connections: [], addresses: [] });

  // A version the pod does not hold (older, or one a reset store never reached) answers now, however long the wait.
  for (const since of [v0 - 1, 0, v0 + 5]) {
    t = Date.now();
    r = await brokerRead("github:1001", { query: `?since=${since}&wait=20` });
    assert.ok(Date.now() - t < 5000, `since=${since} answered at once`);
    assert.equal(r.data.version, v0);
  }
  // No `since`: today's read, at once (a `wait` alone holds nothing).
  t = Date.now();
  r = await brokerRead("github:1001", { query: "?wait=20" });
  assert.ok(Date.now() - t < 5000);
  assert.equal(r.data.version, v0);

  // A connect while a read is held: it answers with the new version and the new key, well before `wait`.
  t = Date.now();
  const held = brokerRead("github:1001", { query: `?since=${v0}&wait=20` });
  await new Promise((res) => setTimeout(res, 300));
  await connectOnce("clanker");
  r = await held;
  assert.ok(
    Date.now() - t < 10_000,
    `woken by the connect: ${Date.now() - t} ms`,
  );
  assert.equal(r.status, 200);
  assert.ok(r.data.version > v0);
  assert.deepEqual(
    r.data.connections.map((c: { name: unknown }) => c.name),
    ["clanker"],
  );
  const key1 = r.data.connections[0].value;

  // Connecting the same server again REPLACES the one connection: one row, the new key, the version moved again.
  const v1 = r.data.version;
  await connectOnce("clanker");
  r = await brokerRead("github:1001", { query: `?since=${v1}&wait=20` });
  assert.ok(r.data.version > v1);
  assert.equal(r.data.connections.length, 1);
  assert.notEqual(r.data.connections[0].value, key1);
  assert.equal(
    (await api("GET", "/connect", { token: octo })).data.servers.filter(
      (x: { name: string; connected: unknown }) =>
        x.name === "clanker" && x.connected,
    ).length,
    1,
  );

  // A disconnect while a read is held: it answers with the row gone.
  const v2 = r.data.version;
  t = Date.now();
  const held2 = brokerRead("github:1001", { query: `?since=${v2}&wait=20` });
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(
    (await api("DELETE", "/connect/clanker", { token: octo })).status,
    204,
  );
  r = await held2;
  assert.ok(Date.now() - t < 10_000);
  assert.equal(r.data.version, v2 + 1);
  assert.deepEqual(r.data.connections, []);

  // Another person's change does not wake octocat's read.
  const v3 = r.data.version;
  t = Date.now();
  const held3 = brokerRead("github:1001", { query: `?since=${v3}&wait=2` });
  await new Promise((res) => setTimeout(res, 200));
  await api("DELETE", "/connect/clanker", { token: hubot }); // hubot holds none: no change
  r = await held3;
  assert.ok(Date.now() - t >= 1800, "held to its end");
  assert.equal(r.data.version, v3);

  // What a read may not ask.
  for (const q of [
    "?since=x",
    "?since=-1",
    "?since=1.5",
    "?since=1&wait=-1",
    "?since=1&wait=soon",
  ]) {
    r = await brokerRead("github:1001", { query: q });
    assert.equal(r.status, 400, q);
    assert.equal(r.stage, "request", q);
  }
});

test("mintSummary(): account, workspaces and the manage link are kept part by part, each dropped when it is not one; the key is never part of it", () => {
  const server = { name: "s", url: "https://mcp.example.com/mcp" };
  const issuerUrl = "https://login.example.net/realm";
  const good = {
    key: "ck_secret",
    account: { id: 42, label: "  Ada  " },
    workspaces: [{ id: "w1", label: "One" }],
    manageUrl: "https://app.example.com/settings/connections",
  };
  assert.deepEqual(mintSummary(good, server, issuerUrl), {
    account: { id: "42", label: "Ada" },
    workspaces: [{ id: "w1", label: "One" }],
    manageUrl: "https://app.example.com/settings/connections",
  });
  assert.ok(
    !JSON.stringify(mintSummary(good, server, issuerUrl)).includes("ck_secret"),
  );
  // The issuer's site is a site too; an apex of the MCP host's site is the same site.
  assert.equal(
    mintSummary({ manageUrl: "https://example.net/manage" }, server, issuerUrl)!
      .manageUrl,
    "https://example.net/manage",
  );
  assert.equal(
    mintSummary({ manageUrl: "https://example.com/manage" }, server, issuerUrl)!
      .manageUrl,
    "https://example.com/manage",
  );
  // Another site, plain http, credentials, not a URL, too long: no manage link.
  for (const manageUrl of [
    "https://evil.example.org/x",
    "http://app.example.com/x",
    "https://u:p@app.example.com/x",
    "javascript:alert(1)",
    "not a url",
    `https://app.example.com/${"x".repeat(2100)}`,
    7,
  ]) {
    assert.equal(
      mintSummary({ manageUrl }, server, issuerUrl),
      null,
      String(manageUrl).slice(0, 40),
    );
  }
  // Loopback http only for a loopback MCP url, on the same host.
  const local = { name: "l", url: "http://127.0.0.1:9000/mcp" };
  assert.equal(
    mintSummary({ manageUrl: "http://127.0.0.1:9001/m" }, local, local.url)!
      .manageUrl,
    "http://127.0.0.1:9001/m",
  );
  assert.equal(
    mintSummary({ manageUrl: "http://localhost:9001/m" }, local, local.url),
    null,
    "another host name",
  );
  // Shapes: a bad account or a bad workspace drops that part; too many workspaces keep none; an empty list is a list.
  assert.equal(
    mintSummary({ account: { id: "a" } }, server, issuerUrl),
    null,
    "no label",
  );
  assert.equal(
    mintSummary({ account: { id: "a", label: "x\u0000y" } }, server, issuerUrl),
    null,
    "a control character",
  );
  assert.equal(
    mintSummary(
      { account: { id: "a".repeat(129), label: "x" } },
      server,
      issuerUrl,
    ),
    null,
    "an id too long",
  );
  assert.equal(mintSummary({ account: ["a", "b"] }, server, issuerUrl), null);
  assert.equal(
    mintSummary(
      {
        workspaces: [
          { id: "w", label: "W" },
          { id: "", label: "X" },
        ],
      },
      server,
      issuerUrl,
    ),
    null,
    "one bad entry drops the list",
  );
  assert.equal(mintSummary({ workspaces: "w" }, server, issuerUrl), null);
  const many = Array.from({ length: MAX_WORKSPACES + 1 }, (_, i) => ({
    id: `w${i}`,
    label: `W${i}`,
  }));
  assert.equal(mintSummary({ workspaces: many }, server, issuerUrl), null);
  assert.equal(
    mintSummary(
      { workspaces: many.slice(0, MAX_WORKSPACES) },
      server,
      issuerUrl,
    )!.workspaces!.length,
    MAX_WORKSPACES,
  );
  assert.deepEqual(mintSummary({ workspaces: [] }, server, issuerUrl), {
    workspaces: [],
  });
  assert.deepEqual(
    mintSummary(
      {
        account: { id: "a", label: "A" },
        workspaces: 3,
        manageUrl: "https://evil.example.org/",
      },
      server,
      issuerUrl,
    ),
    { account: { id: "a", label: "A" } },
  );
  assert.equal(mintSummary(null, server, issuerUrl), null);
  assert.equal(mintSummary({ key: "k" }, server, issuerUrl), null);
});

test("a mint answer whose summary is not one: the key is still stored, the bad parts are not", async () => {
  issuer.state.mintExtra = () => ({
    account: { id: "x" },
    workspaces: [{ id: "w", label: "W" }],
    manageUrl: "https://elsewhere.example/manage",
  });
  try {
    await connectOnce("clanker");
  } finally {
    issuer.state.mintExtra = null;
  }
  const row = (await api("GET", "/connect", { token: octo })).data.servers.find(
    (x: { name: string }) => x.name === "clanker",
  );
  assert.equal(row.connected, true);
  assert.deepEqual(row.workspaces, [{ id: "w", label: "W" }]);
  assert.ok(!("account" in row) && !("manageUrl" in row));
  assert.equal((await brokerRead("github:1001")).data.connections.length, 1);
  assert.equal(
    (await api("DELETE", "/connect/clanker", { token: octo })).status,
    204,
  );
});

test("a mint refused as access-not-granted is its own code, clears what the person held, and leaves the broker answering (a provision never fails on it)", async () => {
  const mintsBefore = issuer.mints.length;
  try {
    for (const code of ["ACCESS_REQUIRED", "ORG_MEMBERSHIP_REQUIRED"]) {
      // A working connection first (access was granted), then the service withdraws it.
      issuer.state.mintRefusal = null;
      await connectOnce("clanker");
      const connected = (
        await api("GET", "/connect", { token: octo })
      ).data.servers.find((x: { name: string }) => x.name === "clanker");
      assert.equal(connected.connected, true);
      assert.equal(
        connected.access,
        undefined,
        "a connection that works clears the refusal",
      );
      assert.deepEqual(
        (await brokerRead("github:1001")).data.connections.map(
          (c: { name: unknown }) => c.name,
        ),
        ["clanker"],
      );
      issuer.state.mintRefusal = { status: 403, code };
      const u = new URL(
        (
          await api("POST", "/connect/clanker/start", { token: octo, body: {} })
        ).data.url,
      );
      const r = await callbackOf("clanker", {
        code: issuer.issueCode("clanker", u.searchParams.get("code_challenge")),
        state: u.searchParams.get("state"),
      });
      assert.equal(errorOf(r), "access", code);
      assert.equal(
        new URL(r.location).searchParams.get("service"),
        "Clanker",
        "the service's display name rides along, for the app to word",
      );
      assert.equal(
        new URL(r.location).searchParams.get("host"),
        ISSUER_HOST,
        "and the service's host, where access is requested",
      );
      assert.ok(
        !r.location.includes("TEXT-OF-THE-SERVICE"),
        "the service's text is never repeated",
      );
      // Not connected any more: the earlier key (the service no longer honours it) is gone.
      const after = (
        await api("GET", "/connect", { token: octo })
      ).data.servers.find((x: { name: string }) => x.name === "clanker");
      assert.equal(after.connected, false);
      assert.equal(
        after.access,
        "refused",
        "the list says the service refused: the app shows it unavailable instead of sending the person to fail again",
      );
      assert.equal(
        (await api("GET", "/connect", { token: octo })).data.servers.find(
          (x: { name: string }) => x.name === "plain",
        ).access,
        undefined,
        "another service is not marked",
      );
      const read = await brokerRead("github:1001");
      assert.equal(read.status, 200, "the pod's read still answers");
      assert.deepEqual(read.data.connections, [], "and carries no key for it");
    }
    // A 403 that is not about access (a scope, a workspace) is still a mint failure, and clears nothing.
    issuer.state.mintRefusal = null;
    await connectOnce("clanker");
    issuer.state.mintRefusal = { status: 403, code: "FORBIDDEN" };
    const u = new URL(
      (
        await api("POST", "/connect/clanker/start", { token: octo, body: {} })
      ).data.url,
    );
    assert.equal(
      errorOf(
        await callbackOf("clanker", {
          code: issuer.issueCode(
            "clanker",
            u.searchParams.get("code_challenge"),
          ),
          state: u.searchParams.get("state"),
        }),
      ),
      "mint",
    );
    assert.equal(
      (await api("GET", "/connect", { token: octo })).data.servers.find(
        (x: { name: string }) => x.name === "clanker",
      ).connected,
      true,
    );
    // The same code with another status (a 500) is not a refusal of access either.
    issuer.state.mintRefusal = { status: 500, code: "ACCESS_REQUIRED" };
    const u2 = new URL(
      (
        await api("POST", "/connect/clanker/start", { token: octo, body: {} })
      ).data.url,
    );
    assert.equal(
      errorOf(
        await callbackOf("clanker", {
          code: issuer.issueCode(
            "clanker",
            u2.searchParams.get("code_challenge"),
          ),
          state: u2.searchParams.get("state"),
        }),
      ),
      "mint",
    );
  } finally {
    issuer.state.mintRefusal = null;
  }
  assert.ok(issuer.mints.length > mintsBefore);
  assert.ok(
    auditLines().some(
      (l) =>
        l.connect === "clanker" &&
        l.login === "octocat" &&
        l.outcome === "refused:access",
    ),
  );
  assert.equal(
    (await api("DELETE", "/connect/clanker", { token: octo })).status,
    204,
  );
});

test("connectServers(): an MCP server's address may carry a query, which is part of what it is; an integration's may not", () => {
  const read = (s: { url: string; api?: string }) =>
    connectServers({
      GATEWAY_CONNECT_SERVERS: JSON.stringify([{ name: "x", ...s }]),
    }).map((x) => x.url);
  assert.deepEqual(
    read({ url: "https://tools.test/mcp?elicitation_mode=browser" }),
    ["https://tools.test/mcp?elicitation_mode=browser"],
  );
  assert.deepEqual(
    read({ url: "https://tools.test/api", api: "https://tools.test/api" }),
    ["https://tools.test/api"],
  );
  assert.deepEqual(
    read({ url: "https://tools.test/api?a=1", api: "https://tools.test/api" }),
    [],
  );
  assert.deepEqual(
    read({ url: "https://tools.test/api", api: "https://tools.test/api?a=1" }),
    [],
  );
});

test("serviceHost(): the hostname of the server's own url, www stripped, plain data and never matched", () => {
  assert.equal(serviceHost({ url: "https://svc.example/mcp/" }), "svc.example");
  assert.equal(
    serviceHost({ url: "https://www.svc.example:8443/mcp/" }),
    "svc.example",
  );
  assert.equal(serviceHost({ url: "http://127.0.0.1:9/mcp/" }), "127.0.0.1");
});

test("serviceLabel(): the label of the integration on the same host, else the server's own", () => {
  const pod = { name: "svc", label: "svc", url: "https://svc.example/mcp/" };
  const app = {
    name: "svc-chat",
    label: "Acme Agents",
    url: "https://svc.example/api",
    api: "https://svc.example/api",
  };
  assert.equal(serviceLabel(standIn(pod), [standIn(pod)]), "svc");
  assert.equal(
    serviceLabel(standIn(pod), [standIn(pod), standIn(app)]),
    "Acme Agents",
  );
  assert.equal(
    serviceLabel(standIn(pod), [
      standIn(pod),
      standIn({ ...app, url: "https://other.example/api" }),
    ]),
    "svc",
    "another server's is not this one's",
  );
  assert.equal(
    serviceLabel(standIn(app), [standIn(pod), standIn(app)]),
    "Acme Agents",
  );
});

test("every audit line names a service, a login and an outcome, and none carries a value", () => {
  const lines = auditLines();
  assert.ok(lines.length >= 6);
  for (const l of lines) {
    if (l.connect === "read") {
      assert.deepEqual(
        Object.keys(l).sort(),
        l.outcome
          ? ["connect", "count", "outcome", "subject"]
          : ["connect", "count", "subject"],
      );
      continue;
    }
    if (l.outcome === "disconnected") assert.equal(typeof l.revoked, "boolean");
    assert.ok(
      [
        "clanker",
        "plain",
        "quiet",
        "nope",
        ...FAILING,
        ...DISCOVERABLE,
      ].includes(l.connect),
      l.connect,
    );
    assert.ok(l.login === null || l.login === "octocat", String(l.login));
    assert.match(l.outcome, /^(connected|disconnected|refused:[a-z_]+)$/);
  }
  for (const secret of ["ck_pod_", "at-", "rt-", "code-", CONNECT_KEY])
    assert.ok(!srv.log.includes(`"${secret}`), `the log quotes ${secret}`);
  for (const secret of ["ck_pod_1", "ck_pod_2", "ck_pod_3"])
    assert.ok(!srv.log.includes(secret), `the log holds ${secret}`);
});

// ---- discover() alone, in this process, against a scripted fetch ---------------------

function scriptedFetch(
  table: Record<string, unknown>,
  challenges: Record<string, string> = {},
) {
  const asked: string[] = [];
  const f = async (url: string, init: RequestInit = {}) => {
    assert.equal(init.redirect, "manual", "no redirect is ever followed");
    if (init.method === "POST") {
      // the one unauthenticated request to the server's own url: never a credential, the answer's body never read
      assert.equal(new Headers(init.headers).get("authorization"), null);
      asked.push(`POST ${url}`);
      const challenge = challenges[String(url)];
      return new Response("", {
        status: challenge ? 401 : 404,
        headers: challenge ? { "www-authenticate": challenge } : {},
      });
    }
    asked.push(String(url));
    const hit = table[String(url)];
    if (!hit)
      return new Response("{}", {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    return new Response(JSON.stringify(hit), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { f, asked };
}
async function withFetch<T>(
  f: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>,
) {
  const real = globalThis.fetch;
  globalThis.fetch = standIn(f);
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}
const goodAs = (issuerUrl: string, extra = {}) => ({
  issuer: issuerUrl,
  authorization_endpoint: `${issuerUrl}/authorize`,
  token_endpoint: `${issuerUrl}/token`,
  code_challenge_methods_supported: ["S256"],
  client_id_metadata_document_supported: true,
  ...extra,
});

test("discover(): an issuer on ANOTHER https host is followed, and its endpoints may sit on either host -- never a third, never loopback for a public MCP url", async () => {
  const mcp = {
    name: "remote",
    label: "Remote",
    url: "https://tools.example/mcp",
    scopes: [],
  };
  const table = {
    "https://tools.example/.well-known/oauth-protected-resource/mcp": {
      resource: "https://tools.example/mcp",
      authorization_servers: ["https://login.example/realm"],
    },
    "https://login.example/.well-known/oauth-authorization-server/realm":
      goodAs("https://login.example/realm", {
        token_endpoint: "https://tools.example/oauth/token",
        revocation_endpoint: "https://login.example/realm/revoke",
      }),
  };
  const { f, asked } = scriptedFetch(table);
  const d = await withFetch(f, () => discover(standIn(mcp), { now: 1 }));
  assert.deepEqual(d, {
    issuer: "https://login.example/realm",
    issuerId: "https://login.example/realm",
    issuerParameter: false,
    resource: "https://tools.example/mcp",
    authorizationEndpoint: "https://login.example/realm/authorize",
    tokenEndpoint: "https://tools.example/oauth/token",
    revocationEndpoint: "https://login.example/realm/revoke",
    registrationEndpoint: null,
  });
  assert.deepEqual(asked, [
    "POST https://tools.example/mcp",
    "https://tools.example/.well-known/oauth-protected-resource/mcp",
    "https://login.example/.well-known/oauth-authorization-server/realm",
  ]);
  // cached: the same server within the hour asks nothing; after it, again
  await withFetch(f, () => discover(standIn(mcp), { now: 1 + 59 * 60 * 1000 }));
  assert.equal(asked.length, 3);
  await withFetch(f, () => discover(standIn(mcp), { now: 2 + 60 * 60 * 1000 }));
  assert.equal(asked.length, 6);

  const refuse = async (
    name: string,
    t: Record<string, object>,
    code: string,
  ) => {
    const s = scriptedFetch(t);
    await assert.rejects(
      withFetch(s.f, () => discover(standIn({ ...mcp, name }), { now: 1 })),
      (e: NodeJS.ErrnoException) => e.code === code,
      name,
    );
  };
  await refuse(
    "third",
    {
      ...table,
      "https://login.example/.well-known/oauth-authorization-server/realm":
        goodAs("https://login.example/realm", {
          revocation_endpoint: "https://elsewhere.example/revoke",
        }),
    },
    "discovery",
  );
  await refuse(
    "plainhttp",
    {
      ...table,
      "https://login.example/.well-known/oauth-authorization-server/realm":
        goodAs("https://login.example/realm", {
          token_endpoint: "http://login.example/token",
        }),
    },
    "discovery",
  );
  await refuse(
    "loopback-as",
    {
      "https://tools.example/.well-known/oauth-protected-resource/mcp": {
        resource: mcp.url,
        authorization_servers: ["http://127.0.0.1:9/as"],
      },
    },
    "discovery",
  );
  await refuse(
    "httpas",
    {
      "https://tools.example/.well-known/oauth-protected-resource/mcp": {
        resource: mcp.url,
        authorization_servers: ["http://login.example"],
      },
    },
    "discovery",
  );
});

test("resourceMetadataOf(): the Bearer challenge's `resource_metadata`, quoted or bare, among other parameters and other schemes; nothing else counts", () => {
  const u = "https://tools.example/.well-known/oauth-protected-resource/mcp";
  assert.equal(resourceMetadataOf(`Bearer resource_metadata="${u}"`), u);
  assert.equal(
    resourceMetadataOf(
      `Bearer realm="mcp", error="invalid_token", resource_metadata="${u}", scope="read write"`,
    ),
    u,
  );
  assert.equal(
    resourceMetadataOf(`Bearer resource_metadata=${u}`),
    u,
    "a token value",
  );
  assert.equal(
    resourceMetadataOf(`BEARER Resource_Metadata="${u}"`),
    u,
    "names are not case sensitive",
  );
  assert.equal(
    resourceMetadataOf(`Basic realm="x", Bearer resource_metadata="${u}"`),
    u,
    "the Bearer challenge of several",
  );
  assert.equal(
    resourceMetadataOf(
      `Bearer realm="a, resource_metadata=\\"https://evil.example/x\\"", resource_metadata="${u}"`,
    ),
    u,
    "a parameter inside a quoted string is not a parameter",
  );
  assert.equal(
    resourceMetadataOf(
      `Bearer resource_metadata="https://tools.example/a\\"b"`,
    ),
    'https://tools.example/a"b',
    "a quoted pair is unescaped",
  );
  assert.equal(
    resourceMetadataOf(`Basic resource_metadata="${u}"`),
    null,
    "another scheme's parameter",
  );
  assert.equal(resourceMetadataOf(`Bearer realm="x"`), null);
  assert.equal(resourceMetadataOf(""), null);
  // The header is whatever a server sends: a long run of spaces is read in time that grows with its length, not its square.
  const t0 = Date.now();
  assert.equal(resourceMetadataOf(`Bearer ${" ".repeat(200_000)}"`), null);
  assert.equal(
    resourceMetadataOf(
      `Bearer ${" ,".repeat(100_000)}resource_metadata="${u}"`,
    ),
    u,
  );
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
});

test("discover(): the 401's `resource_metadata` is asked first; a document of another resource, or none naming one, is refused (RFC 9728 section 3.3); the root document may name the origin", async () => {
  const mcp = {
    name: "remote-d9",
    label: "Remote",
    url: "https://tools.example/mcp",
    scopes: [],
  };
  const named = "https://tools.example/meta/mcp.json";
  const as = {
    "https://login.example/.well-known/oauth-authorization-server/realm":
      goodAs("https://login.example/realm"),
  };
  const doc = (resource: string | string | number | undefined) => ({
    ...(resource === undefined ? {} : { resource }),
    authorization_servers: ["https://login.example/realm"],
  });
  // the header names the document: it is the first thing read, and the well-known paths are not asked
  let s = scriptedFetch(
    { [named]: doc(mcp.url), ...as },
    { [mcp.url]: `Bearer resource_metadata="${named}"` },
  );
  let d = await withFetch(s.f, () =>
    discover(standIn({ ...mcp, name: "header" }), { now: 1 }),
  );
  assert.equal(d.resource, mcp.url);
  assert.deepEqual(s.asked, [
    `POST ${mcp.url}`,
    named,
    "https://login.example/.well-known/oauth-authorization-server/realm",
  ]);
  // a header naming a document on another host, a plain http one, or one that is not a URL is not followed
  for (const bad of [
    "https://elsewhere.example/meta.json",
    "http://tools.example/meta.json",
    "not a url",
    "//tools.example/meta.json",
  ]) {
    s = scriptedFetch(
      {
        "https://tools.example/.well-known/oauth-protected-resource/mcp": doc(
          mcp.url,
        ),
        ...as,
      },
      { [mcp.url]: `Bearer resource_metadata="${bad}"` },
    );
    d = await withFetch(s.f, () =>
      discover(standIn({ ...mcp, name: `bad-${bad}` }), { now: 1 }),
    );
    assert.ok(
      !s.asked.some(
        (a) =>
          a.includes("elsewhere.example") ||
          a === "http://tools.example/meta.json",
      ),
      bad,
    );
    assert.equal(
      s.asked[1],
      "https://tools.example/.well-known/oauth-protected-resource/mcp",
      `the well-known document is asked instead: ${bad}`,
    );
  }
  // a 401 without the parameter, a 200, a 500: the well-known documents, as before
  s = scriptedFetch(
    {
      "https://tools.example/.well-known/oauth-protected-resource/mcp": doc(
        mcp.url,
      ),
      ...as,
    },
    { [mcp.url]: 'Bearer realm="x"' },
  );
  await withFetch(s.f, () =>
    discover(standIn({ ...mcp, name: "noparam" }), { now: 1 }),
  );
  assert.equal(
    s.asked[1],
    "https://tools.example/.well-known/oauth-protected-resource/mcp",
  );
  // the document must be about this server
  const refuseDoc = async (
    name: string,
    resource?: string | number,
    table = {},
  ) => {
    const t = scriptedFetch({
      "https://tools.example/.well-known/oauth-protected-resource/mcp":
        doc(resource),
      ...as,
      ...table,
    });
    await assert.rejects(
      withFetch(t.f, () => discover(standIn({ ...mcp, name }), { now: 1 })),
      (e: NodeJS.ErrnoException) => e.code === "discovery",
      name,
    );
    assert.ok(
      !t.asked.some((a) => a.startsWith("https://login.example")),
      `${name}: the issuer was not asked`,
    );
  };
  await refuseDoc("other-resource", "https://tools.example/other");
  await refuseDoc("other-host", "https://other.example/mcp");
  await refuseDoc("no-resource", undefined);
  await refuseDoc("not-a-string", 7);
  // a trailing slash is the same resource; the root document of a server with a path may name the origin
  await withFetch(
    scriptedFetch({
      "https://tools.example/.well-known/oauth-protected-resource/mcp": doc(
        "https://tools.example/mcp/",
      ),
      ...as,
    }).f,
    () => discover(standIn({ ...mcp, name: "slash" }), { now: 1 }),
  );
  const root = scriptedFetch({
    "https://tools.example/.well-known/oauth-protected-resource": doc(
      "https://tools.example",
    ),
    ...as,
  });
  d = await withFetch(root.f, () =>
    discover(standIn({ ...mcp, name: "root" }), { now: 1 }),
  );
  assert.equal(d.resource, "https://tools.example");
  // ... but the origin named by the path-inserted document is not this server
  await refuseDoc("origin-by-path", "https://tools.example");
  // the issuer's metadata: `iss` is kept as the issuer names itself, and whether it sends one
  const sup = scriptedFetch({
    "https://tools.example/.well-known/oauth-protected-resource/mcp": doc(
      mcp.url,
    ),
    "https://login.example/.well-known/oauth-authorization-server/realm":
      goodAs("https://login.example/realm", {
        authorization_response_iss_parameter_supported: true,
      }),
  });
  d = await withFetch(sup.f, () =>
    discover(standIn({ ...mcp, name: "iss-supported" }), { now: 1 }),
  );
  assert.equal(d.issuerParameter, true);
  assert.equal(d.issuerId, "https://login.example/realm");
});

// ---- a store from before the summary -----------------------------------------------

test("a store written by the previous release: the summary column is added, an old start's workspace becomes the one workspace listed, and the old column is never written again", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const data = tempDir("cb-connect-migrate-");
  const github = {
    GATEWAY_GITHUB_API: gh.url,
    GATEWAY_GITHUB_URL: gh.url,
    GATEWAY_GITHUB_USERS: "octocat",
    GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    GATEWAY_APP_ORIGIN: APP_ORIGIN,
    GATEWAY_CONNECT_SERVERS: serversJson(issuer.url),
  };
  const secrets = {
    GATEWAY_BROKER_SECRET: BROKER_SECRET,
    GATEWAY_CONNECT_KEY: CONNECT_KEY,
  };
  let s = await testServer({ dataDir: data, github, secrets });
  const token = (
    await (
      await fetch(`${s.url}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: "ghp_octo" }),
      })
    )
      .text()
      .then(JSON.parse)
  ).token;
  await s.stop();
  // Rewind the table to the previous release's shape, with one row an old start made for workspace `acme`.
  const dir = path.join(data, "objects", "clankbase-auth");
  const file = readdirSync(dir).find(
    (f) => f.endsWith(".sqlite") && f !== "metadata.sqlite",
  );
  const db = new DatabaseSync(path.join(dir, file!));
  db.exec("ALTER TABLE connections DROP COLUMN summary");
  db.exec("ALTER TABLE connections DROP COLUMN generation"); // and from before the generation and the revoke outbox
  db.exec("DROP TABLE revocations");
  db.exec("ALTER TABLE connections ADD COLUMN workspace TEXT");
  db.exec("DROP TABLE shares"); // and from before a channel could be shared
  db.exec("DROP TABLE allowed_addresses"); // and from before a person could allow an address
  db.exec("DROP TABLE _sql_schema_migrations");
  for (const col of [
    "access_unknown_since",
    "access_retry_after",
    "access_unknown_n",
  ])
    db.exec(`ALTER TABLE people DROP COLUMN ${col}`); // and the admission lifecycle's columns
  db.prepare(
    "INSERT INTO connections (login, name, github_id, kind, blob, expires_at, workspace, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("octocat", "clanker", 1001, "key", "v1.AAAA.BBBB", null, "acme", 1, 1);
  db.prepare(
    "INSERT INTO connections (login, name, github_id, kind, blob, expires_at, workspace, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("octocat", "plain", 1001, "oauth", "v1.AAAA.BBBB", null, null, 2, 2);
  db.close();
  s = await testServer({ dataDir: data, github, secrets });
  try {
    const r = await (
      await fetch(`${s.url}/connect`, {
        headers: { authorization: `Bearer ${token}` },
      })
    )
      .text()
      .then(JSON.parse);
    const byName = Object.fromEntries(
      r.servers.map((x: { name: unknown }) => [x.name, x]),
    );
    assert.deepEqual(byName.clanker, {
      name: "clanker",
      label: "Clanker",
      service: "Clanker",
      host: ISSUER_HOST,
      purpose: "agents",
      connected: true,
      login: "octocat",
      since: 1,
      workspaces: [{ id: "acme", label: "acme" }],
    });
    assert.deepEqual(byName.plain, {
      name: "plain",
      label: "A plain OAuth server",
      service: "A plain OAuth server",
      host: ISSUER_HOST,
      purpose: "agents",
      connected: true,
      login: "octocat",
      since: 2,
    });
  } finally {
    await s.stop();
  }
  const after = new DatabaseSync(path.join(dir, file!));
  try {
    const cols = after
      .prepare("SELECT name FROM pragma_table_info('connections')")
      .all()
      .map((c) => c.name);
    assert.ok(
      cols.includes("summary") && cols.includes("workspace"),
      "the old column stays for a rollback",
    );
    assert.ok(
      cols.includes("generation"),
      "the generation is added, every existing row at 0",
    );
    const people = after
      .prepare("SELECT name FROM pragma_table_info('people')")
      .all()
      .map((c) => c.name);
    for (const col of [
      "access_unknown_since",
      "access_retry_after",
      "access_unknown_n",
    ])
      assert.ok(people.includes(col), `${col} is added`);
  } finally {
    after.close();
  }
  rmSync(data, { recursive: true, force: true });
});

// ---- the connection as a lifecycle (src/connect/connection-lifecycle.ts) ------------------------
// Each test below covers one case: a restart or a race that
// leaves a credential or a connection nobody meant.

const connectedOf = async (name: string, token = octo) =>
  (await api("GET", "/connect", { token })).data.servers.find(
    (x: { name: unknown }) => x.name === name,
  );
const startQuery = async (name: string) =>
  new URL(
    (
      await api("POST", `/connect/${name}/start`, { token: octo, body: {} })
    ).data.url,
  ).searchParams;
const keyOf = async () =>
  (await brokerRead("github:1001")).data.connections.find(
    (c: { name: string }) => c.name === "clanker",
  )?.value;
async function disconnectAll() {
  for (const name of ["clanker", "plain"])
    await api("DELETE", `/connect/${name}`, { token: octo });
  issuer.state.mintRefusal = null;
  issuer.state.revokeDown = false;
  issuer.state.refreshDelayMs = 0;
  issuer.state.expiresIn = 3600;
}

test("1.1 a refresh in flight when the person disconnects does not bring the connection back", async () => {
  await disconnectAll();
  issuer.state.expiresIn = 120; // inside the refresh window
  await connectOnce("plain");
  issuer.state.refreshDelayMs = 1200; // the issuer is slow to answer the refresh grant
  const read = brokerRead("github:1001");
  await sleep(400);
  assert.equal(
    (await api("DELETE", "/connect/plain", { token: octo })).status,
    204,
  );
  await read;
  issuer.state.refreshDelayMs = 0;
  issuer.state.expiresIn = 3600;
  assert.equal(
    (await connectedOf("plain")).connected,
    false,
    "the late refresh stored nothing",
  );
  assert.deepEqual(
    (await brokerRead("github:1001")).data.connections.filter(
      (c: { name: string }) => c.name === "plain",
    ),
    [],
  );
});

test("1.2 two readers of an expiring token refresh it once", async () => {
  await disconnectAll();
  issuer.state.expiresIn = 120;
  await connectOnce("plain");
  issuer.state.refreshDelayMs = 600;
  const mark = issuer.exchanges.length;
  const [a, b] = await Promise.all([
    brokerRead("github:1001"),
    brokerRead("github:1001"),
  ]);
  const grants = issuer.exchanges
    .slice(mark)
    .filter((x) => x.grant_type === "refresh_token");
  assert.equal(grants.length, 1, "one refresh grant, not one per reader");
  const value = (r: { data: Json }) =>
    r.data.connections.find((c: { name: string }) => c.name === "plain")?.value;
  assert.ok(value(a));
  assert.equal(value(a), value(b), "both readers got the one refreshed token");
  await disconnectAll();
});

test("1.3 connecting again revokes the key it replaces", async () => {
  await disconnectAll();
  await connectOnce("clanker");
  const first = await keyOf();
  assert.ok(issuer.live.has(first));
  await connectOnce("clanker");
  const second = await keyOf();
  assert.notEqual(first, second);
  assert.ok(
    !issuer.live.has(first),
    "the replaced key is revoked at the service",
  );
  assert.ok(issuer.live.has(second));
  await disconnectAll();
  assert.ok(!issuer.live.has(second));
});

test("1.4 a revoke the service does not take is kept and retried, shown without its key, and survives a restart", async () => {
  await disconnectAll();
  await connectOnce("clanker");
  const key = await keyOf();
  issuer.state.revokeDown = true;
  assert.equal(
    (await api("DELETE", "/connect/clanker", { token: octo })).status,
    204,
  );
  const row = await connectedOf("clanker");
  assert.equal(row.connected, false);
  assert.equal(
    row.revokePending,
    true,
    "a person can see a key is still valid at the service",
  );
  assert.ok(!JSON.stringify(row).includes(key), "never the key");
  assert.ok(issuer.live.has(key));
  assert.equal(
    (await connectedOf("clanker", hubot)).revokePending,
    undefined,
    "nobody else's",
  );
  // Retried (the alarm), once the service answers again.
  issuer.state.revokeDown = false;
  await waitFor(() => !issuer.live.has(key), {
    timeoutMs: 20_000,
    what: "the retried revoke",
  });
  await waitFor(
    async () => (await connectedOf("clanker")).revokePending === undefined,
    { timeoutMs: 5000, what: "the pending flag to clear" },
  );

  // And across a restart: the outbox is data, the alarm is armed again on start.
  await connectOnce("clanker");
  const key2 = await keyOf();
  issuer.state.revokeDown = true;
  assert.equal(
    (await api("DELETE", "/connect/clanker", { token: octo })).status,
    204,
  );
  assert.ok(issuer.live.has(key2));
  const dataDir = srv.dataDir;
  await srv.stop();
  issuer.state.revokeDown = false;
  srv = await startConnectServer(dataDir);
  await waitFor(() => !issuer.live.has(key2), {
    timeoutMs: 20_000,
    what: "the revoke after a restart",
  });
});

test("1.5 an access refusal clears the connection it saw, never a newer one", async () => {
  await disconnectAll();
  await connectOnce("clanker"); // the connection that was working
  const a = await startQuery("clanker");
  const b = await startQuery("clanker");
  issuer.state.delayNextExchange = 1500; // A's code exchange is slow
  const slow = callbackOf("clanker", {
    code: issuer.issueCode("clanker", a.get("code_challenge")),
    state: a.get("state"),
  });
  await sleep(300);
  // B finishes meanwhile: a fresh connection, newer than anything A saw.
  const fast = await callbackOf("clanker", {
    code: issuer.issueCode("clanker", b.get("code_challenge")),
    state: b.get("state"),
  });
  assert.equal(fast.location, `${APP_ORIGIN}/you/connectors?connected=clanker`);
  const fresh = await keyOf();
  issuer.state.mintRefusal = { status: 403, code: "ACCESS_REQUIRED" }; // A's mint comes after this
  assert.equal(errorOf(await slow), "access");
  assert.equal(
    (await connectedOf("clanker")).connected,
    true,
    "B's newer connection was not cleared by A's refusal",
  );
  assert.equal(await keyOf(), fresh);
  assert.ok(issuer.live.has(fresh));
  await disconnectAll();
});

test("1.6 a key minted and then not stored is revoked, not left valid at the service", async () => {
  await disconnectAll();
  // The callback run in this process against a store that refuses the write: a minted key with
  // nowhere to go. The stand-in answers the few operations the callback makes.
  const key = await connectKey({ GATEWAY_CONNECT_KEY: CONNECT_KEY });
  const { verifier, challenge } = await pkcePair();
  const state = b64u(randomBytes(32));
  let puts = 0;
  const sealed = await sealValue(key!, "octocat", "clanker", {
    verifier,
    clientId: clientIdOf("clanker"),
  });
  const env = {
    GATEWAY_CONNECT_KEY: CONNECT_KEY,
    GATEWAY_CONNECT_SERVERS: serversJson(issuer.url),
    GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    GATEWAY_APP_ORIGIN: APP_ORIGIN,
    AUTH: {
      getByName: () => ({
        tokens: {
          verify: async () => ({
            id: "t1",
            login: "octocat",
            github_id: 1001,
            agent: "octocat",
            expires_at: Date.now() + 1e6,
          }),
        },
        connections: {
          takeState: async () => ({
            login: "octocat",
            github_id: 1001,
            name: "clanker",
            value: sealed,
          }),
          one: async () => null,
          save: async () => {
            puts++;
            throw new Error("down");
          },
          queueRevocation: async () => {},
        },
      }),
    },
  };
  const mintsBefore = issuer.mints.length;
  const code = issuer.issueCode("clanker", challenge);
  const q = `${PUBLIC_ORIGIN}/connect/clanker/callback`;
  const req = new Request(q, {
    method: "POST",
    headers: {
      authorization: "Bearer cbt_octocat",
      "content-type": "application/json",
    },
    body: JSON.stringify({ code, state }),
  });
  const r = await connectRoutes(standIn(env), req, new URL(q));
  assert.equal(r!.status, 200);
  assert.equal(
    errorOf({ location: (await r!.text().then(JSON.parse)).location }),
    "failed",
  );
  assert.equal(issuer.mints.length, mintsBefore + 1, "a key was minted");
  assert.equal(puts, 1, "and the store was asked to keep it");
  const minted = `ck_pod_${issuer.mints.at(-1)!.bearer.slice(3)}`; // the fake issuer's key for that bearer
  assert.ok(
    !issuer.live.has(minted),
    "no minted key is left valid at the service",
  );
  assert.ok(
    issuer.keyRevocations.some((x) => x.bearer === minted),
    "it was revoked at the service",
  );
});

test("a refusal of access is kept for 24 hours and then forgotten: the row says `access: refused` until the day is over, so a team that was granted access can try again", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const data = tempDir("cb-connect-refusals-");
  const github = {
    GATEWAY_GITHUB_API: gh.url,
    GATEWAY_GITHUB_URL: gh.url,
    GATEWAY_GITHUB_USERS: "octocat",
    GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    GATEWAY_APP_ORIGIN: APP_ORIGIN,
    GATEWAY_CONNECT_SERVERS: serversJson(issuer.url),
  };
  const secrets = {
    GATEWAY_BROKER_SECRET: BROKER_SECRET,
    GATEWAY_CONNECT_KEY: CONNECT_KEY,
  };
  let s = await testServer({ dataDir: data, github, secrets });
  const token = (
    await (
      await fetch(`${s.url}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: "ghp_octo" }),
      })
    )
      .text()
      .then(JSON.parse)
  ).token;
  await s.stop();
  const dir = path.join(data, "objects", "clankbase-auth");
  const file = readdirSync(dir).find(
    (f) => f.endsWith(".sqlite") && f !== "metadata.sqlite",
  );
  const db = new DatabaseSync(path.join(dir, file!));
  const hour = 3600 * 1000;
  const put = db.prepare(
    "INSERT INTO connect_refusals (login, name, at) VALUES (?, ?, ?)",
  );
  put.run("octocat", "clanker", Date.now() - 23 * hour); // still in force
  put.run("octocat", "plain", Date.now() - 25 * hour); // over
  put.run("hubot", "quiet", Date.now() - hour); // someone else's
  db.close();
  s = await testServer({ dataDir: data, github, secrets });
  try {
    const list = async () =>
      Object.fromEntries(
        (
          await (
            await fetch(`${s.url}/connect`, {
              headers: { authorization: `Bearer ${token}` },
            })
          )
            .text()
            .then(JSON.parse)
        ).servers.map((x: { name: unknown }) => [x.name, x]),
      );
    const rows = await list();
    assert.equal(rows.clanker.access, "refused");
    assert.equal(rows.plain.access, undefined, "a day later it is forgotten");
    assert.equal(
      rows.quiet.access,
      undefined,
      "a refusal is the team member's own row",
    );
    await sleep(500); // the start arms the sweep of what is over
  } finally {
    await s.stop();
  }
  const after = new DatabaseSync(path.join(dir, file!));
  try {
    assert.deepEqual(
      after
        .prepare(
          "SELECT login, name FROM connect_refusals ORDER BY login, name",
        )
        .all()
        .map((r) => `${r.login}/${r.name}`),
      ["hubot/quiet", "octocat/clanker"],
      "the expired row is deleted",
    );
  } finally {
    after.close();
  }
  rmSync(data, { recursive: true, force: true });
});

test("the service's redirect to this origin completes nothing: it hands the browser to the app, which has the session, and takes no state", async () => {
  const u = new URL(
    (
      await api("POST", "/connect/plain/start", { token: octo, body: {} })
    ).data.url,
  );
  const state = u.searchParams.get("state");
  const code = issuer.issueCode("plain", u.searchParams.get("code_challenge"));
  const before = issuer.exchanges.length;
  // No credential at all: whoever's browser this is.
  const hop = await api(
    "GET",
    `/connect/plain/callback?${new URLSearchParams({ code: code!, state: state! })}`,
  );
  assert.equal(hop.status, 302);
  const to = new URL(hop.location!);
  assert.equal(
    `${to.origin}${to.pathname}`,
    `${APP_ORIGIN}/connect/plain/callback`,
  );
  assert.equal(to.searchParams.get("state"), state);
  assert.equal(to.searchParams.get("code"), code);
  assert.equal(issuer.exchanges.length, before, "the hop exchanged nothing");
  assert.equal(
    (await api("GET", "/connect", { token: octo })).data.servers.find(
      (x: { name: string }) => x.name === "plain",
    ).connected,
    false,
    "and stored nothing",
  );
  // The state was not spent by the hop: the person's own call finishes it.
  assert.equal(
    (await callbackOf("plain", { code, state })).location,
    `${APP_ORIGIN}/you/connectors?connected=plain`,
  );
  await api("DELETE", "/connect/plain", { token: octo });
});

test("a connection started by one person cannot be completed by another: the key lands under nobody, the state is spent", async () => {
  // octocat starts it and sends the consent link to hubot, who approves it at the service as THEIR account.
  const u = new URL(
    (
      await api("POST", "/connect/plain/start", { token: octo, body: {} })
    ).data.url,
  );
  const state = u.searchParams.get("state");
  const code = issuer.issueCode("plain", u.searchParams.get("code_challenge"));
  const before = issuer.exchanges.length;
  // hubot's browser comes back signed in to the app as hubot.
  const r = await callbackOf("plain", { code, state }, hubot);
  assert.equal(errorOf(r), "state");
  assert.equal(issuer.exchanges.length, before, "the code was never exchanged");
  for (const [who, token] of [
    ["octocat", octo],
    ["hubot", hubot],
  ]) {
    const row = (await api("GET", "/connect", { token })).data.servers.find(
      (x: { name: string }) => x.name === "plain",
    );
    assert.equal(row.connected, false, `${who} holds no connection`);
  }
  // Single use whoever asked: the starter cannot finish it afterwards either.
  assert.equal(errorOf(await callbackOf("plain", { code, state })), "state");
  // No sign-in, no completion; an agent's token is not a person's.
  const bare = await api("POST", "/connect/plain/callback", {
    body: { code, state },
  });
  assert.equal(bare.status, 401);
  const agent = (await signIn("ghp_octo", "claude-1")).token;
  assert.equal(
    (
      await api("POST", "/connect/plain/callback", {
        token: agent,
        body: { code, state },
      })
    ).status,
    403,
  );
});

// ---- the authorization specification: where a server's metadata is, and who answered ----

const authorizeOf = async (name: string) =>
  new URL(
    (
      await api("POST", `/connect/${name}/start`, { token: octo, body: {} })
    ).data.url,
  );

test("discovery starts from the server's own 401: the `resource_metadata` it names is read first, with no credential and no redirect; one on another host is never asked", async () => {
  const mark = issuer.gets.length;
  const probes = issuer.probes.length;
  const u = await authorizeOf("named");
  assert.equal(u.searchParams.get("resource"), `${issuer.url}/named`);
  assert.equal(
    u.origin + u.pathname,
    `${issuer.url}/authorize`,
    "the issuer the named document points at",
  );
  assert.deepEqual(
    issuer.gets.slice(mark),
    ["/meta/named.json", "/.well-known/oauth-authorization-server/named-as"],
    "the named document, not the well-known paths",
  );
  assert.deepEqual(
    issuer.probes.slice(probes),
    [{ url: "/named", authorization: null }],
    "one request, no credential",
  );
  // The same answer is cached for the hour: a second start asks nobody.
  const again = issuer.gets.length;
  await authorizeOf("named");
  assert.equal(issuer.gets.length, again);
  // A header naming another host's document is not followed: the well-known documents answer.
  const far = issuer.gets.length;
  const f = await authorizeOf("namedfar");
  assert.equal(f.searchParams.get("resource"), `${issuer.url}/namedfar`);
  assert.deepEqual(issuer.gets.slice(far), [
    "/.well-known/oauth-protected-resource/namedfar",
    "/.well-known/oauth-authorization-server/namedfar-as",
  ]);
  assert.ok(
    !issuer.gets.includes("/meta/namedfar.json"),
    "the fenced document was never requested",
  );
});

test("a resource document that is about another server, or about none, is `discovery` and nothing is stored or exchanged", async () => {
  const exchanges = issuer.exchanges.length;
  for (const name of ["elsewhere", "noresource"]) {
    const r = await api("POST", `/connect/${name}/start`, {
      token: octo,
      body: {},
    });
    assert.equal(r.status, 502, name);
    assert.equal(r.data.code, "discovery", name);
    assert.ok(
      auditLines().some(
        (l) => l.connect === name && l.outcome === "refused:discovery",
      ),
      name,
    );
  }
  assert.ok(
    !issuer.gets.includes(
      "/.well-known/oauth-authorization-server/auth/another",
    ),
    "the issuer of a refused document is not asked",
  );
  assert.equal(issuer.exchanges.length, exchanges);
});

test("the authorization response's `iss`: a wrong one is refused before the code is used, a missing one when the issuer says it sends one, the right one is used", async () => {
  const ISS = `${issuer.url}/isspar-as`;
  const finish = async (
    name: string,
    extra: { iss?: undefined } | { iss?: undefined } | { iss: string },
  ) => {
    const u = await authorizeOf(name);
    const code = issuer.issueCode(name, u.searchParams.get("code_challenge"));
    return callbackOf(name, {
      code,
      state: u.searchParams.get("state"),
      ...extra,
    });
  };
  const before = issuer.exchanges.length;
  // an issuer that says it sends `iss`: absent, wrong, a prefix of the right one, a trailing slash: all refused, nothing exchanged
  for (const iss of [
    undefined,
    "https://evil.example/as",
    `${ISS}/`,
    ISS.slice(0, -1),
    ISS.toUpperCase(),
  ]) {
    const r = await finish("isspar", iss === undefined ? {} : { iss });
    assert.equal(errorOf(r), "state", String(iss));
    assert.equal(
      issuer.exchanges.length,
      before,
      `the code was not used: ${iss}`,
    );
  }
  assert.ok(
    auditLines().filter(
      (l) => l.connect === "isspar" && l.outcome === "refused:issuer",
    ).length >= 5,
    "each is audited as an issuer refusal",
  );
  // the right one is used
  const ok = await finish("isspar", { iss: ISS });
  assert.equal(ok.location, `${APP_ORIGIN}/you/connectors?connected=isspar`);
  assert.equal(issuer.exchanges.length, before + 1);
  assert.equal(issuer.exchanges.at(-1)!.resource, `${issuer.url}/isspar`);
  await api("DELETE", "/connect/isspar", { token: octo });
  // an issuer that does not say so: no `iss` is fine, a wrong one is still refused
  const exchanges = issuer.exchanges.length;
  assert.equal(
    errorOf(await finish("quiet", { iss: "https://evil.example/as" })),
    "state",
  );
  assert.equal(issuer.exchanges.length, exchanges);
  assert.equal(
    (await finish("quiet", {})).location,
    `${APP_ORIGIN}/you/connectors?connected=quiet`,
  );
  assert.equal((await finish("quiet", {})).location !== undefined, true);
  await api("DELETE", "/connect/quiet", { token: octo });
});

test("the service's redirect hands `iss` on to the app with the code and the state, and only a URL-shaped one", async () => {
  const hop = async (q: { code: string; state: string; iss?: string }) =>
    new URL(
      (
        await api("GET", `/connect/isspar/callback?${new URLSearchParams(q)}`)
      ).location!,
    );
  assert.equal(
    (
      await hop({ code: "c", state: "s", iss: `${issuer.url}/isspar-as` })
    ).searchParams.get("iss"),
    `${issuer.url}/isspar-as`,
  );
  assert.equal(
    (await hop({ code: "c", state: "s" })).searchParams.has("iss"),
    false,
  );
  assert.equal(
    (await hop({ code: "c", state: "s", iss: "has space" })).searchParams.has(
      "iss",
    ),
    false,
  );
  assert.equal(
    (
      await hop({ code: "c", state: "s", iss: "x".repeat(3000) })
    ).searchParams.has("iss"),
    false,
  );
});

// ---- an endpoint that answers with a redirect is a failure, and the redirect is not followed -----------

test("1.7 a token, mint or revoke endpoint that answers a redirect is a failure and carries nothing on: the code, the bearer and the key stay where they were sent", async () => {
  await disconnectAll();
  issuer.captured.length = 0;
  // The token endpoint redirects: the exchange fails as `token`, the mint is never asked, nothing is stored.
  issuer.state.redirect = new Set(["/auth/oauth2/token"]);
  const mintsBefore = issuer.mints.length;
  let u = new URL(
    (
      await api("POST", "/connect/clanker/start", { token: octo, body: {} })
    ).data.url,
  );
  let r = await callbackOf("clanker", {
    code: issuer.issueCode("clanker", u.searchParams.get("code_challenge")),
    state: u.searchParams.get("state"),
  });
  assert.equal(errorOf(r), "token");
  assert.equal(issuer.mints.length, mintsBefore, "no bearer was ever minted");
  assert.equal((await connectedOf("clanker")).connected, false);
  // The mint endpoint redirects: the exchange succeeded, the mint is refused as `mint`, no key is held.
  issuer.state.redirect = new Set(["/mint"]);
  u = new URL(
    (
      await api("POST", "/connect/clanker/start", { token: octo, body: {} })
    ).data.url,
  );
  r = await callbackOf("clanker", {
    code: issuer.issueCode("clanker", u.searchParams.get("code_challenge")),
    state: u.searchParams.get("state"),
  });
  assert.equal(errorOf(r), "mint");
  assert.equal((await connectedOf("clanker")).connected, false);
  assert.equal(issuer.live.size, 0, "no key was minted");
  assert.deepEqual(issuer.captured, [], "neither redirect was followed");

  // The key's own revoke endpoint redirects: the row is kept for a retry (the key is still valid there), not dropped as done.
  issuer.state.redirect = null;
  await connectOnce("clanker");
  const key = await keyOf();
  issuer.state.redirect = new Set(["/keys/pod"]);
  assert.equal(
    (await api("DELETE", "/connect/clanker", { token: octo })).status,
    204,
  );
  assert.equal(
    (await connectedOf("clanker")).revokePending,
    true,
    "a redirect is not the issuer taking the key",
  );
  assert.ok(issuer.live.has(key));
  assert.deepEqual(
    issuer.captured,
    [],
    "the key was not sent on to the redirect's address",
  );
  issuer.state.redirect = null;
  await waitFor(() => !issuer.live.has(key), {
    timeoutMs: 20_000,
    what: "the retried revoke",
  });

  // The OAuth revocation endpoint redirects: the same, and the tokens are not sent on.
  await connectOnce("plain");
  const revoked = issuer.revocations.length;
  issuer.state.redirect = new Set(["/revoke"]);
  assert.equal(
    (await api("DELETE", "/connect/plain", { token: octo })).status,
    204,
  );
  assert.equal((await connectedOf("plain")).revokePending, true);
  assert.equal(issuer.revocations.length, revoked);
  assert.deepEqual(issuer.captured, []);
  issuer.state.redirect = null;
  await waitFor(() => issuer.revocations.length > revoked, {
    timeoutMs: 20_000,
    what: "the retried revocation",
  });
  await disconnectAll();
});

test("an issuer that takes registrations instead of client documents: every start registers a client of its own, and the exchange, the refresh and the revoke all use the id it gave", async () => {
  const start = async () =>
    new URL(
      (
        await api("POST", "/connect/registers/start", { token: octo, body: {} })
      ).data.url,
    ).searchParams;
  const first = await start();
  const sent = issuer.registrations.at(-1);
  assert.equal(
    sent.authorization,
    null,
    "nobody's credential goes with a registration",
  );
  assert.deepEqual(
    { ...sent, given: undefined, authorization: undefined },
    {
      client_name: "registers on api.clanker.test",
      client_uri: PUBLIC_ORIGIN,
      redirect_uris: [`${PUBLIC_ORIGIN}/connect/registers/callback`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "read",
      given: undefined,
      authorization: undefined,
    },
  );
  assert.equal(first.get("client_id"), sent.given);
  const q = await start();
  assert.notEqual(q.get("client_id"), sent.given, "one client per connection");
  issuer.state.expiresIn = 120;
  const code = issuer.issueCode(
    "registers",
    q.get("code_challenge"),
    q.get("client_id"),
  );
  assert.equal(
    (await callbackOf("registers", { code, state: q.get("state") })).location,
    `${APP_ORIGIN}/you/connectors?connected=registers`,
  );
  assert.equal(issuer.exchanges.at(-1)!.client_id, q.get("client_id"));
  await brokerRead("github:1001");
  const refresh = issuer.exchanges.findLast(
    (x) =>
      x.grant_type === "refresh_token" &&
      x.resource === `${issuer.url}/registers`,
  );
  assert.equal(refresh!.client_id, q.get("client_id"));
  issuer.state.expiresIn = 3600;
  const mark = issuer.revocations.length;
  assert.equal(
    (await api("DELETE", "/connect/registers", { token: octo })).status,
    204,
  );
  const revoked = issuer.revocations.slice(mark);
  assert.ok(
    revoked.length > 0 &&
      revoked.every((r) => r.client_id === q.get("client_id")),
    JSON.stringify(revoked),
  );
  // An answer without a client id starts nothing.
  assert.equal(
    (await api("POST", "/connect/badreg/start", { token: octo, body: {} })).data
      .code,
    "discovery",
  );
});

test("an address a person allows: their own pod's read has it for an hour, the waiting read hears of it at once, and nobody else's has it", async () => {
  const before = (await brokerRead("github:1002")).data;
  assert.deepEqual(before.addresses, []);
  const waiting = brokerRead("github:1002", {
    query: `?since=${before.version}&wait=20`,
  });
  const allowed = await api("POST", "/addresses", {
    token: hubot,
    body: { host: "API.Stripe.com" },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.may, true);
  const [address] = allowed.data.addresses;
  assert.equal(address.host, "api.stripe.com");
  const left = address.until - Date.now();
  assert.ok(left > 59 * 60_000 && left <= 60 * 60_000, String(left));
  assert.deepEqual((await waiting).data.addresses, [address]);
  assert.deepEqual((await brokerRead("github:1001")).data.addresses, []);

  for (const host of [
    "*.stripe.com",
    "stripe",
    "10.0.0.1",
    "api.stripe.com:443",
    "https://api.stripe.com",
    "",
  ]) {
    const r = await api("POST", "/addresses", { token: hubot, body: { host } });
    assert.equal(r.data.code, "bad_host", host);
  }
  assert.deepEqual(
    (await api("DELETE", "/addresses/api.stripe.com", { token: hubot })).data
      .addresses,
    [],
  );
  assert.deepEqual((await brokerRead("github:1002")).data.addresses, []);
});

test("an agent's token cannot allow an address, its owner's own pod included", async () => {
  const agent = (await signIn("ghp_hubot", "pod")).token;
  const r = await api("POST", "/addresses", {
    token: agent,
    body: { host: "api.stripe.com" },
  });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, "person_only");
});
