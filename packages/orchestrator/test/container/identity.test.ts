import {
  actorIdentity,
  authorizeActor,
  resolveActor,
} from "../../src/container/identity.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import { loadInput } from "./helpers.js";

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
    expect(resolveActor("alice", {})).toBe("alice");
    expect(resolveActor(undefined, { GITHUB_ACTOR: "bob" })).toBe("bob");
    expect(() => resolveActor(undefined, {})).toThrow("pass --user <login>");
    expect(() => resolveActor("../etc", {})).toThrow("is not a GitHub login");
    expect(() => resolveActor("-lead", {})).toThrow("is not a GitHub login");
  });
});

describe("actorIdentity", () => {
  it("sshid override, git identity defaults, repo.url over the calling repository", async () => {
    const engineer = await loadInput("engineer", "alice");
    expect(actorIdentity(engineer.manifest, "alice", {})).toEqual({
      login: "alice",
      sshidUsername: "alice-passkeys",
      gitUserName: "alice",
      gitUserEmail: "alice@users.noreply.github.com",
      repoUrl: "https://github.com/acme/acme-app",
    });
    expect(actorIdentity(engineer.manifest, "carol", {}).sshidUsername).toBe(
      "carol",
    );
    const minimal = await loadInput("minimal", "bob");
    expect(
      actorIdentity(minimal.manifest, "bob", {
        GITHUB_REPOSITORY: "acme/widgets",
        GITHUB_SERVER_URL: "https://ghe.example",
      }).repoUrl,
    ).toBe("https://ghe.example/acme/widgets");
    expect(
      actorIdentity(minimal.manifest, "bob", {
        GITHUB_REPOSITORY: "acme/widgets",
      }).repoUrl,
    ).toBe("https://github.com/acme/widgets");
    expect(() => actorIdentity(minimal.manifest, "bob", {})).toThrow(
      "repo.url is unset and GITHUB_REPOSITORY",
    );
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
    expect(
      await authorizeActor(manifest, "alice", {
        fetch: ok.fetch,
        ...app,
      }),
    ).toBe("org");
    expect(ok.calls[0]!.headers).toEqual({
      Authorization: "Bearer pat",
      Accept: "application/vnd.github+json",
    });
    // The call never follows a redirect: a 302 is GitHub sending a requester
    // who cannot see the org to the public-members list — a token problem,
    // named as such, never a verdict on the login (and never a definitive
    // denial for a pod).
    expect(ok.calls[0]!.redirect).toBe("manual");
    const no = fakeFetch([() => ({ status: 302, body: "" })]);
    await expect(
      authorizeActor(manifest, "alice", {
        fetch: no.fetch,
        ...app,
      }),
    ).rejects.toThrow("the GitHub App cannot see acme's membership (HTTP 302");
    const gone = fakeFetch([() => ({ status: 404, body: "" })]);
    await expect(
      authorizeActor(manifest, "alice", {
        fetch: gone.fetch,
        ...app,
      }),
    ).rejects.toThrow("alice is not a member of the acme org (HTTP 404)");
    await expect(
      authorizeActor(manifest, "alice", { fetch: no.fetch, ...noApp }),
    ).rejects.toThrow("needs the GitHub App");
  });

  it("users: the allow-list needs no App token and no network", async () => {
    const { manifest } = await loadInput("minimal", "bob");
    const f = fakeFetch([]);
    expect(
      await authorizeActor(manifest, "bob", { fetch: f.fetch, ...app }),
    ).toBe("users");
    expect(f.calls).toEqual([]);
    await expect(
      authorizeActor(manifest, "eve", { fetch: f.fetch, ...app }),
    ).rejects.toThrow("eve is not on access.github.users [alice, bob]");
  });

  it("no access.github block: admitted by the caller's workflow_dispatch", async () => {
    const { manifest } = await loadInput("minimal", "bob");
    const m = structuredClone(manifest);
    delete m.access.github;
    expect(
      await authorizeActor(m, "anyone", {
        fetch: fakeFetch([]).fetch,
        orgToken: app.orgToken,
      }),
    ).toBe("workflow_dispatch");
  });
});
