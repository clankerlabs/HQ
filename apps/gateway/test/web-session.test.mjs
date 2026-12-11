// The one exchange of the redirect sign-in (src/auth.js `bridge`): Better Auth's short session is
// good for exactly ONE gateway token, however many requests present it at once
// (src/web-session.machine.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { testServer, fakeGithub } from "./helpers.mjs";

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
    secrets: { GATEWAY_GITHUB_CLIENT_SECRET: gh.webSecret, GATEWAY_BROKER_SECRET: BROKER },
  });
  const jar = new Map();
  const take = (res) => {
    for (const c of res.headers.getSetCookie()) {
      const [name, ...v] = c.split(";")[0].split("=");
      jar.set(name, v.join("="));
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  try {
    const started = await fetch(`${s.url}/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP },
      body: JSON.stringify({ provider: "github", callbackURL: "/auth/finish?next=%2F", errorCallbackURL: "/login", disableRedirect: true }),
    });
    take(started);
    const state = new URL((await started.json()).url).searchParams.get("state");
    const back = await fetch(`${s.url}/auth/callback/github?${new URLSearchParams({ code: gh.issueCode("ghp_octo"), state })}`, { redirect: "manual", headers: { cookie: cookie() } });
    assert.equal(back.status, 302);
    take(back);

    const exchange = () => fetch(`${s.url}/auth/session`, { method: "POST", headers: { "content-type": "application/json", cookie: cookie() }, body: "{}" });
    const answers = await Promise.all(Array.from({ length: 6 }, exchange));
    const statuses = answers.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 401, 401, 401, 401, 401], "one exchange wins, the others find no session");
    const minted = await Promise.all(answers.filter((r) => r.status === 201).map((r) => r.json()));
    assert.equal(minted[0].login, "octocat");
    // And the one token is the only one: the person's token list holds it alone.
    const list = await (await fetch(`${s.url}/auth/tokens`, { headers: { authorization: `Bearer ${minted[0].token}` } })).json();
    assert.equal(list.length, 1);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});
