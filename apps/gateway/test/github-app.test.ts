// The GitHub App the gateway asks (src/auth/github-app.ts), against a stand-in for GitHub's API: what it
// does when GitHub rate-limits it or answers with a page that is not JSON, and what it keeps.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { githubApp } from "../src/auth/github-app.ts";

const pemOf = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
const env = (pem = pemOf()) => ({
  GATEWAY_GITHUB_APP_ID: "7",
  GATEWAY_GITHUB_APP_KEY: pem,
  GATEWAY_GITHUB_API: "https://api.github.test",
});
const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
});
/** GitHub, answering by path with `routes` (a Response or a function of the request). */
const github = (routes: Record<string, Response | (() => Response)>) => {
  const seen: string[] = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    seen.push(`${init?.method ?? "GET"} ${path}`);
    for (const [pattern, answer] of Object.entries(routes))
      if (new RegExp(`^${pattern}$`).test(path))
        return typeof answer === "function" ? answer() : answer.clone();
    return new Response("no route", { status: 404 });
  };
  return seen;
};
const json = (body: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const expires = () => new Date(Date.now() + 3600_000).toISOString();

test("an organisation lookup GitHub rate-limits is unanswered, never a pass; a missing permission is skipped", async () => {
  const limited = [
    json({ message: "You have exceeded a secondary rate limit" }, 403),
    json({ message: "Forbidden" }, 403, { "retry-after": "60" }),
    json({ message: "Forbidden" }, 403, { "x-ratelimit-remaining": "0" }),
  ];
  for (const answer of limited) {
    github({
      "/orgs/acme/installation": json({ id: 5 }),
      "/app/installations/5/access_tokens": answer,
    });
    const r = await githubApp(env())!.orgMember("acme", "someone");
    assert.equal(
      r.unanswered,
      true,
      "GitHub limiting the App says nothing about the person",
    );
    assert.equal(r.skipped, undefined);
  }
  github({
    "/orgs/acme/installation": json({ id: 5 }),
    "/app/installations/5/access_tokens": json(
      { message: "Resource not accessible by integration" },
      403,
    ),
  });
  const missing = await githubApp(env())!.orgMember("acme", "someone");
  assert.equal(
    missing.skipped,
    true,
    "an App without the Members permission cannot be asked",
  );
});

test("a 200 that is not JSON is GitHub not answering: unanswered for a lookup, a 502 for a token", async () => {
  github({
    "/repos/acme/app/installation": new Response("<html>bad gateway</html>", {
      status: 200,
    }),
  });
  const app = githubApp(env());
  const a = await app!.access("acme/app", "someone");
  assert.equal(a.unanswered, true);
  await assert.rejects(
    app!.token("acme/app"),
    (e: Error & { status: unknown }) =>
      e.status === 502 && /not JSON/.test(e.message),
  );
  github({
    "/orgs/acme/installation": json({ id: 5 }),
    "/app/installations/5/access_tokens": json({
      token: "t",
      expires_at: expires(),
    }),
    "/orgs/acme/memberships/someone": new Response("oops", { status: 200 }),
  });
  const m = await githubApp(env())!.orgMember("acme", "someone");
  assert.equal(m.unanswered, true);
});

test("a rotated key of the same length is another App, not the cached one", async () => {
  const first = env();
  const a = githubApp(first);
  assert.equal(githubApp({ ...first }), a, "the same settings are one App");
  // The same length, another text (the key is only read when the App first signs).
  const pem = first.GATEWAY_GITHUB_APP_KEY;
  const at = pem.indexOf("\n") + 10;
  const rotated =
    pem.slice(0, at) + (pem[at] === "A" ? "B" : "A") + pem.slice(at + 1);
  assert.equal(rotated.length, pem.length);
  assert.notEqual(
    githubApp({ ...first, GATEWAY_GITHUB_APP_KEY: rotated }),
    a,
    "another key of the same length is not",
  );
});
