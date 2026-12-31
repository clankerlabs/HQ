// The host's tools server (src/tools): this gateway as its sign-in (an OpenID Connect provider with one client) and
// the removal there of a person who lost their access here. The tools server is a double that answers the routes the
// gateway calls, and the browser goes through the real app worker.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { waitFor } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { listen } from "@clankerlabs/common/testing";
import { testServer, fakeGithub, appDir, SERVER_CLI } from "./helpers.ts";
import { toolsAdminEmail, toolsAdminPassword } from "../src/tools/admin.ts";

const PUBLIC = "https://api.clanker.test";
const APP = "https://app.clanker.test";
const TOOLS = "https://tools.clanker.test";
const SECRET = randomBytes(32).toString("hex");
const BROKER = "a-broker-secret-of-at-least-32-characters!";
const CLIENT = "tools.clanker.test";
const CALLBACK = `${TOOLS}/api/auth/callback/sso`;
const users = {
  ghp_octo: { login: "OctoCat", id: 1001 },
  ghp_hubot: { login: "hubot", id: 1002 },
};

let gh: Awaited<ReturnType<typeof fakeGithub>>,
  double: Awaited<ReturnType<typeof toolsDouble>>,
  srv: Awaited<ReturnType<typeof testServer>>,
  octo: string,
  hubot: string;

// The part of the tools server's API the gateway uses.
async function toolsDouble() {
  const state = {
    setup: true,
    sso: true,
    admin: null as Json,
    members: new Set(),
    admins: new Set(),
    down: false,
    calls: [] as Json[],
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const send = (status: number, data: unknown, headers = {}) => {
        res.writeHead(status, {
          "content-type": "application/json",
          ...headers,
        });
        res.end(JSON.stringify(data));
      };
      state.calls.push({
        route: `${req.method} ${req.url}`,
        origin: req.headers.origin,
        body,
      });
      if (state.down) return send(503, {});
      const route = `${req.method} ${req.url}`;
      if (route === "GET /api/auth/self-host/config")
        return send(200, { setup: state.setup, sso: state.sso });
      if (route === "POST /api/auth/self-host/setup") {
        state.admin = body;
        state.setup = false;
        return send(200, {});
      }
      if (route === "POST /api/auth/sign-in/email") {
        const ok =
          state.admin &&
          body.email === state.admin.email &&
          body.password === state.admin.password;
        return ok
          ? send(200, {}, { "set-cookie": "session=admin; Path=/; HttpOnly" })
          : send(401, {});
      }
      if (req.headers.cookie !== "session=admin") return send(401, {});
      if (route === "GET /api/auth/organization/list")
        return send(200, [{ id: "org_1" }]);
      if (
        route.startsWith(
          "GET /api/auth/organization/list-members?organizationId=org_1&",
        )
      )
        return send(200, {
          members: [...state.members]
            .filter((m) => !state.admins.has(m))
            .map((email) => ({
              id: `mem ${email}`,
              role: "member",
              user: { email },
            })),
        });
      if (route === "POST /api/auth/organization/update-member-role") {
        state.admins.add(body.memberId.slice(4));
        return send(200, {});
      }
      if (route === "POST /api/auth/organization/remove-member")
        return state.members.delete(body.memberIdOrEmail)
          ? send(200, {})
          : send(400, { code: "MEMBER_NOT_FOUND" });
      if (route === "POST /api/auth/sign-out") return send(200, {});
      send(404, {});
    });
  });
  await listen(server);
  return {
    state,
    address: `127.0.0.1:${(server.address()! as { port?: number }).port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

const settings = (address: string) => ({
  GATEWAY_TOOLS_ORIGIN: TOOLS,
  GATEWAY_TOOLS_ADDRESS: address,
});
const signIn = async (githubToken: string, agent?: string) =>
  (
    await (
      await fetch(`${srv.url}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: githubToken, agent }),
      })
    )
      .text()
      .then(JSON.parse)
  ).token;

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
};
const question = (challenge: string, over = {}) => ({
  response_type: "code",
  client_id: CLIENT,
  redirect_uri: CALLBACK,
  scope: "openid email profile",
  state: "st-1",
  nonce: "no-1",
  code_challenge: challenge,
  code_challenge_method: "S256",
  ...over,
});
const authorize = (token: string, q: Record<string, string>) =>
  fetch(`${srv.url}/sign-in/authorize`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(q),
  });
const exchange = (
  form: Record<string, string>,
  { basic = [CLIENT, SECRET] }: { basic?: string[] | null } = {},
) =>
  fetch(`${srv.url}/sign-in/token`, {
    method: "POST",
    headers: basic
      ? {
          authorization: `Basic ${btoa(basic.map(encodeURIComponent).join(":"))}`,
        }
      : {},
    body: new URLSearchParams({
      grant_type: "authorization_code",
      redirect_uri: CALLBACK,
      ...form,
    }),
  });
async function codeFor(token: string) {
  const { verifier, challenge } = pkce();
  const r = await authorize(token, question(challenge));
  assert.equal(r.status, 200, await r.clone().text());
  const to = new URL((await r.text().then(JSON.parse)).location);
  return { verifier, to, code: to.searchParams.get("code")! };
}
async function claimsFor(token: string) {
  const { code, verifier } = await codeFor(token);
  const r = await exchange({ code, code_verifier: verifier });
  assert.equal(r.status, 200, await r.clone().text());
  return claimsOf((await r.text().then(JSON.parse)).id_token);
}
// The ID token, checked with the published key alone, as the tools server does.
async function claimsOf(idToken: string) {
  const { keys } = await (await fetch(`${srv.url}/sign-in/jwks`))
    .text()
    .then(JSON.parse);
  const [h, c, sig] = idToken.split(".");
  const head = JSON.parse(Buffer.from(h, "base64url"));
  const jwk = keys.find((k: { kid: unknown }) => k.kid === head.kid);
  assert.equal(head.alg, "EdDSA");
  assert.ok(
    verify(
      null,
      Buffer.from(`${h}.${c}`),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(sig, "base64url"),
    ),
    "the published key verifies it",
  );
  return JSON.parse(Buffer.from(c, "base64url").toString());
}

before(async () => {
  gh = await fakeGithub({
    users,
    orgs: { acme: ["octocat", "hubot"] },
  });
  double = await toolsDouble();
  srv = await testServer({
    app: appDir(),
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat,hubot",
      GATEWAY_PUBLIC_ORIGIN: PUBLIC,
      GATEWAY_APP_ORIGIN: APP,
      ...settings(double.address),
    },
    secrets: { GATEWAY_BROKER_SECRET: BROKER, GATEWAY_TOOLS_SECRET: SECRET },
  });
  octo = await signIn("ghp_octo");
  hubot = await signIn("ghp_hubot");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await double?.close();
  await gh?.close();
});

test("the discovery document names the app's page, this gateway's endpoints and the one signing algorithm; the key it points at is public only", async () => {
  const doc = await (
    await fetch(`${srv.url}/sign-in/.well-known/openid-configuration`)
  )
    .text()
    .then(JSON.parse);
  assert.equal(doc.issuer, `${PUBLIC}/sign-in`);
  assert.equal(doc.authorization_endpoint, `${APP}/auth/tools`);
  assert.equal(doc.token_endpoint, `${PUBLIC}/sign-in/token`);
  assert.equal(doc.jwks_uri, `${PUBLIC}/sign-in/jwks`);
  assert.deepEqual(doc.id_token_signing_alg_values_supported, ["EdDSA"]);
  const { keys } = await (await fetch(`${srv.url}/sign-in/jwks`))
    .text()
    .then(JSON.parse);
  assert.equal(keys.length, 1);
  assert.deepEqual(
    Object.keys(keys[0]).sort(),
    ["alg", "crv", "kid", "kty", "use", "x"],
    "no private part",
  );
});

test("a sign-in: the code goes to the tools server's callback with the state, and becomes a signed ID token once", async () => {
  const { to, code, verifier } = await codeFor(octo);
  assert.equal(to.origin + to.pathname, CALLBACK);
  assert.equal(to.searchParams.get("state"), "st-1");
  assert.equal(to.searchParams.get("iss"), `${PUBLIC}/sign-in`);
  const r = await exchange({ code, code_verifier: verifier });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const claims = await claimsOf((await r.text().then(JSON.parse)).id_token);
  assert.equal(claims.iss, `${PUBLIC}/sign-in`);
  assert.equal(claims.aud, CLIENT);
  assert.equal(
    claims.sub,
    "1001-1",
    "the account number and the seat, never the login",
  );
  assert.equal(claims.email, "1001-1@api.clanker.test");
  assert.equal(claims.email_verified, true);
  assert.equal(claims.name, "octocat");
  assert.equal(claims.nonce, "no-1");
  assert.ok(claims.exp - claims.iat <= 300);
  assert.equal(
    (await exchange({ code, code_verifier: verifier })).status,
    400,
    "a code works once",
  );
  assert.equal(
    (await claimsFor(octo)).sub,
    "1001-1",
    "signing in again is the same member",
  );
});

test("what is refused: another client or address, no PKCE, an agent's token, nobody", async () => {
  const { challenge } = pkce();
  for (const [over, code] of [
    [{ client_id: "someone" }, "bad_client"],
    [{ redirect_uri: "https://evil.test/api/auth/callback/sso" }, "bad_client"],
    [{ code_challenge_method: "plain" }, "bad_request"],
    [{ code_challenge: "" }, "bad_request"],
    [{ response_type: "token" }, "bad_request"],
  ]) {
    const r = await authorize(octo, question(challenge, over));
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.equal((await r.text().then(JSON.parse)).code, code);
  }
  const agent = await authorize(
    await signIn("ghp_octo", "bot"),
    question(challenge),
  );
  assert.equal(agent.status, 403);
  assert.equal((await agent.text().then(JSON.parse)).code, "person_only");
  assert.equal(
    (
      await fetch(`${srv.url}/sign-in/authorize`, {
        method: "POST",
        body: "{}",
      })
    ).status,
    401,
  );
});

test("the exchange: the secret, the verifier, the address and the code itself must all be the ones of the sign-in", async () => {
  let c = await codeFor(octo);
  assert.equal(
    (
      await exchange(
        { code: c.code, code_verifier: c.verifier },
        { basic: [CLIENT, "wrong"] },
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await exchange(
        { code: c.code, code_verifier: c.verifier },
        { basic: null },
      )
    ).status,
    401,
  );
  // The secret in the form is the other way the protocol has.
  assert.equal(
    (
      await exchange(
        {
          code: c.code,
          code_verifier: c.verifier,
          client_id: CLIENT,
          client_secret: SECRET,
        },
        { basic: null },
      )
    ).status,
    200,
  );
  c = await codeFor(octo);
  assert.equal(
    (await exchange({ code: c.code, code_verifier: pkce().verifier })).status,
    400,
  );
  c = await codeFor(octo);
  assert.equal(
    (
      await exchange({
        code: c.code,
        code_verifier: c.verifier,
        redirect_uri: `${TOOLS}/other`,
      })
    ).status,
    400,
  );
  // A code whose carried details were replaced: the ticket is bound to their digest.
  c = await codeFor(octo);
  const mine = pkce();
  const forged = `${c.code!.split(".")[0]}.${Buffer.from(JSON.stringify({ challenge: mine.challenge, nonce: "no-1" })).toString("base64url")}`;
  assert.equal(
    (await exchange({ code: forged, code_verifier: mine.verifier })).status,
    400,
  );
  for (const code of ["", "x", "x.y", "."])
    assert.equal(
      (await exchange({ code, code_verifier: "v" })).status,
      400,
      code,
    );
});

test("the browser's way: the app's page signs the person in when it must, then sends them on with a code", async () => {
  const { challenge, verifier } = pkce();
  const page = `${srv.appUrl}/auth/tools?${new URLSearchParams(question(challenge))}`;
  const out = await fetch(page, { redirect: "manual" });
  assert.equal(out.status, 302);
  const login = new URL(out.headers.get("location")!, APP);
  assert.equal(login.pathname, "/login");
  assert.ok(
    login.searchParams.get("next")!.startsWith("/auth/tools?"),
    "and comes back here afterwards",
  );
  const cookie = `__Host-cn_session=${octo}`;
  const signedIn = await fetch(page, {
    redirect: "manual",
    headers: { cookie },
  });
  assert.equal(signedIn.status, 302, await signedIn.clone().text());
  const to = new URL(signedIn.headers.get("location")!);
  assert.equal(to.origin, TOOLS);
  assert.equal(
    (
      await exchange({
        code: to.searchParams.get("code")!,
        code_verifier: verifier,
      })
    ).status,
    200,
  );
  const refused = await fetch(
    `${srv.appUrl}/auth/tools?client_id=evil&redirect_uri=https://evil.test/`,
    { redirect: "manual", headers: { cookie } },
  );
  assert.equal(refused.status, 400);
});

test("the secret is never in the rendered config, and only the one private address is reachable beside the public network", () => {
  const cfg = readFileSync(path.join(srv.dataDir, "workerd.capnp"), "utf8");
  assert.ok(!cfg.includes(SECRET));
  assert.ok(
    cfg.includes(
      '(name = "GATEWAY_TOOLS_SECRET", fromEnvironment = "GATEWAY_TOOLS_SECRET")',
    ),
  );
  assert.ok(
    cfg.includes(
      `(name = "tools", external = (address = "${double.address}", http = ()))`,
    ),
  );
});

test("tools-setup makes the administrator once, with a password nobody is shown, and refuses a server without this sign-in", async () => {
  const run = () =>
    new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(process.execPath, [SERVER_CLI, "tools-setup"], {
        env: {
          PATH: process.env.PATH,
          ...settings(double.address),
          GATEWAY_PUBLIC_ORIGIN: PUBLIC,
          GATEWAY_TOOLS_SECRET: SECRET,
          GATEWAY_TOOLS_ORGANIZATION: "Acme",
        },
      });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (text += d));
      child.on("exit", (code) => resolve({ code, text: text.trim() }));
    });
  double.state.sso = false;
  const without = await run();
  assert.equal(without.code, 1);
  assert.match(without.text, /without this gateway as its sign-in/);
  double.state.sso = true;
  assert.deepEqual(await run(), { code: 0, text: "created" });
  const admin = double.state.admin;
  assert.equal(admin!.email, toolsAdminEmail(PUBLIC));
  assert.equal(admin!.organizationName, "Acme");
  assert.equal(admin!.password, await toolsAdminPassword(SECRET));
  assert.ok(!admin!.password.includes(SECRET));
  assert.deepEqual(await run(), { code: 0, text: "ready" });
  assert.equal(
    spawnSync(process.execPath, [SERVER_CLI, "tools-setup"], {
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    }).status,
    2,
  );
});

test("a person who lost their access is removed there, kept trying while the server is down, and comes back as a new member; the others stay", async () => {
  double.state.setup = false;
  double.state.admin = {
    email: toolsAdminEmail(PUBLIC),
    password: await toolsAdminPassword(SECRET),
  };
  const mail = async (token: string) => (await claimsFor(token)).email;
  const [octoMail, hubotMail] = [await mail(octo), await mail(hubot)];
  double.state.members = new Set([octoMail, hubotMail]);
  await srv.stop();
  const start = (
    usersList: string,
    { managers = "octocat", every = "300" } = {},
  ) =>
    testServer({
      dataDir: srv.dataDir,
      github: {
        GATEWAY_GITHUB_API: gh.url,
        GATEWAY_GITHUB_URL: gh.url,
        GATEWAY_GITHUB_USERS: usersList,
        GATEWAY_DEFAULT_MANAGERS: managers,
        GATEWAY_PUBLIC_ORIGIN: PUBLIC,
        GATEWAY_APP_ORIGIN: APP,
        ...settings(double.address),
      },
      secrets: { GATEWAY_BROKER_SECRET: BROKER, GATEWAY_TOOLS_SECRET: SECRET },
      tunables: { GATEWAY_TOOLS_CHECK_MS: every },
    });
  // With the short interval everyone is asked about soon after they next go in.
  srv = await start("octocat,hubot");
  await mail(octo);
  await mail(hubot);
  await waitFor(() => double.state.admins.size > 0);
  // One more round of the check, in which nothing is left to do.
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(
    double.state.members.size,
    2,
    "nobody who still has access is touched",
  );
  assert.deepEqual(
    [...double.state.admins],
    [octoMail],
    "the gateway's manager is made an admin there, and nobody else",
  );
  assert.equal(
    double.state.calls.filter((c) => c.route.endsWith("update-member-role"))
      .length,
    1,
    "once",
  );
  await srv.stop();
  double.state.down = true;
  const mark = double.state.calls.length;
  srv = await start("octocat");
  await waitFor(() => double.state.calls.slice(mark).length >= 2);
  assert.equal(double.state.members.size, 2);
  double.state.down = false;
  await waitFor(() => !double.state.members.has(hubotMail));
  assert.deepEqual([...double.state.members], [octoMail]);
  assert.ok(
    double.state.calls
      .filter((c) => c.route.startsWith("POST"))
      .every((c) => c.origin === TOOLS),
    "every write names the server's own origin",
  );
  // The gateway writes its line once the server has answered, so a moment after the member is gone.
  await waitFor(() => srv.log.includes('"tools":"removed","login":"hubot"'));
  await srv.stop();
  srv = await start("octocat,hubot");
  hubot = await signIn("ghp_hubot");
  const again = await claimsFor(hubot);
  assert.equal(
    again.sub,
    "1002-2",
    "a new seat: nothing of the old member is theirs",
  );
  // Named a manager later: one as soon as the gateway has started with the new list, with nothing to connect again.
  double.state.members.add(again.email);
  await srv.stop();
  srv = await start("octocat,hubot", {
    managers: "octocat,hubot",
    every: "3600000",
  });
  await waitFor(() => double.state.admins.has(again.email));
});

test("a host without a tools server has none of these routes", async () => {
  const bare = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_PUBLIC_ORIGIN: PUBLIC,
    },
  });
  try {
    for (const p of [".well-known/openid-configuration", "jwks"])
      assert.equal((await fetch(`${bare.url}/sign-in/${p}`)).status, 404);
  } finally {
    await bare.stop();
    bare.cleanup();
  }
});
