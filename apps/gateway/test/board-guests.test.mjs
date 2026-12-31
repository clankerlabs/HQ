// A board shared by two teams, with guests (GATEWAY_BOARD_GUESTS, src/board/guests.ts, src/board/guest-gate.ts).
//
// A guest is a GitHub login that none of the gateway's gates admits and that the operator named for ONE
// board. This is a security boundary, so what is checked here is what a guest can NOT do: every route
// group of the server is enumerated from its own route table and each forbidden one is a case that must
// answer 403 `guest_scope`. The rest checks the other side of the line: a person the gates admit is never a
// guest, a login nobody named is refused exactly as before, a guest holds no pod cookie, and taking a login
// out of the setting ends its access with the next request. Real workerd, a fake GitHub with an App.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { fakeGithub, testServer, sleep } from "./helpers.mjs";
import { gateProblem, parseBoardGuests } from "../src/shared/gate.ts";
import * as settings from "../src/server/settings.ts";
import {
  GUEST_ROUTES,
  GUEST_SCOPE,
  guestAccess,
  guestDecision,
} from "../src/board/guests.ts";
import { mintPodCookie } from "../src/auth/pod-gate.ts";

const BROKER = "a-broker-secret-of-at-least-32-characters!";
const keys = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
// octo, hubot and mona are in the acme organisation (the gateway's gate). ghost, Zed and stranger are not: ghost and
// Zed (a login with a capital) are named guests, stranger is nobody's.
const USERS = {
  ghp_octo: { login: "octo", id: 3001 },
  ghp_hubot: { login: "hubot", id: 3002 },
  ghp_mona: { login: "mona", id: 3003 },
  ghp_ghost: { login: "ghost", id: 3004 },
  ghp_zed: { login: "Zed", id: 3005 },
  ghp_stranger: { login: "stranger", id: 3006 },
};
const GUESTS = "shared=ghost,zed,octo;lounge=ZED";

const call = async (url, token, method, p, body, headers = {}) => {
  const r = await fetch(url + p, {
    method,
    redirect: "manual",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, data, text, headers: r.headers };
};
/** The stable code of an answer, whichever of the server's error shapes it is in. */
const codeOf = (r) => r.data?.code ?? r.data?.error?.code ?? null;
const signIn = (url, login, agent) =>
  call(url, null, "POST", "/auth/token", {
    github_token: `ghp_${login}`,
    ...(agent ? { agent } : {}),
  });
const tokenOf = async (url, login, agent) => {
  const r = await signIn(url, login, agent);
  assert.equal(r.status, 201, `${login} signs in: ${r.text}`);
  return r.data.token;
};
/** A raw request: the path exactly as written (a client library would tidy dot segments away). */
const raw = (base, method, path, token) =>
  new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        method,
        path,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, data, text });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

/**
 * A gateway whose gate is the acme organisation and whose App can ask for it. `restart` runs the same data again
 * under another setting (the operator's change reaches the gateway when it starts).
 */
async function gateway({
  orgs = { acme: ["octo", "hubot", "mona"] },
  teams = {},
  guests = GUESTS,
  github = {},
  extra = {},
} = {}) {
  const { privateKey, publicKey } = keys();
  const APP = {
    id: 6000 + Math.floor(Math.random() * 1000),
    publicKey,
    installations: {},
    orgInstallations: { acme: 7 },
    permissions: {},
    teams,
  };
  const gh = await fakeGithub({ users: USERS, orgs, app: APP });
  const settings = (g) => ({
    GATEWAY_GITHUB_API: gh.url,
    GATEWAY_GITHUB_URL: gh.url,
    GATEWAY_GITHUB_ORG: "acme",
    GATEWAY_GITHUB_APP_ID: String(APP.id),
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    GATEWAY_ACCESS_RECHECK_S: "10",
    GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
    GATEWAY_POD_ZONE: "clanker.test",
    ...(g ? { GATEWAY_BOARD_GUESTS: g } : {}),
    ...github,
  });
  const secrets = {
    GATEWAY_GITHUB_APP_KEY: privateKey,
    GATEWAY_BROKER_SECRET: BROKER,
    GATEWAY_GITHUB_CLIENT_SECRET: gh.webSecret,
    ...extra,
  };
  let s = await testServer({ github: settings(guests), secrets });
  const g = {
    gh,
    APP,
    orgs,
    get s() {
      return s;
    },
    get url() {
      return s.url;
    },
    async restart(nextGuests, more = {}) {
      await s.stop();
      s = await testServer({
        github: { ...settings(nextGuests), ...more },
        secrets,
        dataDir: s.dataDir,
      });
      return s.url;
    },
    async stop() {
      await s.stop();
      s.cleanup();
      await gh.close();
    },
  };
  return g;
}

/** The three boards a test needs, made by a member (octo): shared, lounge, other. */
async function makeBoards(url, member, names = ["shared", "lounge", "other"]) {
  for (const name of names)
    assert.equal(
      (await call(url, member, "POST", "/b", { name })).status,
      201,
      name,
    );
}

describe("the setting", () => {
  test("every entry is checked before the server starts: a bad one is named and none is dropped", () => {
    const base = { GATEWAY_GITHUB_ORG: "acme" };
    const problem = (v, github = base, auth) =>
      settings.admissionProblem({
        github: {
          ...github,
          ...(v === undefined ? {} : { GATEWAY_BOARD_GUESTS: v }),
        },
        auth,
      });
    assert.equal(problem("shared=octo"), null);
    assert.equal(problem("shared=octo,Hubot;lounge=zed"), null);
    assert.equal(
      problem("shared=octo,hubot,lounge=zed"),
      null,
      "a `board=` after a comma starts the next board",
    );
    assert.equal(problem(undefined), null, "no setting, no guests");
    assert.match(
      problem("shared"),
      /GATEWAY_BOARD_GUESTS entry "shared" is not board=login/,
    );
    assert.match(problem("Shared=octo"), /"Shared" is not a board name/);
    assert.match(problem("shared=oc to"), /"oc to" is not a GitHub login/);
    assert.match(problem("shared=-octo"), /"-octo" is not a GitHub login/);
    assert.match(problem("shared="), /names no login for the board shared/);
    assert.match(
      problem("shared=octo;bad board=hubot"),
      /"bad board" is not a board name/,
      "one good entry beside a bad one is still an error",
    );
    const many = problem("a=ok;B=bad;c=;d=x y");
    for (const named of [
      '"B" is not a board name',
      "names no login for the board c",
      '"x y" is not a GitHub login',
    ])
      assert.ok(many.includes(named), `${named} is named in: ${many}`);
    assert.match(
      problem("lounge=zed", {}),
      /no admission gate is set/,
      "a guest list does not sign anybody in by itself",
    );
    assert.match(problem("shared=octo", base, "open"), /needs GitHub sign-in/);
    assert.equal(
      settings.authMode({ github: { GATEWAY_BOARD_GUESTS: "shared=octo" } }),
      "github",
      "naming guests turns sign-in on, never leaves a board open",
    );
    assert.equal(
      gateProblem({
        GATEWAY_GITHUB_USERS: "octocat",
        GATEWAY_BOARD_GUESTS: "shared=ghost",
      }),
      null,
    );
    assert.ok(
      settings.GITHUB_SETTINGS.includes("GATEWAY_BOARD_GUESTS"),
      "the server hands the setting to its worker",
    );
  });

  test("logins are lower-cased, repeats are one, and a board may name several", () => {
    const { boards, problems } = parseBoardGuests(
      "shared=Octo, octo,HUBOT;lounge=zed; shared=mona",
    );
    assert.deepEqual(problems, []);
    assert.deepEqual(boards.get("shared"), ["octo", "hubot", "mona"]);
    assert.deepEqual(boards.get("lounge"), ["zed"]);
    assert.deepEqual(parseBoardGuests("").boards.size, 0);
  });
});

describe("the route table", () => {
  test("every route group has a declared guest decision, and an undeclared path is refused", () => {
    const d = guestDecision("GET", "/something/new");
    assert.equal(d.declared, false, "nothing declares it");
    assert.equal(d.decision, "refused", "so a guest does not reach it");
    const env = { GATEWAY_BOARD_GUESTS: GUESTS };
    const a = guestAccess(env, "ghost", "GET", "/something/new");
    assert.equal(a.ok, false);
    assert.equal(a.code, GUEST_SCOPE);
    // The groups that carry a person's authority are refused by name, not by omission.
    const decided = Object.fromEntries(
      GUEST_ROUTES.map((r) => [r.group, r.decision]),
    );
    for (const group of [
      "token-management",
      "pod-gate",
      "broker",
      "connect",
      "tools-sign-in",
      "hooks",
      "frontend-sessions",
      "board-create",
      "board-frontends",
      "workspace",
      "workspace-hooks",
      "integrations",
      "workspace-integrations",
      "workspace-overview",
      "workspace-work",
      "workspace-reviews",
      "workspace-socket",
    ]) {
      assert.equal(decided[group], "refused", group);
    }
    for (const group of ["board", "board-list"])
      assert.equal(decided[group], "board", group);
    assert.equal(decided["self-service"], "self");
    for (const r of GUEST_ROUTES)
      assert.ok(
        ["refused", "public", "self", "board"].includes(r.decision),
        `${r.group} has a known decision`,
      );
  });

  test("the server's own route list: every route is declared, and a guest's token gets exactly the declared answer on each", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo);
      const ghost = await tokenOf(url, "ghost");
      const routes = (await call(url, octo, "GET", "/")).data.routes;
      assert.ok(routes.length > 30, "the member reads the route list");
      // `METHOD /path ...` as the list writes it, with a value for each `:param`.
      const sample = {
        ":board": "shared",
        ":ws": "shared",
        ":name": "demo",
        ":id": "t0123456789ab",
        ":slug": "flow",
        ":secret": "s",
        ":origin": "x",
      };
      const asked = routes.map((line) => {
        const m = /^(\*|GET|POST|PUT|PATCH|DELETE)\s+(\S+)/.exec(line);
        assert.ok(m, `a route line starts with a method and a path: ${line}`);
        let p = m[2].split("?")[0].replace(/\/\.\.\.$/, "/me");
        p = p.replace(/:[a-z]+/g, (x) => sample[x] ?? "x");
        return { line, method: m[1] === "*" ? "GET" : m[1], path: p };
      });
      // Routes that are not in the list (the web sign-in, the probes) and a path nobody declared.
      const extra = [
        ["GET", "/healthz"],
        ["GET", "/help"],
        ["POST", "/auth/session"],
        ["POST", "/auth/sign-in/social"],
        ["GET", "/auth/callback/github"],
        ["GET", "/auth/pod/callback"],
        ["GET", "/auth/pod/logout"],
        ["POST", "/b"],
        ["DELETE", "/b"],
        ["GET", "/x/frontend-sessions"],
        ["GET", "/connect/acme-tools/client.json"],
        ["GET", "/sign-in/jwks"],
        ["POST", "/sign-in/authorize"],
        ["GET", "/w/shared/ws"],
        ["GET", "/nothing/declares/this"],
      ].map(([method, path]) => ({ line: `${method} ${path}`, method, path }));
      const groups = new Set();
      for (const r of [...asked, ...extra]) {
        const d = guestDecision(r.method, r.path);
        if (r.path !== "/nothing/declares/this")
          assert.equal(
            d.declared,
            true,
            `${r.line} has a declared guest decision (add its group to GUEST_ROUTES)`,
          );
        groups.add(d.group);
        // Signing out ends the token it is sent with: a fresh one for that route.
        const token =
          r.path === "/auth/logout" ? await tokenOf(url, "ghost") : ghost;
        const res = await call(
          url,
          token,
          r.method,
          r.path,
          r.method === "GET" || r.method === "DELETE" ? undefined : {},
        );
        if (d.decision === "refused") {
          assert.equal(res.status, 403, `${r.line}: ${res.text}`);
          assert.equal(
            codeOf(res),
            GUEST_SCOPE,
            `${r.line} answers guest_scope: ${res.text}`,
          );
        } else {
          assert.ok(
            !(res.status === 403 && codeOf(res) === GUEST_SCOPE),
            `${r.line} is declared open to a guest (${d.group}) and was refused: ${res.text}`,
          );
        }
      }
      for (const entry of GUEST_ROUTES)
        assert.ok(
          groups.has(entry.group),
          `the group ${entry.group} is exercised by a route of the table`,
        );
    } finally {
      await g.stop();
    }
  });
});

describe("a guest", () => {
  test("signs in on every path that asks the gates, as a guest; a member is never one; a stranger is refused as before", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      // The token exchange.
      const ghost = await signIn(url, "ghost");
      assert.equal(ghost.status, 201, ghost.text);
      assert.equal(ghost.data.guest, true, "the token says it is a guest's");
      assert.equal(ghost.data.login, "ghost");
      assert.equal(
        ghost.headers.get("set-cookie"),
        null,
        "no pod cookie, no session cookie",
      );
      // Case does not matter: GitHub says "Zed", the setting says "zed" and "ZED".
      const zed = await signIn(url, "zed");
      assert.equal(zed.status, 201);
      assert.equal(zed.data.guest, true);
      assert.equal(zed.data.login, "zed");
      // The people the gates admit are members, listed or not.
      const hubot = await signIn(url, "hubot");
      assert.equal(hubot.status, 201);
      assert.equal(hubot.data.guest, undefined);
      const octo = await signIn(url, "octo");
      assert.equal(octo.status, 201);
      assert.equal(
        octo.data.guest,
        undefined,
        "octo is in acme and is also listed: no downgrade",
      );
      // Nobody named: refused exactly as without the setting.
      const stranger = await signIn(url, "stranger");
      assert.equal(stranger.status, 403);
      assert.equal(stranger.data.code, "not_in_org");
      assert.match(
        stranger.data.detail,
        /not an active member of the acme organization/,
      );

      // What the token says about itself: a guest, and only the boards it is a guest of.
      const who = await call(url, ghost.data.token, "GET", "/auth/whoami");
      assert.equal(who.status, 200);
      assert.equal(who.data.guest, true);
      assert.deepEqual(who.data.boards, ["shared"]);
      assert.deepEqual(
        (await call(url, zed.data.token, "GET", "/auth/whoami")).data.boards,
        ["shared", "lounge"],
      );
      assert.equal(
        (await call(url, hubot.data.token, "GET", "/auth/whoami")).data.guest,
        undefined,
      );

      // The device flow (the CLI and the app's sign-in screen) ends the same way.
      const dev = await call(url, null, "POST", "/auth/device");
      assert.equal(dev.status, 200, dev.text);
      g.gh.approve(dev.data.user_code, "ghp_ghost");
      let done;
      for (let i = 0; i < 40 && !done; i++) {
        const t = await call(url, null, "POST", "/auth/device/token", {
          device_code: dev.data.device_code,
          agent: "phone",
        });
        if (t.status === 201) done = t;
        else await sleep(60);
      }
      assert.ok(done, "the device flow completes");
      assert.equal(done.data.guest, true);
      assert.equal(done.data.agent, "ghost.phone");
      const strangerDev = await call(url, null, "POST", "/auth/device");
      g.gh.approve(strangerDev.data.user_code, "ghp_stranger");
      let refused;
      for (let i = 0; i < 40 && !refused; i++) {
        const t = await call(url, null, "POST", "/auth/device/token", {
          device_code: strangerDev.data.device_code,
        });
        if (t.status !== 202) refused = t;
        else await sleep(60);
      }
      assert.equal(
        refused.status,
        403,
        "the device flow refuses a stranger as the exchange does",
      );
    } finally {
      await g.stop();
    }
  });

  test("the web sign-in (Better Auth's redirect flow) admits a guest and refuses a stranger", async () => {
    const APP_ORIGIN = "https://app.clanker.test";
    const g = await gateway({ github: { GATEWAY_APP_ORIGIN: APP_ORIGIN } });
    try {
      const web = async (githubToken) => {
        const jar = new Map();
        const take = (res) => {
          for (const c of res.headers.getSetCookie()) {
            const [name, ...v] = c.split(";")[0].split("=");
            jar.set(name, v.join("="));
          }
        };
        const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
        const started = await fetch(`${g.url}/auth/sign-in/social`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: APP_ORIGIN },
          body: JSON.stringify({
            provider: "github",
            callbackURL: "/auth/finish?next=%2F",
            errorCallbackURL: "/login",
            disableRedirect: true,
          }),
        });
        take(started);
        const state = new URL((await started.json()).url).searchParams.get(
          "state",
        );
        const back = await fetch(
          `${g.url}/auth/callback/github?${new URLSearchParams({ code: g.gh.issueCode(githubToken), state })}`,
          { redirect: "manual", headers: { cookie: cookie() } },
        );
        take(back);
        const exchanged = await fetch(`${g.url}/auth/session`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: cookie() },
          body: "{}",
        });
        return { exchanged, data: await exchanged.json().catch(() => null) };
      };
      const guest = await web("ghp_ghost");
      assert.equal(guest.exchanged.status, 201, JSON.stringify(guest.data));
      assert.equal(guest.data.guest, true);
      assert.equal(guest.exchanged.headers.get("set-cookie"), null);
      assert.equal(
        (await call(g.url, guest.data.token, "GET", "/w/shared")).status,
        403,
        "the web sign-in's token is scoped like any guest's",
      );
      const member = await web("ghp_hubot");
      assert.equal(member.exchanged.status, 201, JSON.stringify(member.data));
      assert.equal(member.data.guest, undefined);
      const stranger = await web("ghp_stranger");
      assert.notEqual(
        stranger.exchanged.status,
        201,
        "a stranger gets no token by the web either",
      );
    } finally {
      await g.stop();
    }
  });

  test("a gate that could not be asked never makes a guest of a member", async () => {
    const g = await gateway();
    try {
      g.gh.state.membershipsDown = true;
      const octo = await signIn(g.url, "octo");
      assert.notEqual(
        octo.status,
        201,
        "GitHub could not say whether octo is in acme: no token at all, and no guest token either",
      );
      assert.equal(octo.data.code, "not_in_org");
      g.gh.state.membershipsDown = false;
      assert.equal((await signIn(g.url, "octo")).data.guest, undefined);
    } finally {
      await g.stop();
    }
  });

  test("reads and posts on the shared board, as the board's own grants let a member; the list shows its boards only", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo, ["shared", "lounge", "other", "plain"]);
      const ghost = await tokenOf(url, "ghost");
      const zed = await tokenOf(url, "zed");
      assert.equal(
        (
          await call(url, octo, "POST", "/b/shared/messages", {
            channel: "dev",
            text: "from the acme side",
          })
        ).status,
        201,
      );

      const read = await call(
        url,
        ghost,
        "GET",
        "/b/shared/messages?channel=dev",
      );
      assert.equal(read.status, 200, read.text);
      assert.deepEqual(
        read.data.messages.map((m) => m.text),
        ["from the acme side"],
      );
      const post = await call(url, ghost, "POST", "/b/shared/messages", {
        channel: "dev",
        text: "from the other team",
      });
      assert.equal(post.status, 201, post.text);
      assert.equal(
        (
          await call(url, octo, "GET", "/b/shared/messages?channel=dev")
        ).data.messages.at(-1).text,
        "from the other team",
        "the members see what the guest posted",
      );
      assert.equal((await call(url, ghost, "GET", "/b/shared/me")).status, 200);
      // What a guest may DO is the board's own grants: the default lets a member read and post, and manage nothing.
      assert.equal(
        (await call(url, ghost, "GET", "/b/shared/grants")).status,
        403,
        "managing the board stays its creator's",
      );
      assert.equal(
        (await call(url, octo, "GET", "/b/shared/grants")).status,
        200,
      );
      // The board protocol's own discovery answers a stranger too: no token needed, and none is a guest's concern.
      assert.equal((await call(url, null, "GET", "/b/shared")).status, 200);

      // The list: a guest sees the boards they are a guest of, and no others (not even by name).
      const names = async (token) =>
        (await call(url, token, "GET", "/b")).data.boards
          .map((b) => b.name)
          .sort();
      assert.deepEqual(await names(ghost), ["shared"]);
      assert.deepEqual(await names(zed), ["lounge", "shared"]);
      assert.deepEqual(await names(octo), [
        "lounge",
        "other",
        "plain",
        "shared",
      ]);

      // Every other board is closed to them.
      for (const board of ["other", "plain", "lounge"]) {
        const r = await call(
          url,
          ghost,
          "GET",
          `/b/${board}/messages?channel=dev`,
        );
        assert.equal(r.status, 403, board);
        assert.equal(codeOf(r), GUEST_SCOPE, board);
      }
      assert.equal(
        (await call(url, zed, "GET", "/b/lounge/me")).status,
        200,
        "zed is a guest of two boards",
      );
      assert.equal(
        codeOf(await call(url, zed, "GET", "/b/other/me")),
        GUEST_SCOPE,
      );
      assert.equal(
        codeOf(await call(url, ghost, "GET", "/b/nowhere/me")),
        GUEST_SCOPE,
        "a board nobody invited them to is out of reach even before it exists",
      );
      // They make no board, not even one nobody has made.
      const made = await call(url, ghost, "POST", "/b", { name: "mine" });
      assert.equal(made.status, 403);
      assert.equal(codeOf(made), GUEST_SCOPE);
      assert.equal(
        (await call(url, octo, "GET", "/b/mine/me")).status,
        404,
        "and it was not made",
      );
    } finally {
      await g.stop();
    }
  });

  test("a guest's agent token is scoped the same way", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo);
      const bot = await signIn(url, "ghost", "bot");
      assert.equal(bot.status, 201);
      assert.equal(bot.data.agent, "ghost.bot");
      assert.equal(bot.data.guest, true);
      const post = await call(
        url,
        bot.data.token,
        "POST",
        "/b/shared/messages",
        { channel: "dev", text: "from a guest's agent" },
      );
      assert.equal(post.status, 201, post.text);
      assert.equal(
        codeOf(await call(url, bot.data.token, "GET", "/b/other/messages")),
        GUEST_SCOPE,
      );
      assert.equal(
        codeOf(await call(url, bot.data.token, "GET", "/w/shared")),
        GUEST_SCOPE,
      );
      assert.equal(
        codeOf(
          await call(url, bot.data.token, "POST", "/auth/pod-ticket", {
            host: "dev-ghost.clanker.test",
          }),
        ),
        GUEST_SCOPE,
      );
      assert.equal(
        codeOf(
          await call(url, bot.data.token, "POST", "/auth/agent-token", {
            agent: "again",
          }),
        ),
        GUEST_SCOPE,
      );
      assert.equal(
        (await call(url, bot.data.token, "GET", "/auth/whoami")).data.agent,
        "ghost.bot",
      );
      // The person's own token mints no agent token either (it would be a member's): the sign-in is the way to one.
      const person = await tokenOf(url, "ghost");
      assert.equal(
        codeOf(
          await call(url, person, "POST", "/auth/agent-token", { agent: "x" }),
        ),
        GUEST_SCOPE,
      );
      assert.equal(
        codeOf(await call(url, person, "GET", "/auth/tokens")),
        GUEST_SCOPE,
      );
      assert.equal(
        codeOf(await call(url, person, "DELETE", "/auth/tokens")),
        GUEST_SCOPE,
        "a guest ends no tokens, its own agents' included",
      );
    } finally {
      await g.stop();
    }
  });

  test("raw spellings of a path do not step out of the board: dot segments, doubled slashes, escapes, capitals", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo);
      const ghost = await tokenOf(url, "ghost");
      for (const path of [
        "/b/shared/../other/me",
        "/b/shared/%2e%2e/other/me",
        "/b/shared/%2E%2E/other/me",
        "//b/other/me",
        "/b//other/me",
        "/b/other//me",
        "/b/other/me/",
        "/b/Other/me",
        "/B/other/me",
        "/b/shared/x/frontends",
        "/b/shared//x//frontends",
        "/b/shared/x/frontends/ticket",
        "/b/shared/%78/frontends",
        "/b/shared/X/Frontends",
        "/b/shared/x/frontends/session",
        "/w/shared",
        "//w/shared",
        "/w//shared",
        "/W/shared",
        "/auth//pod-ticket",
        "/.cn/auth/callback",
      ]) {
        const r = await raw(
          url,
          path.includes("ticket") || path.includes("session") ? "POST" : "GET",
          path,
          ghost,
        );
        assert.ok(
          r.status === 403 || r.status === 404,
          `${path}: ${r.status} ${r.text}`,
        );
        assert.ok(!/from the acme/.test(r.text), `${path} leaked nothing`);
        if (r.status === 403) assert.equal(codeOf(r), GUEST_SCOPE, path);
      }
      // The same raw spellings of the allowed board answer the board, as the board's own router sees them.
      for (const path of [
        "/b/shared/me",
        "/b//shared/me",
        "/b/shared//me",
        "//b/shared/me",
        "/b/shared/me/",
      ]) {
        assert.equal((await raw(url, "GET", path, ghost)).status, 200, path);
      }
    } finally {
      await g.stop();
    }
  });

  test("holds no pod: no ticket, no cookie, and a cookie signed for them admits nothing", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      const ghost = await tokenOf(url, "ghost");
      const octo = await tokenOf(url, "octo");
      const host = "dev-ghost.clanker.test";
      const refused = await call(url, ghost, "POST", "/auth/pod-ticket", {
        host,
      });
      assert.equal(refused.status, 403);
      assert.equal(codeOf(refused), GUEST_SCOPE);
      assert.equal(refused.headers.get("set-cookie"), null);
      // A member gets a ticket from the same call, so the refusal is the guest's and not the route's.
      assert.equal(
        (
          await call(url, octo, "POST", "/auth/pod-ticket", {
            host: "dev-octo.clanker.test",
            bind: "0".repeat(64),
          })
        ).status,
        201,
      );
      // The callback on a pod host takes a ticket nobody could mint for a guest: there is none to spend.
      const cb = await fetch(
        `${url}/.cn/auth/callback?ticket=cpt_${"A".repeat(43)}`,
        { redirect: "manual", headers: { "x-forwarded-host": host } },
      );
      assert.equal(cb.status, 403);
      assert.equal(cb.headers.get("set-cookie"), null);
      // Even a cookie signed with the real key for the guest's id (as a pod host could be handed one) is not let through:
      // the person's stored answer is "refused by the gates", and the gate re-asked says the same.
      const forged = await mintPodCookie(
        { GATEWAY_BROKER_SECRET: BROKER },
        host,
        { login: "ghost", github_id: 3004, exp: Date.now() + 60_000 },
      );
      const verify = (cookie, h) =>
        fetch(`${url}/auth/verify`, {
          redirect: "manual",
          headers: {
            "x-forwarded-host": h,
            "x-forwarded-uri": "/",
            cookie: `__Host-cn_pod=${cookie}`,
          },
        });
      const v = await verify(forged, host);
      assert.equal(
        v.status,
        302,
        "sent to sign in: the pod gate admits a member only",
      );
      assert.equal(v.headers.get("x-forwarded-user"), null);
      const member = await mintPodCookie(
        { GATEWAY_BROKER_SECRET: BROKER },
        "dev-octo.clanker.test",
        { login: "octo", github_id: 3001, exp: Date.now() + 60_000 },
      );
      assert.equal(
        (await verify(member, "dev-octo.clanker.test")).status,
        200,
        "the same gate lets a member through",
      );
      // The broker is a pod's: a capability for a guest's id gets no credential and no agent token.
      const { brokerCapability } = await import("../src/broker/capability.ts");
      const subject = "github:3004";
      const repos = "acme/hello";
      const cap = await brokerCapability(BROKER, subject, [repos], 0);
      const viaBroker = await fetch(`${url}/broker/agent-token?name=pod`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cap}`,
          "x-factory-subject": subject,
          "x-factory-repos": repos,
        },
      });
      assert.equal(viaBroker.status, 403);
      assert.match(await viaBroker.text(), /guest_scope/);
    } finally {
      await g.stop();
    }
  });

  test("a board tied to a team: a guest invited to it is in, and a team board they were not invited to is out", async () => {
    const teams = { "acme/platform": ["octo"] };
    const g = await gateway({
      teams,
      github: {
        GATEWAY_BOARD_TEAMS: "shared=acme/platform,platform=acme/platform",
      },
    });
    try {
      const { url } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo, ["shared", "platform"]);
      const ghost = await tokenOf(url, "ghost");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (await call(url, ghost, "GET", "/b/shared/me")).status,
        200,
        "the invitation is the guest's admission to that board; the team rule is for the gateway's own people",
      );
      assert.equal(
        codeOf(await call(url, ghost, "GET", "/b/platform/me")),
        GUEST_SCOPE,
        "a team board they were not invited to is not theirs, and is not named as a team's",
      );
      assert.deepEqual(
        (await call(url, ghost, "GET", "/b")).data.boards.map((b) => b.name),
        ["shared"],
      );
      // The team still closes its board to a member who is not in it: the guest list adds nobody to the team.
      assert.equal(
        codeOf(await call(url, mona, "GET", "/b/shared/me")),
        "not_in_team",
      );
    } finally {
      await g.stop();
    }
  });

  test("hooks: a guest makes none, and posts into none; a hook its maker made as a member ends when the maker is only a guest", async () => {
    const g = await gateway();
    try {
      const { url, orgs } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo, ["shared"]);
      const ghost = await tokenOf(url, "ghost");
      const made = await call(url, octo, "POST", "/w/shared/hooks", {
        channel: "dev",
        name: "ci",
      });
      assert.equal(made.status, 201, made.text);
      const hookPath = new URL(made.data.url).pathname;
      const post = (token) =>
        call(url, token, "POST", hookPath, { text: "build green" });
      assert.equal(
        (await post()).status,
        201,
        "the hook posts while its maker is a member",
      );
      // Creating one: the workspace routes are a member's.
      const mk = await call(url, ghost, "POST", "/w/shared/hooks", {
        channel: "dev",
        name: "mine",
      });
      assert.equal(mk.status, 403);
      assert.equal(codeOf(mk), GUEST_SCOPE);
      assert.equal(
        codeOf(await call(url, ghost, "GET", "/w/shared/hooks")),
        GUEST_SCOPE,
      );
      // Receiving: a guest's token on the public ingress is refused as a guest's, and the ingress needs no token at all.
      assert.equal(codeOf(await post(ghost)), GUEST_SCOPE);

      // octo leaves acme and is still named a guest of shared: signing in again makes them a guest, which ends everything
      // they held as a member (their tokens, their pod, the hooks they made) and keeps only the board.
      orgs.acme = ["hubot", "mona"];
      const later = await signIn(url, "octo");
      assert.equal(later.status, 201, later.text);
      assert.equal(later.data.guest, true, "octo is a guest now");
      assert.equal(
        (await call(url, octo, "GET", "/auth/whoami")).status,
        401,
        "the token they held as a member ended with the change",
      );
      assert.equal(
        (await post()).status,
        404,
        "the hook they made as a member no longer posts: its maker is not a member",
      );
      assert.equal(
        (await call(url, later.data.token, "GET", "/b/shared/me")).status,
        200,
        "the board is still theirs",
      );
      assert.equal(
        codeOf(await call(url, later.data.token, "GET", "/w/shared")),
        GUEST_SCOPE,
      );
    } finally {
      await g.stop();
    }
  });

  test("a frontend sign-in a person made as a member ends when they are only a guest, and a guest registers none", async () => {
    const g = await gateway();
    try {
      const { url, orgs } = g;
      const octo = await tokenOf(url, "octo");
      await makeBoards(url, octo, ["shared"]);
      const ORIGIN = "https://board.example.org";
      assert.equal(
        (
          await call(url, octo, "POST", "/b/shared/x/frontends", {
            origin: ORIGIN,
          })
        ).status,
        201,
      );
      const ticket = (
        await call(url, octo, "POST", "/b/shared/x/frontends/ticket", {
          origin: ORIGIN,
        })
      ).data.ticket;
      const session = (
        await call(url, null, "POST", "/b/shared/x/frontends/session", {
          ticket,
        })
      ).data;
      assert.match(session.token, /^cbf_/);
      assert.equal(
        (await call(url, session.token, "GET", "/b/shared/me")).status,
        200,
      );

      const ghost = await tokenOf(url, "ghost");
      for (const [method, p, body] of [
        [
          "POST",
          "/b/shared/x/frontends",
          { origin: "https://evil.example.org" },
        ],
        ["GET", "/b/shared/x/frontends"],
        ["POST", "/b/shared/x/frontends/ticket", { origin: ORIGIN }],
        ["GET", "/x/frontend-sessions"],
        ["DELETE", "/x/frontend-sessions"],
      ]) {
        const r = await call(url, ghost, method, p, body);
        assert.equal(r.status, 403, `${method} ${p}`);
        assert.equal(codeOf(r), GUEST_SCOPE, `${method} ${p}`);
      }

      orgs.acme = ["hubot", "mona"];
      assert.equal((await signIn(url, "octo")).data.guest, true);
      const after = await call(url, session.token, "GET", "/b/shared/me");
      assert.equal(
        after.status,
        403,
        "the session of a person the gates now refuse is refused",
      );
    } finally {
      await g.stop();
    }
  });
});

describe("removing a guest", () => {
  test("ends their access with the next request under the new setting: the token, its agents, the board and the sign-in", async () => {
    const g = await gateway();
    try {
      const octo = await tokenOf(g.url, "octo");
      await makeBoards(g.url, octo);
      const ghost = await tokenOf(g.url, "ghost");
      const bot = await tokenOf(g.url, "ghost", "bot");
      const zed = await tokenOf(g.url, "zed");
      for (const t of [ghost, bot])
        assert.equal(
          (
            await call(g.url, t, "POST", "/b/shared/messages", {
              channel: "dev",
              text: "hello",
            })
          ).status,
          201,
        );

      // The operator takes ghost out of the list (zed stays) and the gateway runs again on the same data.
      const url = await g.restart("shared=zed,octo;lounge=ZED");
      for (const [who, t] of [
        ["ghost", ghost],
        ["ghost's agent", bot],
      ]) {
        for (const [method, p] of [
          ["GET", "/b/shared/messages?channel=dev"],
          ["POST", "/b/shared/messages"],
          ["GET", "/b"],
          ["GET", "/auth/whoami"],
          ["GET", "/auth/config"],
        ]) {
          const r = await call(
            url,
            t,
            method,
            p,
            method === "POST" ? { channel: "dev", text: "again" } : undefined,
          );
          if (p === "/auth/config") {
            assert.equal(r.status, 200);
            assert.equal(
              r.data.org,
              undefined,
              `${who}: a removed guest is a stranger to the configuration`,
            );
          } else {
            assert.equal(r.status, 403, `${who} ${method} ${p}: ${r.text}`);
            assert.equal(codeOf(r), "guest_removed", `${who} ${method} ${p}`);
          }
        }
      }
      assert.equal(
        (await call(url, zed, "GET", "/b/shared/me")).status,
        200,
        "the other guest is untouched",
      );
      assert.equal(
        (await signIn(url, "ghost")).status,
        403,
        "and cannot sign in again",
      );

      // The same login named for one board less loses that board only.
      const url2 = await g.restart("shared=zed");
      assert.equal((await call(url2, zed, "GET", "/b/shared/me")).status, 200);
      const lost = await call(url2, zed, "GET", "/b/lounge/me");
      assert.equal(lost.status, 403);
      assert.equal(codeOf(lost), GUEST_SCOPE);
      assert.deepEqual(
        (await call(url2, zed, "GET", "/auth/whoami")).data.boards,
        ["shared"],
      );

      // No setting at all: no guests, and every guest token stops at once.
      const url3 = await g.restart("");
      for (const t of [ghost, bot, zed]) {
        const r = await call(url3, t, "GET", "/b/shared/me");
        assert.equal(r.status, 403);
        assert.equal(codeOf(r), "guest_removed");
      }
      assert.equal(
        codeOf(await call(url3, zed, "GET", "/w/shared")),
        "guest_removed",
      );

      // Put back, the guest is a guest again with the token they held (the setting is the whole decision).
      const url4 = await g.restart(GUESTS);
      assert.equal(
        (await call(url4, ghost, "GET", "/b/shared/me")).status,
        200,
      );
    } finally {
      await g.stop();
    }
  });
});

describe("what a stranger learns", () => {
  test("the configuration and the route list name no guest and no other board, to a stranger, a guest or a member", async () => {
    const g = await gateway();
    try {
      const { url } = g;
      const octo = await tokenOf(url, "octo");
      const ghost = await tokenOf(url, "ghost");
      const views = [
        await call(url, null, "GET", "/auth/config"),
        await call(url, ghost, "GET", "/auth/config"),
        await call(url, octo, "GET", "/auth/config"),
        await call(url, null, "GET", "/"),
        await call(url, ghost, "GET", "/"),
        await call(url, octo, "GET", "/"),
        await call(url, ghost, "GET", "/auth/whoami"),
      ];
      for (const r of views) {
        assert.equal(r.status, 200);
        assert.ok(
          !/GATEWAY_BOARD_GUESTS|\bzed\b|\blounge\b|shared=/i.test(r.text),
          `no other guest, board or setting in ${r.text.slice(0, 100)}`,
        );
        assert.equal(r.data?.guests, undefined);
      }
      assert.equal(
        views[1].data.org,
        undefined,
        "a guest is told what a stranger is told of the gate",
      );
      assert.equal(views[4].data.routes, undefined, "and gets no route list");
      assert.deepEqual(
        views[6].data.boards,
        ["shared"],
        "a guest is told their own boards, and only those",
      );
      // A refusal names neither the list nor another guest.
      const refused = await call(url, ghost, "GET", "/w/shared");
      assert.ok(!/\bzed\b|lounge/i.test(refused.text), refused.text);
    } finally {
      await g.stop();
    }
  });
});
