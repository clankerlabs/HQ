// The one exchange of the redirect sign-in (src/auth/web-sign-in.ts `bridge`): Better Auth's short session is
// good for exactly ONE gateway token, however many requests present it at once
// (src/auth/web-session-lifecycle.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { testServer, fakeGithub } from "./helpers.ts";

const USERS = { ghp_octo: { login: "OctoCat", id: 1001 } };
const APP = "https://app.clanker.test";
const BROKER = "a-broker-secret-of-at-least-32-characters!";

test("12.1 concurrent POST /auth/session with one session mint ONE token, not one each", async () => {
  const gh = await fakeGithub({ users: USERS, orgs: {} });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      GATEWAY_APP_ORIGIN: APP,
    },
    secrets: {
      GATEWAY_GITHUB_CLIENT_SECRET: gh.webSecret,
      GATEWAY_BROKER_SECRET: BROKER,
    },
  });
  const jar = new Map();
  const take = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const [name, ...v] = c.split(";")[0]!.split("=");
      jar.set(name, v.join("="));
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  try {
    const started = await fetch(`${s.url}/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({
        provider: "github",
        callbackURL: "/auth/finish?next=%2F",
        errorCallbackURL: "/login",
        disableRedirect: true,
      }),
    });
    take(started);
    const state = new URL(
      (await started.text().then(JSON.parse)).url,
    ).searchParams.get("state")!;
    const back = await fetch(
      `${s.url}/auth/callback/github?${new URLSearchParams({ code: gh.issueCode("ghp_octo"), state })}`,
      { redirect: "manual", headers: { cookie: cookie() } },
    );
    assert.equal(back.status, 302);
    take(back);

    const exchange = () =>
      fetch(`${s.url}/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookie() },
        body: "{}",
      });
    const answers = await Promise.all(Array.from({ length: 6 }, exchange));
    const statuses = answers.map((r) => r.status).sort();
    assert.deepEqual(
      statuses,
      [201, 401, 401, 401, 401, 401],
      "one exchange wins, the others find no session",
    );
    const minted = await Promise.all(
      answers
        .filter((r) => r.status === 201)
        .map((r) => r.text().then(JSON.parse)),
    );
    assert.equal(minted[0].login, "octocat");
    // And the one token is the only one: the person's token list holds it alone.
    const list = await (
      await fetch(`${s.url}/auth/tokens`, {
        headers: { authorization: `Bearer ${minted[0].token}` },
      })
    )
      .text()
      .then(JSON.parse);
    assert.equal(list.length, 1);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});

test("a phone's browser that opens GitHub's callback twice and drops the first request is signed in by the second", async () => {
  const gh = await fakeGithub({ users: USERS, orgs: {} });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      GATEWAY_APP_ORIGIN: APP,
    },
    secrets: {
      GATEWAY_GITHUB_CLIENT_SECRET: gh.webSecret,
      GATEWAY_BROKER_SECRET: BROKER,
    },
  });
  const cookies = (res: Response) =>
    res.headers.getSetCookie().map((c) => c.split(";")[0]);
  try {
    const started = await fetch(`${s.url}/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({
        provider: "github",
        callbackURL: "/auth/finish?next=%2F",
        errorCallbackURL: "/login",
        disableRedirect: true,
      }),
    });
    const [mine] = cookies(started);
    const state = new URL(
      (await started.text().then(JSON.parse)).url,
    ).searchParams.get("state")!;
    const address = `${s.url}/auth/callback/github?${new URLSearchParams({ code: gh.issueCode("ghp_octo"), state })}`;
    const open = (cookie: string, signal?: AbortSignal) =>
      fetch(address, {
        redirect: "manual",
        headers: cookie ? { cookie } : {},
        signal,
      });

    // The first request is dropped while GitHub is still exchanging its code; the second is already on its way.
    gh.state.exchangeDelayMs = 600;
    const drop = new AbortController();
    const first = open(mine!, drop.signal).catch((e) => e.name);
    const until = Date.now() + 10_000;
    while (!gh.webExchanges.length && Date.now() < until)
      await new Promise((r) => setTimeout(r, 10));
    const second = open(mine!);
    await new Promise((r) => setTimeout(r, 50));
    drop.abort();
    assert.equal(await first, "AbortError");
    const back = await second;
    assert.equal(back.status, 302);
    assert.equal(back.headers.get("location"), "/auth/finish?next=%2F");
    assert.equal(gh.webExchanges.length, 1, "the code is exchanged once");

    // Opened again a moment after its answer: the same answer. The state cookie, which names the browser, stays.
    const later = await open(mine!);
    assert.deepEqual(
      [later.headers.get("location"), cookies(later)],
      ["/auth/finish?next=%2F", cookies(back)],
    );
    assert.ok(
      !cookies(back).some((c) => c!.startsWith("__Host-better-auth.state=")),
    );

    // The same address in another browser (no state cookie, or another one's) is answered nothing of it.
    for (const cookie of ["", "__Host-better-auth.state=another.signature"]) {
      const other = await open(cookie);
      assert.match(other.headers.get("location")!, /error=state_mismatch/);
      assert.ok(!cookies(other).some((c) => /session_token=./.test(c!)));
    }

    // One sign-in, one token.
    const exchange = () =>
      fetch(`${s.url}/auth/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: [mine, ...cookies(back)].join("; "),
        },
        body: "{}",
      });
    assert.equal((await exchange()).status, 201);
    assert.equal((await exchange()).status, 401);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});
