import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  actorIdentity,
  authorizeActor,
  resolveActor,
} from "../../src/container/identity.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";
import { loadInput } from "./helpers.ts";

const app = { orgToken: async () => "pat" };
const noApp = {
  orgToken: async () => {
    throw new Error(
      "access.github.org needs the GitHub App: set the host secrets",
    );
  },
};

describe("resolveActor", () => {
  it("takes --user, else GITHUB_ACTOR, and refuses a non-login", () => {
    assert.equal(resolveActor("alice", {}), "alice");
    assert.equal(resolveActor(undefined, { GITHUB_ACTOR: "bob" }), "bob");
    assert.throws(() => resolveActor(undefined, {}), {
      message: /pass --user <login>/,
    });
    assert.throws(() => resolveActor("../etc", {}), {
      message: /is not a GitHub login/,
    });
    assert.throws(() => resolveActor("-lead", {}), {
      message: /is not a GitHub login/,
    });
  });
});

describe("actorIdentity", () => {
  it("sshid override, git identity defaults, repo.url over the calling repository", async () => {
    const engineer = await loadInput("engineer", "alice");
    assert.deepEqual(actorIdentity(engineer.manifest, "alice", {}), {
      login: "alice",
      sshidUsername: "alice-passkeys",
      gitUserName: "alice",
      gitUserEmail: "alice@users.noreply.github.com",
      repoUrl: "https://github.com/acme/acme-app",
    });
    assert.equal(
      actorIdentity(engineer.manifest, "carol", {}).sshidUsername,
      "carol",
    );
    const minimal = await loadInput("minimal", "bob");
    assert.equal(
      actorIdentity(minimal.manifest, "bob", {
        GITHUB_REPOSITORY: "acme/widgets",
        GITHUB_SERVER_URL: "https://ghe.example",
      }).repoUrl,
      "https://ghe.example/acme/widgets",
    );
    assert.equal(
      actorIdentity(minimal.manifest, "bob", {
        GITHUB_REPOSITORY: "acme/widgets",
      }).repoUrl,
      "https://github.com/acme/widgets",
    );
    assert.throws(() => actorIdentity(minimal.manifest, "bob", {}), {
      message: /repo\.url is unset and GITHUB_REPOSITORY/,
    });
  });
});

describe("authorizeActor", () => {
  it("org: GET /orgs/{org}/members/{login} with the read:org PAT from the HOST secrets; 204 admits, anything else refuses with the status", async () => {
    const { manifest } = await loadInput("engineer", "alice");
    const ok = fakeFetch([
      (c) =>
        c.url === "https://api.github.com/orgs/acme/members/alice"
          ? { status: 204, body: "" }
          : undefined,
    ]);
    assert.equal(
      await authorizeActor(manifest, "alice", {
        fetch: ok.fetch,
        ...app,
      }),
      "org",
    );
    assert.deepEqual(ok.calls[0]!.headers, {
      Authorization: "Bearer pat",
      Accept: "application/vnd.github+json",
    });
    // The call never follows a redirect: a 302 is GitHub sending a requester
    // who cannot see the org to the public-members list — a token problem,
    // named as such, never a verdict on the login (and never a definitive
    // denial for a pod).
    assert.equal(ok.calls[0]!.redirect, "manual");
    const no = fakeFetch([() => ({ status: 302, body: "" })]);
    await assert.rejects(
      authorizeActor(manifest, "alice", {
        fetch: no.fetch,
        ...app,
      }),
      { message: /the GitHub App cannot see acme's membership \(HTTP 302/ },
    );
    const gone = fakeFetch([() => ({ status: 404, body: "" })]);
    await assert.rejects(
      authorizeActor(manifest, "alice", {
        fetch: gone.fetch,
        ...app,
      }),
      { message: /alice is not a member of the acme org \(HTTP 404\)/ },
    );
    await assert.rejects(
      authorizeActor(manifest, "alice", { fetch: no.fetch, ...noApp }),
      { message: /needs the GitHub App/ },
    );
  });

  it("users: the allow-list needs no App token and no network", async () => {
    const { manifest } = await loadInput("minimal", "bob");
    const f = fakeFetch([]);
    assert.equal(
      await authorizeActor(manifest, "bob", { fetch: f.fetch, ...app }),
      "users",
    );
    assert.deepEqual(f.calls, []);
    await assert.rejects(
      authorizeActor(manifest, "eve", { fetch: f.fetch, ...app }),
      { message: /eve is not on access\.github\.users \[alice, bob\]/ },
    );
  });

  it("no access.github block: admitted by the caller's workflow_dispatch", async () => {
    const { manifest } = await loadInput("minimal", "bob");
    const m = structuredClone(manifest);
    delete m.access.github;
    assert.equal(
      await authorizeActor(m, "anyone", {
        fetch: fakeFetch([]).fetch,
        orgToken: app.orgToken,
      }),
      "workflow_dispatch",
    );
  });
});
