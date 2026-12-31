// The web app served by the HOST: `gateway-server serve` with GATEWAY_APP_DIR, in the
// real workerd. The app directory is the fixture build plus this repository's
// own apps/client/pages/_worker.ts and _headers, unmodified, so what answers here
// is the worker that ships, behind the rendered config, over HTTP.
//
// It asserts what a browser and the host's proxy would see: the shell and its
// security headers, the session gate, the honest 404 for a missing bundle, the
// workspace routes refused without a session, a traversal refused, the hop to
// the gateway made in-process (a forwarded read and a WebSocket upgrade), the
// origin stated by the server rather than taken from the peer, and the
// gateway's own port unchanged beside it.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { tempDir, waitFor } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { standIn } from "@clankerlabs/common/testing";
import {
  APP_SETTINGS,
  DEFAULT_APP_PORT,
  appFromEnv,
  checkAppDir,
} from "../src/server/settings.ts";
import { renderConfig } from "../src/server/workerd-config.ts";
import {
  APP_WORKER,
  SERVER_CLI,
  appDir,
  fakeGithub,
  projectRoot,
  testServer,
} from "./helpers.ts";
import type { TestServer } from "./helpers.ts";

const SHELL = readFileSync(
  path.join(projectRoot, "test", "fixtures", "app", "index.html"),
  "utf8",
);
const SESSION = "__Host-cn_session=cbt_AAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let dir: string;
let local: Awaited<ReturnType<typeof testServer>>; // no public origin: a local run
let hosted: Awaited<ReturnType<typeof testServer>>; // the origins a host's converge sets
const PUBLIC = {
  GATEWAY_PUBLIC_ORIGIN: "https://api.example.test",
  GATEWAY_APP_ORIGIN: "https://app.example.test",
  GATEWAY_POD_ZONE: "example.test",
};

before(async () => {
  dir = appDir();
  local = await testServer({ viaCli: true, app: dir });
  hosted = await testServer({ viaCli: true, app: dir, github: PUBLIC });
});
after(async () => {
  for (const s of [local, hosted]) {
    await s?.stop();
    s?.cleanup();
  }
  rmSync(dir, { recursive: true, force: true });
});

const get = (s: TestServer, p: string, init?: object) =>
  fetch(s.appUrl! + p, { redirect: "manual", ...init });

// A request line fetch() would normalise away, sent as written.
function raw(s: TestServer, requestPath: string, headers = {}) {
  const u = new URL(s.appUrl!);
  return new Promise<{
    status: number | undefined;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>((resolve, reject) => {
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: requestPath,
      headers,
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, body: "" });
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

test("the settings: off without a directory, a directory and a port with one", () => {
  assert.deepEqual(APP_SETTINGS, ["GATEWAY_APP_DIR", "GATEWAY_APP_PORT"]);
  assert.equal(appFromEnv({}), null);
  assert.equal(appFromEnv({ GATEWAY_APP_DIR: "  " }), null);
  assert.equal(appFromEnv({ GATEWAY_APP_PORT: "8788" }), null);
  assert.deepEqual(appFromEnv({ GATEWAY_APP_DIR: "/app/web" }), {
    dir: "/app/web",
    port: DEFAULT_APP_PORT,
  });
  assert.deepEqual(
    appFromEnv({ GATEWAY_APP_DIR: "/app/web", GATEWAY_APP_PORT: "9000" }),
    { dir: "/app/web", port: 9000 },
  );
  assert.equal(DEFAULT_APP_PORT, 8788);
});

test("without the app the rendered config is what it always was; with it, a second socket and three services", () => {
  const base = { objectsDir: "/data/objects", github: PUBLIC };
  const off = renderConfig(base);
  assert.equal(off, renderConfig({ ...base, app: null }));
  assert.doesNotMatch(
    off,
    /app-assets|app-files|"APP_ORIGIN"|"API_ORIGIN"|_worker\.js/,
  );
  assert.equal((off.match(/address = /g) || []).length, 1);

  const on = renderConfig({
    ...base,
    host: "0.0.0.0",
    port: 8787,
    app: { dir: "/app/web", port: 8788, headers: true },
  });
  // The gateway's own half is untouched: the app's is only added.
  const stripped = on
    .replace(
      /\n {4}\(name = "app", worker = \.app\),\n {4}\(name = "app-assets", worker = \.appAssets\),\n {4}\(name = "app-files", disk = \(path = "\/app\/web", writable = false\)\),/,
      "",
    )
    .replace(
      /\n {4}\(name = "app", address = "0\.0\.0\.0:8788", http = \(\), service = "app"\),/,
      "",
    )
    .replace(/\n# The web app[\s\S]*$/, "");
  assert.equal(
    stripped,
    renderConfig({ ...base, host: "0.0.0.0", port: 8787 }),
  );
  assert.match(
    on,
    /\(name = "http", address = "0\.0\.0\.0:8787", http = \(\), service = "gateway"\)/,
  );
  assert.match(
    on,
    /\(name = "_worker\.js", esModule = embed "\/app\/web\/_worker\.js"\)/,
  );
  // Every fetch the app's worker makes goes to the gateway worker of this process.
  assert.match(
    on,
    /const app :Workerd\.Worker = \([\s\S]*?globalOutbound = "gateway",/,
  );
  assert.match(on, /\(name = "ASSETS", service = "app-assets"\)/);
  assert.match(
    on,
    /\(name = "API_ORIGIN", text = "https:\/\/api\.example\.test"\)/,
  );
  assert.match(on, /\(name = "POD_ZONE", text = "example\.test"\)/);
  assert.match(
    on,
    /\(name = "APP_ORIGIN", text = "https:\/\/app\.example\.test"\)/,
  );
  assert.match(on, /\(name = "HEADERS", text = embed "\/app\/web\/_headers"\)/);
  // No secret is bound to either app worker.
  const appHalf = on.slice(on.indexOf("const app :Workerd.Worker"));
  assert.doesNotMatch(appHalf, /fromEnvironment|GATEWAY_/);
  // A local run names the gateway by this process's own socket; a directory without _headers binds none.
  const bare = renderConfig({
    objectsDir: "/d",
    port: 9876,
    app: { dir: "/app/web", port: 8788, headers: false },
  });
  assert.match(
    bare,
    /\(name = "API_ORIGIN", text = "http:\/\/127\.0\.0\.1:9876"\)/,
  );
  assert.match(bare, /\(name = "HEADERS", text = ""\)/);
  assert.doesNotMatch(bare, /"APP_ORIGIN"|"POD_ZONE"/);
});

test("a directory that is not a built app is refused by name, before workerd starts", () => {
  const empty = tempDir("cb-app-empty-");
  assert.throws(() => checkAppDir(empty), /has no index\.html/);
  assert.deepEqual(checkAppDir(dir), { headers: true });
  const r = spawnSync(
    process.execPath,
    [
      SERVER_CLI,
      "serve",
      "--port",
      "1",
      "--data",
      tempDir("cb-data-"),
      "--app-dir",
      empty,
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /GATEWAY_APP_DIR .* has no index\.html/);
  const same = spawnSync(
    process.execPath,
    [SERVER_CLI, "serve", "--port", "8788", "--app-dir", dir],
    { encoding: "utf8" },
  );
  assert.equal(same.status, 2);
  assert.match(same.stderr, /the server's own port/);
  rmSync(empty, { recursive: true, force: true });
});

test("the gateway's own port answers as before, and the app is not on it", async () => {
  for (const s of [local, hosted]) {
    const health = await fetch(`${s.url}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok\n");
    const login = await fetch(`${s.url}/login`);
    assert.equal(login.status, 404);
  }
});

test("/login is the shell for anyone: 200 HTML, uncacheable, with the _headers security headers", async () => {
  for (const s of [local, hosted]) {
    const res = await get(s, "/login");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await res.text(), SHELL);
    // The worker's own rule for app HTML ...
    assert.equal(res.headers.get("cache-control"), "no-store");
    // ... and the rules of apps/client/pages/_headers, applied by the assets worker.
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      res.headers.get("referrer-policy"),
      "strict-origin-when-cross-origin",
    );
    assert.match(
      res.headers.get("strict-transport-security")!,
      /^max-age=31536000/,
    );
    assert.match(
      res.headers.get("content-security-policy")!,
      /frame-ancestors 'none'/,
    );
    assert.match(
      res.headers.get("content-security-policy-report-only")!,
      /default-src 'self'/,
    );
  }
});

test("every other route is gated: no session is a 302 to /login, remembering the deep link", async () => {
  const root = await get(local, "/");
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/login");
  const deep = await get(hosted, "/c/abc?x=1");
  assert.equal(deep.status, 302);
  assert.equal(deep.headers.get("location"), "/login?next=%2Fc%2Fabc%3Fx%3D1");
  // The document under its file name is no back door around the gate.
  const html = await get(local, "/index.html");
  assert.equal(html.status, 308);
  assert.equal(html.headers.get("location"), "/");
});

test("a bundle is served with its type and cached forever; a missing one is a 404, never the shell", async () => {
  const js = await get(local, "/assets/app-0123abcd.js");
  assert.equal(js.status, 200);
  assert.equal(
    js.headers.get("content-type"),
    "text/javascript; charset=utf-8",
  );
  assert.equal(
    js.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(js.headers.get("x-content-type-options"), "nosniff");
  assert.match(await js.text(), /dataset\.booted/);

  const css = await get(local, "/assets/app-0123abcd.css", { method: "HEAD" });
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(await css.text(), "");

  const icon = await get(local, "/favicon.svg");
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.equal(icon.headers.get("cache-control"), "no-cache");

  // A directory the disk would answer with a listing is a miss too.
  for (const p of ["/assets/x.js", "/assets/chunks.d"]) {
    const miss = await get(local, p);
    assert.equal(miss.status, 404, p);
    assert.match(miss.headers.get("content-type")!, /^application\/json/, p);
    const body = await miss.text().then(JSON.parse);
    assert.equal(body.code, "not_found", p);
  }
});

test("/w/* without a session is a 401 that never leaves the app's worker", async () => {
  for (const s of [local, hosted]) {
    const res = await get(s, "/w/x/anything");
    assert.equal(res.status, 401);
    assert.equal((await res.text().then(JSON.parse)).code, "unauthorized");
  }
  const write = await get(local, "/w/x/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(write.status, 401);
});

test("a path traversal is refused, and the worker and the header rules are never handed out as files", async () => {
  const encoded = await get(local, "/assets/..%2f..%2f_worker.js");
  assert.equal(encoded.status, 400);
  assert.doesNotMatch(await encoded.text(), /export default/);
  const deeper = await get(local, "/x/..%2f..%2f..%2fetc%2fpasswd.txt");
  assert.equal(deeper.status, 400);
  // Dot segments on the request line itself, which a browser never sends.
  for (const p of [
    "/assets/../_worker.js",
    "/assets/../../../../etc/passwd.txt",
    "/_worker.js",
    "/assets/%2e%2e/_worker.js",
  ]) {
    const res = await raw(local, p);
    assert.notEqual(res.body, APP_WORKER, p);
    assert.doesNotMatch(res.body, /export default|root:|BUILT_API_ORIGIN/, p);
  }
  // `_headers` has no extension, so it is a route like any other: gated.
  const rules = await get(local, "/_headers");
  assert.equal(rules.status, 302);
});

test("the hop to the gateway is in-process: a forwarded read answers what the gateway's own port answers", async () => {
  for (const s of [local, hosted]) {
    const through = await get(s, "/auth/config");
    assert.equal(through.status, 200);
    assert.equal(through.headers.get("cache-control"), "no-store");
    const direct = await fetch(`${s.url}/auth/config`);
    assert.deepEqual(
      await through.text().then(JSON.parse),
      await direct.text().then(JSON.parse),
    );
  }
  // Nothing but the three /auth reads the worker names is forwarded.
  const mint = await get(local, "/auth/agent-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(mint.status, 404);
});

test("a WebSocket upgrade passes through the app's worker to the gateway", async () => {
  const headers = {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version": "13",
    Cookie: SESSION,
  };
  const opened = await raw(local, "/w/demo/ws?agent=app-test", {
    ...headers,
    Origin: local.appUrl,
  });
  assert.equal(opened.status, 101);
  assert.equal(String(opened.headers.upgrade).toLowerCase(), "websocket");
  // From another origin, or with no session, the handshake is refused by the worker.
  const foreign = await raw(local, "/w/demo/ws?agent=app-test", {
    ...headers,
    Origin: "https://evil.example",
  });
  assert.equal(foreign.status, 403);
  const anonymous = await raw(local, "/w/demo/ws?agent=app-test", {
    ...headers,
    Cookie: "",
    Origin: local.appUrl,
  });
  assert.equal(anonymous.status, 401);
});

test("a socket opened through the app's worker stays a socket: the gateway's events arrive on it", async () => {
  const ws = `ws-${Date.now().toString(36)}`;
  const sock = new WebSocket(
    `${local.appUrl!.replace(/^http/, "ws")}/w/${ws}/ws?agent=app-test`,
    // Node takes headers here; the browser type the compiler knows does not.
    standIn({ headers: { Cookie: SESSION, Origin: local.appUrl } }),
  );
  const frames: Json[] = [];
  sock.onmessage = (m) => frames.push(JSON.parse(m.data));
  try {
    await new Promise((resolve, reject) => {
      sock.onopen = resolve;
      sock.onerror = () =>
        reject(new Error("the socket did not open through the app's port"));
    });
    // Something happens in the workspace, said to the gateway's own port ...
    const put = await fetch(`${local.url}/w/${ws}/repos/demo`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.test/demo.git" }),
    });
    assert.equal(put.ok, true);
    // ... and the socket that went through the app's worker hears it.
    const frame = await waitFor(
      () =>
        frames.find(
          (f) => f.kind === "event" && f.event?.type === "repo.added",
        ),
      { what: "the repository event on the app's socket" },
    );
    assert.equal(frame.event.data.name, "demo");
  } finally {
    sock.close();
  }
});

test("the app's origin is the one the server is configured with, not the peer's Host or scheme", async () => {
  const logout = (s: TestServer, origin: string, extra = {}) =>
    get(s, "/auth/logout", {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...extra },
      body: "{}",
    });
  // Configured (a host): the request arrives over plain HTTP on a container
  // address, and a write from the PUBLIC origin is this app's own.
  const own = await logout(hosted, PUBLIC.GATEWAY_APP_ORIGIN);
  assert.equal(own.status, 200);
  assert.match(
    own.headers.get("set-cookie")!,
    /^__Host-cn_session=; Path=\/; Secure; HttpOnly/,
  );
  // The address it was reached on is NOT the app's origin there ...
  assert.equal((await logout(hosted, hosted.appUrl!)).status, 403);
  assert.equal((await logout(hosted, "https://evil.example")).status, 403);
  // ... and a peer cannot move it with a Host header of its own.
  const u = new URL(hosted.appUrl!);
  const spoofed = await new Promise<number | undefined>((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: "/auth/logout",
        method: "POST",
        headers: {
          Host: "evil.example",
          Origin: "http://evil.example",
          "Content-Type": "application/json",
          "Content-Length": "2",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(spoofed, 403);
  // The socket follows the same origin.
  const ws = {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version": "13",
    Cookie: SESSION,
  };
  assert.equal(
    (
      await raw(hosted, "/w/demo/ws?agent=app-test", {
        ...ws,
        Origin: PUBLIC.GATEWAY_APP_ORIGIN,
      })
    ).status,
    101,
  );
  assert.equal(
    (
      await raw(hosted, "/w/demo/ws?agent=app-test", {
        ...ws,
        Origin: hosted.appUrl,
      })
    ).status,
    403,
  );
  // Unconfigured (a local run): the origin is the address it is opened at.
  assert.equal((await logout(local, local.appUrl!)).status, 200);
  assert.equal((await logout(local, PUBLIC.GATEWAY_APP_ORIGIN)).status, 403);
});

test("opening a pod: the link must name a pod under the configured zone, never the app itself", async () => {
  // No session: the gate, with the pod link kept for after sign-in.
  const res = await get(
    hosted,
    `/auth/pod?next=${encodeURIComponent("https://dev-alice.example.test/")}`,
  );
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location")!, /^\/login\?next=%2Fauth%2Fpod/);
});

// The rule the app's worker exists for, on the host: the gateway token never
// reaches a script. The whole redirect sign-in is run through the app's port
// against a fake GitHub, and every place the minted token could surface is
// looked at.
test("the redirect sign-in on the host: the token lives in the HttpOnly cookie and nowhere a script can read", async () => {
  const gh = await fakeGithub({
    users: { ghp_octo: { login: "OctoCat", id: 1001 } },
    orgs: {},
  });
  const s = await testServer({
    viaCli: true,
    app: dir,
    github: {
      ...PUBLIC,
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
    secrets: {
      GATEWAY_GITHUB_CLIENT_SECRET: gh.webSecret,
      GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
    },
  });
  const callback = `${PUBLIC.GATEWAY_APP_ORIGIN}/auth/callback/github`;
  const cookieOf = (res: Response, name: string) =>
    (
      res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) || ""
    ).split(";")[0];
  const mine = {
    origin: PUBLIC.GATEWAY_APP_ORIGIN,
    "content-type": "application/json",
  };
  try {
    // 1. Start: GitHub's authorize page, the callback on the app's PUBLIC origin, Better Auth's state cookie.
    const start = await get(s, "/auth/github/start?next=%2Fc%2Fabc");
    assert.equal(start.status, 302);
    const authorize = new URL(start.headers.get("location")!);
    assert.equal(
      authorize.origin + authorize.pathname,
      `${gh.url}/login/oauth/authorize`,
    );
    assert.equal(authorize.searchParams.get("client_id"), "Iv1.gateway-test");
    assert.equal(authorize.searchParams.get("redirect_uri"), callback);
    const state = authorize.searchParams.get("state");
    const jar = new Map();
    const keep = (res: Response) => {
      for (const c of res.headers.getSetCookie()) {
        const [name, ...v] = c.split(";")[0]!.split("=");
        if (/^__Host-(?:better-auth\.|cn_signin$)/.test(name!))
          jar.set(name, v.join("="));
      }
    };
    const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    keep(start);
    assert.ok(
      jar.size > 0,
      "Better Auth's state cookie came back through the app",
    );
    assert.ok(
      start.headers
        .getSetCookie()
        .every((c) => /; HttpOnly/i.test(c) && /; Secure/i.test(c)),
      "every cookie of the flow is HttpOnly and Secure",
    );
    assert.equal(
      start.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Host-cn_session=")),
      false,
    );

    // 2. A callback this browser did not start (no state cookie) mints nothing.
    const forged = await get(
      s,
      `/auth/callback/github?code=${gh.issueCode("ghp_octo")}&state=${state}`,
    );
    assert.equal(forged.status, 302);
    assert.equal(forged.headers.get("location"), "/login?error=state");
    assert.equal(cookieOf(forged, "__Host-cn_session"), "");
    // Nor does a finish without a Better Auth session.
    const bare = await get(s, "/auth/finish?next=%2F");
    assert.equal(bare.headers.get("location"), "/login?error=state");

    // 3. The real one: gateway exchanges the code (it alone holds the secret) and Better Auth's
    // short session is exchanged once for the token, which becomes the cookie.
    const code = gh.issueCode("ghp_octo");
    const back = await get(
      s,
      `/auth/callback/github?code=${code}&state=${state}`,
      { headers: { cookie: cookies() } },
    );
    assert.equal(back.status, 302);
    assert.match(
      back.headers.get("location")!,
      /^\/auth\/finish\?next=%2Fc%2Fabc&n=[a-f0-9]{32}$/,
    );
    const finishPath = back.headers.get("location")!;
    assert.equal(gh.webExchanges.at(-1)!.client_secret, gh.webSecret);
    assert.deepEqual(
      { ...gh.webExchanges.at(-1), client_secret: "x" },
      {
        client_id: "Iv1.gateway-test",
        client_secret: "x",
        code,
        redirect_uri: callback,
      },
    );
    keep(back);
    assert.equal(
      back.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Host-cn_session=")),
      false,
      "no gateway token yet",
    );
    // A finish that carries another sign-in's nonce (or none) is not this browser's: nothing is minted.
    const wrongNonce = await get(
      s,
      "/auth/finish?next=%2Fc%2Fabc&n=" + "0".repeat(32),
      { headers: { cookie: cookies() } },
    );
    assert.equal(wrongNonce.headers.get("location"), "/login?error=state");
    assert.equal(cookieOf(wrongNonce, "__Host-cn_session"), "");
    const fin = await get(s, finishPath, { headers: { cookie: cookies() } });
    assert.equal(fin.status, 302);
    assert.equal(fin.headers.get("location"), "/c/abc");
    const sessionCookie = fin.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-cn_session="));
    assert.match(
      sessionCookie!,
      /^__Host-cn_session=cbt_[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/,
    );
    assert.ok(
      fin.headers
        .getSetCookie()
        .filter((c) => /^__Host-(?:better-auth\.|cn_signin=)/.test(c))
        .every((c) => /Max-Age=0$/.test(c)),
      "Better Auth's cookies are cleared",
    );
    const session = cookieOf(fin, "__Host-cn_session");
    const token = session!.split("=")[1];
    assert.equal(await fin.text(), "");
    // The Better Auth session was good for ONE exchange.
    const again = await get(s, finishPath, { headers: { cookie: cookies() } });
    assert.equal(again.headers.get("location"), "/login?error=state");
    assert.equal(cookieOf(again, "__Host-cn_session"), "");

    // 4. With the cookie the gate opens and the workspace is the person's; the token is in no body.
    const home = await get(s, "/c/abc", { headers: { cookie: session } });
    assert.equal(home.status, 200);
    assert.equal(await home.text(), SHELL);
    const who = await get(s, "/auth/whoami", { headers: { cookie: session } });
    assert.equal(who.status, 200);
    const whoText = await who.text();
    assert.equal(JSON.parse(whoText).login, "octocat");
    assert.equal(whoText.includes(token!), false);
    const workspace = await get(s, "/w/demo", { headers: { cookie: session } });
    assert.equal(workspace.status, 200);
    assert.equal((await workspace.text()).includes(token!), false);

    // 5. Only the cookie is a session: a bearer the browser sends itself does not cross.
    const bearer = await get(s, "/w/demo", {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(bearer.status, 401);
    // A write from another host of the zone rides the Lax cookie and is refused; so is a form.
    const cross = await get(s, "/w/demo/claims", {
      method: "POST",
      headers: {
        ...mine,
        cookie: session,
        origin: "https://dev-alice.example.test",
      },
      body: "{}",
    });
    assert.equal(cross.status, 403);
    const form = await get(s, "/w/demo/claims", {
      method: "POST",
      headers: {
        cookie: session,
        origin: mine.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "a=1",
    });
    assert.equal(form.status, 415);
    // No route that mints or lists tokens is forwarded, session or not.
    for (const [method, p] of [
      ["POST", "/auth/token"],
      ["POST", "/auth/agent-token"],
      ["GET", "/auth/tokens"],
      ["POST", "/auth/session"],
      ["POST", "/auth/sign-in/oauth2"],
      ["GET", "/auth/oauth2/callback/github"],
      ["POST", "/auth/device"],
    ] as const) {
      const res = await get(s, p, {
        method,
        headers: { ...mine, cookie: session },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      assert.equal(res.status, 404, `${method} ${p}`);
    }

    // 6. Signing out revokes the token on the gateway and clears the cookie.
    const out = await get(s, "/auth/logout", {
      method: "POST",
      headers: { ...mine, cookie: session },
      body: "{}",
    });
    assert.equal(out.status, 200);
    assert.match(
      out.headers.get("set-cookie")!,
      /^__Host-cn_session=; .*Max-Age=0$/,
    );
    const revoked = await fetch(`${s.url}/auth/whoami`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(revoked.status, 401);

    // The client secret and the token are in no file the server rendered.
    const config = readFileSync(path.join(s.dataDir, "workerd.capnp"), "utf8");
    assert.equal(config.includes(gh.webSecret), false);
    assert.equal(config.includes(token!), false);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});
