// Who may sign in is any of several organisations, and a board may be tied to a GitHub team
// (GATEWAY_GITHUB_ORG as a list, GATEWAY_BOARD_TEAMS, src/board/teams.ts). The team is read through the
// GitHub App and moves with the admission lifecycle (src/auth/admission-lifecycle.ts): one answer per person and
// team per recheck period, the last answer standing while GitHub cannot be asked, until the ceiling.
// The fake GitHub (test/helpers.ts) serves organisations, teams and the App's installation token.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { sleep } from "@clankerlabs/common/testing";
import { fakeGithub, testServer } from "./helpers.ts";
import { gateProblem, parseBoardTeams } from "../src/shared/gate.ts";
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
        GATEWAY_BOARD_TEAMS: "platform=acme/platform",
      },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const hubot = await tokenOf(url, "hubot");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "platform" })).status,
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

  test("a board of two teams is for the members of either", async () => {
    const teams = { "acme/platform": ["octo"], "beta/ops": ["hubot"] };
    const g = await gateway({
      orgs: { acme: ["octo", "hubot", "mona"], beta: ["hubot"] },
      teams,
      github: {
        GATEWAY_GITHUB_ORG: "acme",
        GATEWAY_BOARD_TEAMS: "shared=acme/platform, shared=beta/ops",
      },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const hubot = await tokenOf(url, "hubot");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "shared" })).status,
        201,
      );
      assert.equal((await call(url, octo, "GET", "/b/shared/me")).status, 200);
      assert.equal((await call(url, hubot, "GET", "/b/shared/me")).status, 200);
      const out = await call(url, mona, "GET", "/b/shared/me");
      assert.equal(out.status, 403);
      assert.match(out.data.error.message, /acme\/platform or beta\/ops/);
    } finally {
      await g.stop();
    }
  });

  test("GitHub unreachable: the last answer stands, then fails closed at the ceiling; a person never answered is told it is not a no", async () => {
    const teams = { "acme/platform": ["octo"] };
    const g = await gateway({
      orgs: { acme: ["octo", "hubot", "mona"] },
      teams,
      // The user list asks GitHub nothing, so the outage reaches the team read alone.
      github: {
        GATEWAY_GITHUB_USERS: "octo,mona",
        GATEWAY_BOARD_TEAMS: "platform=acme/platform",
      },
      tunables: { GATEWAY_ACCESS_UNKNOWN_MS: "3000" },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "platform" })).status,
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
      assert.equal(closed.data.error.code, "not_in_team");
      assert.match(closed.data.error.message, /not in it/);
      assert.equal(
        (await call(url, octo, "GET", "/auth/whoami")).status,
        200,
        "the person is still signed in: the team closes the board only",
      );

      // GitHub is back: let in again at the next recheck, with no new sign-in.
      g.APP.outage = false;
      await sleep(10_500);
      assert.equal(
        (await call(url, octo, "GET", "/b/platform/me")).status,
        200,
      );
    } finally {
      await g.stop();
    }
  });

  test("an App without the permission is named, and is never read as 'not a member'", async () => {
    const teams = { "acme/platform": ["octo"] };
    const github = {
      GATEWAY_GITHUB_ORG: "acme",
      GATEWAY_BOARD_TEAMS: "platform=acme/platform",
    };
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
      assert.equal(
        (await call(g.s.url, octo, "POST", "/b", { name: "platform" })).status,
        503,
      );
      const r = await call(g.s.url, octo, "GET", "/b/platform/me");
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
      const r = await call(g.s.url, octo, "GET", "/b/platform/me");
      assert.equal(r.status, 503);
      assert.match(r.data.error.message, /"Members: read"/);
      assert.equal(r.data.error.code, "team_unavailable");
    } finally {
      await g.stop();
    }

    // GitHub answers 404 for a team the App cannot see (a typo in the setting, or no permission): the team itself is asked for, so a 404 on it is not "not a member".
    g = await gateway({ orgs, teams: {}, github, app: {} });
    try {
      const octo = await tokenOf(g.s.url, "octo");
      const r = await call(g.s.url, octo, "GET", "/b/platform/me");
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
      const r = await call(g.s.url, octo, "GET", "/b/platform/me");
      assert.equal(r.status, 503);
      assert.match(r.data.error.message, /not installed on acme/);
      assert.match(r.data.error.message, /"Members: read"/);
    } finally {
      await g.stop();
    }
  });
});

test("the two settings are checked before the server starts: every entry is named, none is dropped", () => {
  const problem = (
    github:
      | { GATEWAY_GITHUB_ORG: string; GATEWAY_GITHUB_APP_ID: string }
      | { GATEWAY_BOARD_TEAMS: string },
    auth?: string,
  ) => settings.admissionProblem({ github, auth });
  const base = { GATEWAY_GITHUB_ORG: "acme", GATEWAY_GITHUB_APP_ID: "1" };
  assert.equal(
    problem({
      ...base,
      GATEWAY_GITHUB_ORG: "acme, beta",
      GATEWAY_BOARD_TEAMS: "platform=acme/platform,ops=beta/Ops-Team",
    }),
    null,
  );
  assert.match(
    problem({ ...base, GATEWAY_GITHUB_ORG: "acme, not an org" })!,
    /GATEWAY_GITHUB_ORG entry "not an org"/,
  );
  assert.match(
    problem({ ...base, GATEWAY_BOARD_TEAMS: "platform" })!,
    /GATEWAY_BOARD_TEAMS entry "platform" is not board=org\/team-slug/,
  );
  assert.match(
    problem({ ...base, GATEWAY_BOARD_TEAMS: "Platform=acme/platform" })!,
    /"Platform" is not a board name/,
  );
  assert.match(
    problem({ ...base, GATEWAY_BOARD_TEAMS: "platform=acme/Not A Slug" })!,
    /is not a GitHub team slug/,
  );
  assert.match(
    problem({ ...base, GATEWAY_BOARD_TEAMS: "platform=bad org/platform" })!,
    /"bad org" is not a GitHub organisation/,
  );
  assert.match(
    problem({ ...base, GATEWAY_BOARD_TEAMS: "ok=acme/team, nope" })!,
    /entry "nope"/,
    "one bad entry beside a good one is still an error",
  );
  assert.match(
    problem({
      GATEWAY_GITHUB_ORG: "acme",
      GATEWAY_BOARD_TEAMS: "platform=acme/platform",
    })!,
    /needs a GitHub App.*Members: read/,
  );
  assert.match(
    problem({
      GATEWAY_BOARD_TEAMS: "platform=acme/platform",
      GATEWAY_GITHUB_APP_ID: "1",
    })!,
    /no admission gate is set/,
    "a team does not sign anybody in by itself",
  );
  assert.match(
    problem({ GATEWAY_BOARD_TEAMS: "platform=acme/platform" }, "open")!,
    /needs GitHub sign-in/,
  );
  assert.equal(
    settings.authMode({
      github: { GATEWAY_BOARD_TEAMS: "platform=acme/platform" },
    }),
    "github",
    "naming a team turns sign-in on, never leaves the board open",
  );

  const { boards, problems } = parseBoardTeams(
    "a=acme/x, a=ACME/X, a=beta/y, b=acme/z",
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(
    boards.get("a")!.map((t) => t.key),
    ["acme/x", "beta/y"],
    "a repeated pair is one, and a board may name several teams",
  );
  assert.deepEqual(
    boards.get("b")!.map((t) => t.key),
    ["acme/z"],
  );
  assert.equal(gateProblem({ GATEWAY_GITHUB_USERS: "octocat" }), null);
  assert.ok(
    settings.GITHUB_SETTINGS.includes("GATEWAY_BOARD_TEAMS"),
    "the server hands the setting to its worker",
  );
});
