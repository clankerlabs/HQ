// Who may sign in is any of several organisations, and a board may be for one GitHub team
// (GATEWAY_GITHUB_ORG as a list, src/board/teams.ts). The team is read through the
// GitHub App and moves with the admission lifecycle (src/auth/admission-lifecycle.ts): one answer per person and
// team per recheck period, the last answer standing while GitHub cannot be asked, until the ceiling.
// The fake GitHub (test/helpers.ts) serves organisations, teams and the App's installation token.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { sleep } from "@clankerlabs/common/testing";
import { fakeGithub, testServer } from "./helpers.ts";
import { gateProblem } from "../src/shared/gate.ts";
import * as settings from "../src/server/settings.ts";
import type { FakeApp } from "./helpers.ts";
import { appKeys } from "./kit.ts";

const BROKER = "a-broker-secret-of-at-least-32-characters!";

const PEOPLE = ["octo", "hubot", "mona", "zed", "duo", "solo", "ghost"];
const USERS = Object.fromEntries(
  PEOPLE.map((login, i) => [`ghp_${login}`, { login, id: 2001 + i }]),
);

const call = async (
  url: string,
  token: string,
  method: string,
  p: string,
  body?: unknown,
) => {
  const r = await fetch(url + p, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: r.status,
    data: await r
      .text()
      .then(JSON.parse)
      .catch(() => null),
  };
};
const signIn = async (url: string, login: string) => {
  const r = await fetch(`${url}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token: `ghp_${login}` }),
  });
  return {
    status: r.status,
    data: await r
      .text()
      .then(JSON.parse)
      .catch(() => null),
  };
};
const tokenOf = async (url: string, login: string) => {
  const r = await signIn(url, login);
  assert.equal(r.status, 201, `${login} signs in: ${JSON.stringify(r.data)}`);
  return r.data.token;
};

/** A gateway whose App is installed on `acme` (and `beta` unless `installs` says otherwise). */
async function gateway({
  orgs,
  teams = {},
  github = {},
  app = {},
  tunables = {},
}: {
  orgs: { acme: string[]; beta?: string[] };
  teams?: Record<string, string[]>;
  github?: Record<string, string>;
  app?: Record<string, unknown>;
  tunables?: Record<string, string>;
}) {
  const { privateKey, publicKey } = appKeys();
  const APP: FakeApp = {
    id: 5000 + Math.floor(Math.random() * 1000),
    publicKey,
    installations: {},
    orgInstallations: { acme: 7, beta: 8 },
    permissions: {},
    teams,
    ...app,
  };
  const gh = await fakeGithub({ users: USERS, orgs, app: APP });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_APP_ID: String(APP.id),
      GATEWAY_ACCESS_RECHECK_S: "10",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      ...github,
    },
    secrets: {
      GATEWAY_GITHUB_APP_KEY: privateKey,
      GATEWAY_BROKER_SECRET: BROKER,
    },
    tunables,
  });
  return {
    APP,
    gh,
    s,
    teamCalls: (login: string) =>
      gh.calls.filter((c) =>
        new RegExp(`/teams/[^/]+/memberships/${login}$`).test(c.url!),
      ).length,
    async stop() {
      await s.stop();
      s.cleanup();
      await gh.close();
    },
  };
}

describe("teams and organisations", { concurrency: true }, () => {
  test("a list of organisations admits a member of any one, names them all to a stranger, and a person who left one stays while they are in another", async () => {
    const orgs = { acme: ["duo"], beta: ["duo", "solo"] };
    const g = await gateway({
      orgs,
      github: { GATEWAY_GITHUB_ORG: "acme, Beta" },
    });
    try {
      const { url } = g.s;
      const duo = await tokenOf(url, "duo");
      const solo = await tokenOf(url, "solo");
      const ghost = await signIn(url, "ghost");
      assert.equal(ghost.status, 403);
      assert.equal(ghost.data.code, "not_in_org");
      assert.match(
        ghost.data.detail,
        /acme, beta/,
        "every organisation that would admit them is named",
      );
      const config = await call(url, duo, "GET", "/auth/config");
      assert.equal(config.data.org, "acme,beta");
      assert.equal(
        config.data.github.scope,
        "read:org",
        "the sign-in scope is asked for with several organisations too",
      );

      orgs.beta = ["solo"]; // duo leaves beta but is still in acme; solo is in beta only
      assert.equal(
        (await call(url, solo, "GET", "/auth/whoami")).status,
        200,
        "within the recheck period the last answer stands",
      );
      await sleep(10_500);
      assert.equal(
        (await call(url, duo, "GET", "/auth/whoami")).status,
        200,
        "still a member of the other organisation",
      );
      orgs.beta = [];
      await sleep(10_500);
      const left = await call(url, solo, "GET", "/auth/whoami");
      assert.equal(
        left.status,
        403,
        "a member of none is refused at the recheck",
      );
      assert.equal(left.data.code, "no_repo_access");
      assert.match(left.data.detail, /any of the acme, beta organizations/);
      assert.equal((await call(url, duo, "GET", "/auth/whoami")).status, 200);
      assert.ok(
        g.gh.calls.some((c) => c.url === "/orgs/beta/memberships/solo"),
        "asked with the App, never with the person's token",
      );
    } finally {
      await g.stop();
    }
  });

  test("an organisation the App is not installed on cannot be asked again: the answer given at sign-in stands for it", async () => {
    const g = await gateway({
      orgs: { acme: [], beta: ["solo"] },
      github: { GATEWAY_GITHUB_ORG: "acme,beta" },
      app: { orgInstallations: { acme: 7 } },
    });
    try {
      const solo = await tokenOf(g.s.url, "solo");
      await sleep(10_500);
      assert.equal(
        (await call(g.s.url, solo, "GET", "/auth/whoami")).status,
        200,
        "beta cannot be asked, so it is not a reason to refuse",
      );
    } finally {
      await g.stop();
    }
  });

  test("a board tied to a team: its members are in, everyone else is out of it everywhere, and a member who leaves the team loses it at the recheck", async () => {
    const teams = { "acme/platform": ["octo", "hubot"] };
    const g = await gateway({
      orgs: { acme: PEOPLE.slice(0, 3) },
      teams,
      github: {
        GATEWAY_GITHUB_ORG: "acme",
      },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const hubot = await tokenOf(url, "hubot");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (
          await call(url, octo, "POST", "/b", {
            name: "platform",
            team: "acme/platform",
          })
        ).status,
        201,
        "a member makes the board",
      );
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "plain" })).status,
        201,
      );

      // A member is in, and what they may do on it is the board's own grants: the default lets every person do everything.
      assert.equal(
        (await call(url, hubot, "GET", "/b/platform/me")).status,
        200,
      );
      assert.equal((await call(url, hubot, "GET", "/w/platform")).status, 200);
      assert.equal(
        (
          await call(
            url,
            hubot,
            "POST",
            "/w/platform/agents/hubot/heartbeat",
            {},
          )
        ).status,
        200,
      );

      // Someone outside the team: refused on the board, on its workspace, on its agents, and the name is not theirs to take.
      const agent = (
        await call(url, mona, "POST", "/auth/agent-token", { agent: "pod" })
      ).data.token;
      for (const [who, token] of [
        ["mona", mona],
        ["mona's agent", agent],
      ]) {
        const r = await call(url, token, "GET", "/b/platform/me");
        assert.equal(r.status, 403, who);
        assert.equal(r.data.error.code, "not_in_team", who);
        assert.match(r.data.error.message, /acme\/platform/);
        const w = await call(url, token, "GET", "/w/platform");
        assert.equal(
          w.status,
          403,
          `${who}: the workspace of that name is closed too`,
        );
        assert.equal(w.data.code ?? w.data.error?.code, "not_member");
      }
      const squat = await call(url, mona, "POST", "/b", { name: "platform" });
      assert.equal(squat.status, 403);
      assert.equal(squat.data.error.code, "not_in_team");
      const names = (token: string) =>
        call(url, token, "GET", "/b").then((r) =>
          r.data.boards.map((b: { name: unknown }) => b.name),
        );
      assert.ok((await names(octo)).includes("platform"));
      assert.ok(
        !(await names(mona)).includes("platform"),
        "the list does not show the board to someone outside the team",
      );
      assert.ok(
        (await names(mona)).includes("plain"),
        "a board tied to no team is as open as before",
      );
      assert.equal((await call(url, mona, "GET", "/b/plain/me")).status, 200);
      assert.equal((await call(url, mona, "GET", "/w/plain")).status, 200);

      // Answered once per person and team per recheck period, however many requests.
      for (let i = 0; i < 4; i++)
        await call(url, octo, "GET", "/b/platform/me");
      assert.equal(g.teamCalls("octo"), 1, "one question, not one per request");

      // hubot leaves the team; mona is added.
      teams["acme/platform"] = ["octo", "mona"];
      assert.equal(
        (await call(url, hubot, "GET", "/b/platform/me")).status,
        200,
        "within the recheck period the last answer stands",
      );
      await sleep(10_500);
      const gone = await call(url, hubot, "GET", "/b/platform/me");
      assert.equal(gone.status, 403);
      assert.equal(gone.data.error.code, "not_in_team");
      assert.equal((await call(url, hubot, "GET", "/w/platform")).status, 403);
      assert.ok(!(await names(hubot)).includes("platform"));
      assert.equal(
        (await call(url, hubot, "GET", "/b/plain/me")).status,
        200,
        "the rest of the gateway is still hers: the team closes its board only",
      );
      assert.equal((await call(url, hubot, "GET", "/auth/whoami")).status, 200);
      assert.equal(
        (await call(url, octo, "GET", "/b/platform/me")).status,
        200,
      );
      assert.equal(
        (await call(url, mona, "GET", "/b/platform/me")).status,
        200,
        "added to the team, let back in at the next recheck without signing in again",
      );
      assert.equal((await call(url, mona, "GET", "/w/platform")).status, 200);
    } finally {
      await g.stop();
    }
  });

  test("whoever makes a board picks one of their teams, lists its people, and is the only one who changes it", async () => {
    const teams = {
      "acme/platform": ["octo", "hubot"],
      "acme/design": ["octo"],
      "acme/sales": ["mona"],
    };
    const g = await gateway({
      orgs: { acme: ["octo", "hubot", "mona"] },
      teams,
      github: { GATEWAY_GITHUB_ORG: "acme" },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const hubot = await tokenOf(url, "hubot");
      const mona = await tokenOf(url, "mona");
      assert.deepEqual((await call(url, octo, "GET", "/auth/teams")).data, {
        teams: [
          { key: "acme/platform", name: "platform" },
          { key: "acme/design", name: "design" },
        ],
      });
      const make = (token: string, team: unknown) =>
        call(url, token, "POST", "/b", { name: "space", team });
      assert.equal((await make(octo, "acme/sales")).status, 403, "not theirs");
      assert.equal((await make(octo, "other/team")).status, 400);
      assert.equal((await make(octo, "not a team")).status, 400);
      const made = await make(octo, "acme/platform");
      assert.equal(made.status, 201);
      assert.equal(made.data.board.team, "acme/platform");
      assert.deepEqual(
        (await call(url, hubot, "GET", "/b/space/x/people")).data,
        { people: ["octo", "hubot"] },
      );
      assert.equal(
        (await call(url, mona, "GET", "/b/space/x/people")).status,
        403,
      );

      const change = (token: string, team: string | null) =>
        call(url, token, "POST", "/b/space/x/team", { team });
      assert.equal((await change(hubot, null)).status, 403, "not its maker");
      const agent = (
        await call(url, octo, "POST", "/auth/agent-token", { agent: "pod" })
      ).data.token;
      assert.equal((await change(agent, null)).status, 403, "an agent never");
      assert.equal((await change(octo, "acme/sales")).status, 403);
      // The team is gone from GitHub: its maker names another.
      delete (teams as Record<string, string[]>)["acme/platform"];
      assert.equal((await change(octo, "acme/design")).status, 200);
      assert.equal((await call(url, octo, "GET", "/b/space/me")).status, 200);
      assert.equal((await call(url, hubot, "GET", "/b/space/me")).status, 403);
      assert.equal((await change(octo, null)).status, 200);
      assert.equal((await call(url, mona, "GET", "/b/space/me")).status, 200);
      assert.deepEqual(
        (await call(url, mona, "GET", "/b/space/x/people")).data,
        { people: null },
      );
    } finally {
      await g.stop();
    }
  });

  test("GitHub unreachable: the last answer stands, then fails closed at the ceiling; a person never answered is told it is not a no", async () => {
    const teams = { "acme/platform": ["octo"] };
    const g = await gateway({
      orgs: { acme: ["octo", "hubot", "mona"] },
      teams,
      github: {
        GATEWAY_GITHUB_USERS: "octo,mona",
        GATEWAY_GITHUB_ORG: "acme",
      },
      tunables: { GATEWAY_ACCESS_UNKNOWN_MS: "3000" },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (
          await call(url, octo, "POST", "/b", {
            name: "platform",
            team: "acme/platform",
          })
        ).status,
        201,
      );
      assert.equal(
        (await call(url, octo, "GET", "/b/platform/me")).status,
        200,
      );

      // GitHub cannot be asked, and nothing was ever answered for mona: not a "no", and not let in.
      g.APP.outage = true;
      const unknown = await call(url, mona, "GET", "/b/platform/me");
      assert.equal(unknown.status, 503);
      assert.equal(unknown.data.error.code, "team_unavailable");
      assert.doesNotMatch(unknown.data.error.message, /is not in it/);

      await sleep(10_500);
      const asked = () => g.teamCalls("octo");
      const mark = asked();
      const burst = await Promise.all(
        Array.from({ length: 10 }, () =>
          call(url, octo, "GET", "/b/platform/me"),
        ),
      );
      for (const r of burst)
        assert.equal(
          r.status,
          200,
          "the last answer stands while GitHub cannot be asked",
        );
      for (let i = 0; i < 4; i++)
        assert.equal(
          (await call(url, octo, "GET", "/b/platform/me")).status,
          200,
        );
      assert.ok(
        asked() - mark <= 1,
        `one question, not one per request: ${asked() - mark}`,
      );

      await sleep(3_500); // past the ceiling (3 s here, 24 h by default)
      const closed = await call(url, octo, "GET", "/b/platform/me");
      assert.equal(
        closed.status,
        403,
        "unreachable for too long is not an answer",
      );
      // The organisation that owns the team is a gate here too, and it is asked first.
      assert.equal(closed.data.error.code, "no_repo_access");

      // GitHub is back: the organisation is asked at the next recheck and the team at its own, with no new sign-in.
      g.APP.outage = false;
      const reasons: string[] = [];
      for (let i = 0; i < 2; i++) {
        await sleep(10_500);
        const r = await call(url, octo, "GET", "/b/platform/me");
        reasons.push(r.status === 200 ? "open" : r.data.error.code);
      }
      assert.deepEqual(reasons, ["not_in_team", "open"]);
    } finally {
      await g.stop();
    }
  });

  test("an App without the permission is named, and is never read as 'not a member'", async () => {
    const teams = { "acme/platform": ["octo"] };
    const github = { GATEWAY_GITHUB_ORG: "acme" };
    const ask = (url: string, token: string) =>
      call(url, token, "POST", "/b", {
        name: "platform",
        team: "acme/platform",
      });
    const orgs = { acme: ["octo", "mona"] };

    // The installation does not hold "Members": GitHub refuses the token for that permission (422).
    let g = await gateway({
      orgs,
      teams,
      github,
      app: { maxPermissions: { contents: "write" } },
    });
    try {
      const octo = await tokenOf(g.s.url, "octo");
      const r = await ask(g.s.url, octo);
      assert.equal(
        r.status,
        503,
        "a member is not refused as a stranger either",
      );
      assert.equal(r.data.error.code, "team_unavailable");
      assert.match(
        r.data.error.message,
        /"Members: read" permission for the acme organisation/,
      );
      assert.doesNotMatch(r.data.error.message, /is not in it/);
      assert.ok(
        g.gh.calls.every(
          (c) =>
            !/memberships\/octo/.test(c.url!) ||
            /orgs\/acme\/memberships/.test(c.url!),
        ),
        "no team membership was believed",
      );
    } finally {
      await g.stop();
    }

    // A token is granted but GitHub answers the team read 403 (the permission was withdrawn).
    g = await gateway({ orgs, teams, github, app: { teamForbidden: true } });
    try {
      const octo = await tokenOf(g.s.url, "octo");
      const r = await ask(g.s.url, octo);
      assert.equal(r.status, 503);
      assert.match(r.data.error.message, /"Members: read"/);
      assert.equal(r.data.error.code, "team_unavailable");
    } finally {
      await g.stop();
    }

    // GitHub answers 404 for a team the App cannot see (a typo, or no permission): the team itself is asked for, so a 404 on it is not "not a member".
    g = await gateway({ orgs, teams: {}, github, app: {} });
    try {
      const octo = await tokenOf(g.s.url, "octo");
      const r = await ask(g.s.url, octo);
      assert.equal(r.status, 503);
      assert.equal(r.data.error.code, "team_unavailable");
      assert.match(r.data.error.message, /acme\/platform/);
      assert.match(r.data.error.message, /check the team's name/);
      assert.match(r.data.error.message, /"Members: read"/);
    } finally {
      await g.stop();
    }

    // The App is not installed on the organisation at all.
    g = await gateway({ orgs, teams, github, app: { orgInstallations: {} } });
    try {
      const octo = await tokenOf(g.s.url, "octo");
      const r = await ask(g.s.url, octo);
      assert.equal(r.status, 503);
      assert.match(r.data.error.message, /not installed on acme/);
      assert.match(r.data.error.message, /"Members: read"/);
    } finally {
      await g.stop();
    }
  });
});

test("the organisations are checked before the server starts: every entry that is none is named", () => {
  const problem = (GATEWAY_GITHUB_ORG: string) =>
    settings.admissionProblem({ github: { GATEWAY_GITHUB_ORG } });
  assert.equal(problem("acme, beta"), null);
  assert.match(
    problem("acme, not an org")!,
    /GATEWAY_GITHUB_ORG entry "not an org"/,
  );
  assert.equal(gateProblem({ GATEWAY_GITHUB_USERS: "octocat" }), null);
});
