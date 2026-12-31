// Admission is asked again under EVERY gate, for every credential that stands for a person
// (src/auth/admission-lifecycle.ts). Each test covers one case:
// a gate that was only ever asked at sign-in, a GitHub outage asked about on every request, an
// outage that stood in for an answer for ever, a hook that outlived the person who made it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sleep } from "@clankerlabs/common/testing";
import { testServer, client, fakeGithub } from "./helpers.ts";
import type { FakeApp } from "./helpers.ts";
import { appKeys } from "./kit.ts";

const USERS = {
  ghp_octo: { login: "OctoCat", id: 1001 },
  ghp_hubot: { login: "hubot", id: 1002 },
};
const BROKER = "a-broker-secret-of-at-least-32-characters!";

async function post(url: string, p: string, body: unknown, token?: string) {
  const r = await fetch(url + p, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  return {
    status: r.status,
    data: await r
      .text()
      .then(JSON.parse)
      .catch(() => null),
  };
}
const whoami = async (url: string, token: string) => {
  const r = await fetch(`${url}/auth/whoami`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return {
    status: r.status,
    data: await r
      .text()
      .then(JSON.parse)
      .catch(() => null),
  };
};
const signIn = async (url: string, githubToken: string) =>
  (await post(url, "/auth/token", { github_token: githubToken })).data.token;

test("2.1 an organisation gate is asked again: leaving the organisation ends the token, and the pod cookie, within the recheck period", async () => {
  const { privateKey, publicKey } = appKeys();
  const orgs = { clankerlabs: ["OctoCat", "hubot"] };
  const APP: FakeApp = {
    id: 4242,
    publicKey,
    installations: {},
    orgInstallations: { clankerlabs: 7 },
    permissions: {},
  };
  const gh = await fakeGithub({ users: USERS, orgs, app: APP });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_APP_ID: String(APP.id),
      GATEWAY_ACCESS_RECHECK_S: "10",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
    },
    secrets: {
      GATEWAY_GITHUB_APP_KEY: privateKey,
      GATEWAY_BROKER_SECRET: BROKER,
    },
  });
  try {
    const octo = await signIn(s.url, "ghp_octo");
    const hubot = await signIn(s.url, "ghp_hubot");
    const host = "dev-octocat.clanker.test";
    // The sign-in as a browser begins it: the gate sets the nonce cookie and names its digest, the ticket is bound to it.
    const begun = await fetch(`${s.url}/auth/verify`, {
      redirect: "manual",
      headers: {
        "x-forwarded-host": host,
        "x-forwarded-uri": "/",
        "x-forwarded-proto": "https",
      },
    });
    const nonce = begun.headers.get("set-cookie")!.split(";")[0];
    const bind = new URL(begun.headers.get("location")!).searchParams.get(
      "bind",
    );
    const ticket = (await post(s.url, "/auth/pod-ticket", { host, bind }, octo))
      .data.ticket;
    const cb = await fetch(
      `${s.url}/.cn/auth/callback?ticket=${encodeURIComponent(ticket)}`,
      {
        redirect: "manual",
        headers: { "x-forwarded-host": host, cookie: nonce! },
      },
    );
    assert.equal(cb.status, 302);
    const cookie = cb.headers.getSetCookie()[0]!.split(";")[0]!;
    const verify = async () =>
      (
        await fetch(`${s.url}/auth/verify`, {
          redirect: "manual",
          headers: {
            "x-forwarded-host": host,
            "x-forwarded-uri": "/",
            "x-forwarded-proto": "https",
            cookie,
          },
        })
      ).status;
    assert.equal(await verify(), 200);

    orgs.clankerlabs = ["hubot"]; // octocat leaves the organisation
    assert.equal(
      (await whoami(s.url, octo)).status,
      200,
      "within the recheck period the last answer stands",
    );
    assert.equal(await verify(), 200);
    await sleep(10_500);
    const refused = await whoami(s.url, octo);
    assert.equal(refused.status, 403, "the organisation was asked again");
    assert.equal(
      refused.data.code,
      "no_repo_access",
      "the same refusal as every other gate",
    );
    assert.equal(
      await verify(),
      302,
      "and the pod cookie goes with it, not 12 hours later",
    );
    assert.equal(
      (await whoami(s.url, hubot)).status,
      200,
      "a member who stayed is let in",
    );
    assert.ok(
      gh.calls.some((c) => c.url === "/orgs/clankerlabs/memberships/octocat"),
      "asked with the App, never with the person's own token",
    );
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});

test("2.2 the user list is a gate for every request: a login taken off it loses its tokens at the next restart", async () => {
  const gh = await fakeGithub({ users: USERS });
  let s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat,hubot",
    },
  });
  const dataDir = s.dataDir;
  try {
    const octo = await signIn(s.url, "ghp_octo");
    const hubot = await signIn(s.url, "ghp_hubot");
    assert.equal((await whoami(s.url, octo)).status, 200);
    await s.stop();
    s = await testServer({
      dataDir,
      github: {
        GATEWAY_GITHUB_API: gh.url,
        GATEWAY_GITHUB_URL: gh.url,
        GATEWAY_GITHUB_USERS: "hubot",
      },
    });
    const refused = await whoami(s.url, octo);
    assert.equal(refused.status, 403, "octocat is no longer on the list");
    assert.equal(refused.data.code, "no_repo_access");
    assert.equal((await whoami(s.url, hubot)).status, 200);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});

test("2.3 2.4 a hook goes with its maker; GitHub unreachable is asked about once per backoff, and past the ceiling fails closed, and recovers", async () => {
  const { privateKey, publicKey } = appKeys();
  const APP: FakeApp = {
    id: 4243,
    publicKey,
    installations: { "acme/hello": 1 },
    permissions: { "acme/hello": { octocat: "write", hubot: "write" } },
  };
  const gh = await fakeGithub({ users: USERS, app: APP });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_REPOS: "acme/hello",
      GATEWAY_GITHUB_APP_ID: String(APP.id),
      GATEWAY_ACCESS_RECHECK_S: "10",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
    },
    secrets: {
      GATEWAY_GITHUB_APP_KEY: privateKey,
      GATEWAY_BROKER_SECRET: BROKER,
    },
    tunables: { GATEWAY_ACCESS_UNKNOWN_MS: "3000" },
  });
  try {
    const octo = await signIn(s.url, "ghp_octo");
    const hubot = await signIn(s.url, "ghp_hubot");
    // octocat makes a board and a hook on it; the hook posts.
    assert.equal(
      (await post(s.url, "/b", { name: "hookws" }, octo)).status,
      201,
    );
    const hooks = client(s.url, "hookws", { token: octo });
    const made = await hooks("POST", "/hooks", {
      channel: "deploys",
      name: "ci",
    });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const ingest = () =>
      fetch(made.data.url.replace("https://api.clanker.test", s.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "built" }),
      });
    assert.equal((await ingest()).status, 201);

    APP.permissions!["acme/hello"]!.octocat = "read"; // octocat loses push access
    assert.equal(
      (await ingest()).status,
      201,
      "within the recheck period the last answer stands",
    );
    await sleep(10_500);
    assert.equal(
      (await ingest()).status,
      404,
      "a hook is its maker's: the same 404 as a revoked hook",
    );

    // GitHub down. hubot's answer is stale: it is asked about ONCE, however many requests arrive.
    APP.outage = true;
    const asked = () =>
      gh.calls.filter((c) => /collaborators\/hubot\/permission/.test(c.url!))
        .length;
    const mark = asked();
    const burst = await Promise.all(
      Array.from({ length: 12 }, () => whoami(s.url, hubot)),
    );
    for (const r of burst)
      assert.equal(
        r.status,
        200,
        "the last answer stands while GitHub cannot be asked",
      );
    for (let i = 0; i < 5; i++)
      assert.equal((await whoami(s.url, hubot)).status, 200);
    assert.ok(
      asked() - mark <= 1,
      `one question, not one per request: ${asked() - mark}`,
    );

    // ...but not for ever: past the ceiling (3 s here, 24 h by default) it fails closed.
    await sleep(3_500);
    const closed = await whoami(s.url, hubot);
    assert.equal(
      closed.status,
      403,
      "unreachable for too long is not an answer",
    );
    assert.equal(closed.data.code, "no_repo_access");

    // GitHub is back: the person is let in again without signing in, at the next recheck.
    APP.outage = false;
    await sleep(10_500);
    assert.equal((await whoami(s.url, hubot)).status, 200);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});
