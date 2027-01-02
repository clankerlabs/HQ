// What a board's gateway refuses, on real workerd: who changes the default board's grants, what an agent's token may
// not do, a scheduled send asking again whether its creator is admitted, the workspace feeds a channel-limited reader
// does not get, a team's board with no caller, and what the gateway says of when it asks GitHub again.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { sleep } from "@clankerlabs/common/testing";
import { fakeGithub, testServer, wsClient } from "./helpers.ts";
import { serveBoard } from "./board-http.ts";
import { MEMBER_CAN } from "../src/board/object.ts";
import { accessRecheckPolicy } from "../src/auth/access-policy.ts";
import type { TestServer } from "./helpers.ts";
import { appKeys, objectFiles } from "./kit.ts";

const edit = <T>(file: string | undefined, work: (db: DatabaseSync) => T) => {
  const db = new DatabaseSync(file!);
  try {
    return work(db);
  } finally {
    db.close();
  }
};
const call = async (
  url: string,
  token: string | null,
  method: string,
  p: string,
  body?: unknown,
) => {
  const r = await fetch(url + p, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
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
const stopped = async (s: TestServer) => {
  await s.stop();
  s.cleanup();
};

describe("the default board", () => {
  /** A default board as an earlier gateway made it (`g1`: everyone does everything), then the gateway started again with `again`. */
  async function aged({
    again,
    touched = false,
  }: {
    again: {
      GATEWAY_DEFAULT_MANAGERS: string;
      GATEWAY_NARROW_DEFAULT_BOARD?: string;
    };
    touched?: boolean;
  }) {
    const first = await testServer({
      github: { GATEWAY_DEFAULT_WORKSPACE: "old" },
    });
    const { dataDir } = first;
    await call(first.url, "erin", "GET", "/b");
    await first.stop();
    const board = objectFiles(dataDir, "clankbase-board");
    assert.equal(board.length, 1);
    edit(board[0], (db) =>
      db
        .prepare(
          "update board_grants set principals = ?, can = ?, by_actor = ?, at = ? where id = 1",
        )
        .run(
          '[{"kind":"all-users"}]',
          '{"*":"all"}',
          touched ? "someone" : null,
          touched ? "2030-01-01T00:00:00.000Z" : null,
        ),
    );
    const [registry] = objectFiles(dataDir, "clankbase-board-registry");
    edit(registry, (db) =>
      db.prepare("delete from registry_meta where key = 'default_start'").run(),
    );
    const second = await testServer({
      dataDir,
      github: { GATEWAY_DEFAULT_WORKSPACE: "old", ...again },
    });
    return second;
  }
  const canOf = async (s: TestServer, who: string) =>
    (await call(s.url, who, "GET", "/b/old/me")).data.can["*"];

  test("a default board made now: the member set for everyone, manage for the named managers alone", async () => {
    const s = await testServer({
      github: {
        GATEWAY_DEFAULT_WORKSPACE: "fresh",
        GATEWAY_DEFAULT_MANAGERS: "dave, Zed",
      },
    });
    try {
      const me = async (who: string) =>
        (await call(s.url, who, "GET", "/b/fresh/me")).data.can["*"];
      assert.ok((await me("dave")).includes("manage"));
      assert.ok((await me("zed")).includes("manage"));
      assert.deepEqual(await me("erin"), [...MEMBER_CAN]);
      const lock = { principals: [{ kind: "everyone" }], can: { "*": [] } };
      assert.equal(
        (await call(s.url, "erin", "POST", "/b/fresh/grants", lock)).status,
        403,
      );
      assert.equal(
        (await call(s.url, "dave", "POST", "/b/fresh/grants", lock)).status,
        200,
        "a named manager changes grants",
      );
    } finally {
      await stopped(s);
    }
  });

  test("an existing default board is not changed by a start, unless the narrowing is asked for", async () => {
    const s = await aged({ again: { GATEWAY_DEFAULT_MANAGERS: "dave" } });
    try {
      await call(s.url, "erin", "GET", "/b");
      assert.ok(
        (await canOf(s, "erin")).includes("manage"),
        "off by default: nothing changed",
      );
    } finally {
      await stopped(s);
    }
  });

  test("the narrowing, asked for, makes a never-edited starting grant the member set and names the managers, once", async () => {
    const s = await aged({
      again: {
        GATEWAY_NARROW_DEFAULT_BOARD: "true",
        GATEWAY_DEFAULT_MANAGERS: "dave",
      },
    });
    try {
      await call(s.url, "erin", "GET", "/b");
      assert.deepEqual(await canOf(s, "erin"), [...MEMBER_CAN]);
      assert.ok((await canOf(s, "dave")).includes("manage"));
      // dave widens it again on purpose; another start with the flag still on does not narrow it a second time.
      const g = (await call(s.url, "dave", "GET", "/b/old/grants")).data.grants;
      const g1 = g.find((x: { id: string }) => x.id === "g1");
      assert.ok(g1);
      assert.equal(
        (
          await call(s.url, "dave", "POST", "/b/old/grants/g1/update", {
            can: { "*": "all" },
          })
        ).status,
        200,
      );
      const { dataDir } = s;
      await s.stop();
      const again = await testServer({
        dataDir,
        github: {
          GATEWAY_DEFAULT_WORKSPACE: "old",
          GATEWAY_NARROW_DEFAULT_BOARD: "true",
          GATEWAY_DEFAULT_MANAGERS: "dave",
        },
      });
      try {
        await call(again.url, "erin", "GET", "/b");
        assert.ok(
          (await canOf(again, "erin")).includes("manage"),
          "done once: it is not narrowed again",
        );
      } finally {
        await again.stop();
      }
    } finally {
      s.cleanup();
    }
  });

  test("the narrowing leaves a starting grant somebody edited as it is", async () => {
    const s = await aged({
      touched: true,
      again: {
        GATEWAY_NARROW_DEFAULT_BOARD: "1",
        GATEWAY_DEFAULT_MANAGERS: "dave",
      },
    });
    try {
      await call(s.url, "erin", "GET", "/b");
      assert.ok(
        (await canOf(s, "erin")).includes("manage"),
        "refused: the board's people already decided",
      );
      assert.ok(
        !(await canOf(s, "dave")).length ||
          (await canOf(s, "dave")).includes("manage"),
      );
    } finally {
      await stopped(s);
    }
  });
});

describe("an agent's token does not change who may do what", () => {
  test("403 person_only on grants and on a sync, while its own work is untouched", async () => {
    const s = await testServer();
    try {
      assert.equal(
        (await call(s.url, "alice", "POST", "/b", { name: "agents" })).status,
        201,
      );
      const lock = { principals: [{ kind: "everyone" }], can: { "*": [] } };
      // A person (alice) is the board's creator: they change grants, their agent does not, on any grant route.
      const grant = await call(
        s.url,
        "alice.pod",
        "POST",
        "/b/agents/grants",
        lock,
      );
      assert.equal(grant.status, 403);
      assert.equal(grant.data.error.code, "person_only");
      for (const [method, p, body] of [
        ["POST", "/b/agents/grants/batch", { grants: [lock] }],
        ["POST", "/b/agents/grants/g1/update", { can: { "*": [] } }],
        ["POST", "/b/agents/grants/g1/revoke", {}],
        ["POST", "/b/agents/syncs", { url: "https://elsewhere.example/b/x" }],
        ["POST", "/b/agents/syncs/1/remove", {}],
        [
          "POST",
          "/b/agents/watchers",
          {
            name: "w",
            channel: "dev",
            sync: [{ url: "https://elsewhere.example/b/x" }],
          },
        ],
      ] as [string, string, object][]) {
        const r = await call(s.url, "alice.pod", method, p, body);
        assert.equal(r.status, 403, `${method} ${p}`);
        assert.equal(r.data.error.code, "person_only", `${method} ${p}`);
      }
      assert.equal(
        (await call(s.url, "alice.pod", "GET", "/b/agents/grants")).status,
        200,
        "reading them is allowed",
      );
      assert.equal(
        (
          await call(s.url, "alice.pod", "POST", "/b/agents/messages", {
            channel: "dev",
            text: "its own work",
          })
        ).status,
        201,
      );
      const watch = await call(
        s.url,
        "alice.pod",
        "POST",
        "/b/agents/watchers",
        { name: "plain", channel: "dev" },
      );
      assert.notEqual(
        watch.status,
        403,
        "a watcher that syncs nothing is the agent's own business",
      );
      assert.equal(
        (await call(s.url, "alice", "POST", "/b/agents/grants", lock)).status,
        200,
        "the person still can",
      );
    } finally {
      await stopped(s);
    }
  });
});

// ---- the sign-in gateway --------------------------------------------------------------------------------------------

const PEOPLE = ["octo", "hubot", "mona", "zed"];
const USERS = Object.fromEntries(
  PEOPLE.map((login, i) => [`ghp_${login}`, { login, id: 3001 + i }]),
);

const tokenOf = async (url: string, login: string) => {
  const r = await fetch(`${url}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token: `ghp_${login}` }),
  });
  assert.equal(r.status, 201, `${login} signs in`);
  return (await r.text().then(JSON.parse)).token;
};

async function gateway({
  orgs,
  teams = {},
  github = {},
  withApp = true,
}: {
  orgs: Record<string, string[]>;
  teams?: Record<string, string[]>;
  github?: Record<string, string>;
  withApp?: boolean;
}) {
  const { privateKey, publicKey } = appKeys();
  const APP = {
    id: 6000 + Math.floor(Math.random() * 1000),
    publicKey,
    installations: {},
    orgInstallations: { acme: 7 },
    permissions: {},
    teams,
  };
  const gh = await fakeGithub({ users: USERS, orgs, app: APP });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      ...(withApp ? { GATEWAY_GITHUB_APP_ID: String(APP.id) } : {}),
      GATEWAY_ACCESS_RECHECK_S: "10",
      GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
      ...github,
    },
    secrets: withApp
      ? {
          GATEWAY_GITHUB_APP_KEY: privateKey,
          GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
        }
      : { GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!" },
  });
  return {
    gh,
    s,
    async stop() {
      await stopped(s);
      await gh.close();
    },
  };
}
const messages = async (
  url: string,
  token: string,
  board: string,
  channel: string,
) =>
  (
    await call(
      url,
      token,
      "GET",
      `/b/${board}/messages?channel=${channel}&limit=50`,
    )
  ).data?.messages?.map((m: { text: unknown }) => m.text) ?? [];

describe("a scheduled send asks again whether its creator is admitted", () => {
  test("removed from the team: nothing is posted; still in it: the send is made; signed out: nothing is posted", async () => {
    const teams = { "acme/platform": ["octo", "hubot"] };
    const g = await gateway({
      orgs: { acme: ["octo", "hubot", "mona"] },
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
      );
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "plain" })).status,
        201,
      );
      const at = { in: "13s" };
      assert.equal(
        (
          await call(url, octo, "POST", "/b/platform/schedules", {
            channel: "dev",
            text: "gone",
            ...at,
          })
        ).status,
        201,
      );
      assert.equal(
        (
          await call(url, hubot, "POST", "/b/platform/schedules", {
            channel: "dev",
            text: "stays",
            ...at,
          })
        ).status,
        201,
      );
      assert.equal(
        (
          await call(url, mona, "POST", "/b/plain/schedules", {
            channel: "dev",
            text: "signed out",
            ...at,
          })
        ).status,
        201,
      );
      assert.equal(
        (
          await call(url, mona, "POST", "/b/plain/schedules", {
            channel: "dev",
            text: "kept",
            ...at,
          })
        ).status,
        201,
      );
      // octo leaves the team; mona signs out of the token the first send was made with.
      teams["acme/platform"] = ["hubot"];
      assert.equal((await call(url, mona, "POST", "/auth/logout")).status, 200);
      const mona2 = await tokenOf(url, "mona");
      await sleep(15_500);
      assert.deepEqual(
        await messages(url, hubot, "platform", "dev"),
        ["stays"],
        "octo's send was not made, hubot's was",
      );
      assert.deepEqual(
        await messages(url, mona2, "plain", "dev"),
        [],
        "a token signed out takes its schedules with it: both were made with that one",
      );
    } finally {
      await g.stop();
    }
  });
});

describe("a board tied to a team, and the workspace feeds", () => {
  test("no caller at all is 401 on a team's board, and the frontend's own ticket call is not turned away", async () => {
    const g = await gateway({
      orgs: { acme: PEOPLE },
      teams: { "acme/platform": ["octo"] },
      github: {
        GATEWAY_GITHUB_ORG: "acme",
      },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const made = await call(url, octo, "POST", "/b", {
        name: "platform",
        team: "acme/platform",
      });
      assert.equal(made.status, 201);
      for (const p of [
        "/b/platform",
        "/b/platform/me",
        "/b/platform/messages?channel=dev",
        "/b/platform/grants",
      ]) {
        const r = await call(url, null, "GET", p);
        assert.equal(r.status, 401, p);
        assert.equal(r.data.error.code, "unauthorized", p);
      }
      assert.equal(
        (
          await call(url, null, "POST", "/b/platform/messages", {
            channel: "dev",
            text: "x",
          })
        ).status,
        401,
      );
      const ticket = await call(
        url,
        null,
        "POST",
        "/b/platform/x/frontends/session",
        { ticket: "nope" },
      );
      assert.equal(
        ticket.status,
        400,
        "answered by the frontends' own route, not refused for having no caller",
      );
    } finally {
      await g.stop();
    }
  });

  test("a reader limited to some channels is refused the feeds that carry every channel, and reads the rest", async () => {
    const g = await gateway({
      orgs: { acme: PEOPLE },
      github: { GATEWAY_GITHUB_ORG: "acme" },
    });
    try {
      const { url } = g.s;
      const octo = await tokenOf(url, "octo");
      const hubot = await tokenOf(url, "hubot");
      const mona = await tokenOf(url, "mona");
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "scoped-ws" })).status,
        201,
      );
      const grants = (await call(url, octo, "GET", "/b/scoped-ws/grants")).data
        .grants;
      for (const x of grants.filter((y: { principals: { kind: string }[] }) =>
        y.principals.some(
          (p: { kind: string }) =>
            p.kind === "all-users" || p.kind === "all-projects",
        ),
      )) {
        assert.equal(
          (
            await call(
              url,
              octo,
              "POST",
              `/b/scoped-ws/grants/${x.id}/revoke`,
              {},
            )
          ).status,
          200,
        );
      }
      assert.equal(
        (
          await call(url, octo, "POST", "/b/scoped-ws/grants", {
            principals: [{ kind: "user", userId: "hubot" }],
            can: { "dev/": ["read", "post"] },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await call(url, octo, "POST", "/b/scoped-ws/grants", {
            principals: [{ kind: "user", userId: "mona" }],
            can: { "*": ["read"] },
          })
        ).status,
        200,
      );
      for (const p of [
        "/w/scoped-ws/activity",
        "/w/scoped-ws/overview",
        "/w/scoped-ws/events",
      ]) {
        const limited = await call(url, hubot, "GET", p);
        assert.equal(limited.status, 403, p);
        assert.equal(limited.data.code, "channel_scoped", p);
        assert.equal(
          (await call(url, mona, "GET", p)).status,
          200,
          `${p}: read on every channel is enough`,
        );
        assert.equal((await call(url, octo, "GET", p)).status, 200, p);
      }
      assert.equal(
        (await call(url, hubot, "GET", "/w/scoped-ws")).status,
        200,
        "the rest of the workspace is theirs as before",
      );
      assert.equal(
        (await call(url, hubot, "GET", "/w/scoped-ws/summary")).status,
        200,
      );
      assert.equal(
        (await call(url, hubot, "GET", "/w/scoped-ws/agents")).status,
        200,
      );
      await assert.rejects(
        wsClient(url, "scoped-ws", { agent: "hubot", token: hubot }).opened,
      );
    } finally {
      await g.stop();
    }
  });
});

describe("when the gateway asks GitHub again after sign-in", () => {
  const env = (
    extra: Record<string, string> | { GATEWAY_GITHUB_ORG: string },
  ) => ({
    GATEWAY_AUTH: "github",
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.x",
    ...extra,
  });
  test("the policy says which gates are asked again and which answer stands until the token runs out", () => {
    const orgOnly = accessRecheckPolicy(env({ GATEWAY_GITHUB_ORG: "acme" }));
    assert.equal(orgOnly.gated, true);
    assert.deepEqual(orgOnly.reasked, []);
    assert.deepEqual(
      orgOnly.standsAtSignIn,
      ["membership of acme"],
      "an organisation with no App is a gate at sign-in only",
    );
    assert.equal(orgOnly.recheckS, 600);
    assert.equal(orgOnly.ceilingH, 24);
    assert.match(orgOnly.summary, /install the GitHub App/);
    const repo = accessRecheckPolicy(
      env({
        GATEWAY_GITHUB_REPOS: "acme/app",
        GATEWAY_ACCESS_RECHECK_S: "30",
        GATEWAY_ACCESS_UNKNOWN_MS: "7200000",
        GATEWAY_GITHUB_USERS: "octo",
      }),
    );
    assert.deepEqual(repo.reasked, [
      "the user list (read on every request)",
      "push access to acme/app",
    ]);
    assert.deepEqual(repo.standsAtSignIn, []);
    assert.equal(repo.recheckS, 30);
    assert.equal(repo.ceilingH, 2);
    assert.equal(accessRecheckPolicy({}).gated, false);
  });

  test("an organisation with no App: a person who left it keeps the token; with the App: refused at the recheck", async () => {
    const orgs = { acme: ["octo"] };
    const noApp = await gateway({
      orgs,
      github: { GATEWAY_GITHUB_ORG: "acme" },
      withApp: false,
    });
    try {
      const token = await tokenOf(noApp.s.url, "octo");
      orgs.acme = [];
      await sleep(10_500);
      assert.equal(
        (await call(noApp.s.url, token, "GET", "/auth/whoami")).status,
        200,
        "the sign-in answer stands: the organisation cannot be asked",
      );
      assert.match(
        noApp.s.log,
        /gateway\.access_recheck/,
        "and the gateway said so at start",
      );
      assert.match(noApp.s.log, /install the GitHub App/);
    } finally {
      await noApp.stop();
    }
    const orgs2 = { acme: ["octo"] };
    const withApp = await gateway({
      orgs: orgs2,
      github: { GATEWAY_GITHUB_ORG: "acme" },
    });
    try {
      const token = await tokenOf(withApp.s.url, "octo");
      orgs2.acme = [];
      await sleep(10_500);
      assert.equal(
        (await call(withApp.s.url, token, "GET", "/auth/whoami")).status,
        403,
        "asked again with the App: refused",
      );
    } finally {
      await withApp.stop();
    }
  });
});

describe("a credential in what an agent writes is not kept", () => {
  // Made here, never written out: a key of the real shape in a file is what the credential scan refuses.
  const KEY = `ghp_${"aB3dE5gH7j".repeat(3)}Kq9ZtR`;
  const SAID = `I used ${KEY} to push.`;
  const KEPT = "I used ghp_[redacted] to push.";

  test("post, reply, edit, task, tasks, result, reason and a scheduled send: redacted for an agent, as written for a person", async () => {
    const s = await testServer();
    try {
      assert.equal(
        (await call(s.url, "alice", "POST", "/b", { name: "keys" })).status,
        201,
      );
      const b = (
        who: string | undefined,
        method: string,
        p: string,
        body?: unknown,
      ) => call(s.url, who!, method, `/b/keys${p}`, body);
      const textOf = async (id: string) =>
        (await b("alice", "GET", `/messages/${id}`)).data.message.text;
      for (const [who, kept] of [
        ["alice.pod", KEPT],
        ["alice", SAID],
      ]) {
        const post = await b(who, "POST", "/messages", {
          channel: "dev",
          text: SAID,
        });
        assert.equal(post.status, 201);
        assert.equal(
          post.data.message.text,
          kept,
          `${who}: the answer says what was kept`,
        );
        const root = post.data.message.id;
        assert.equal(await textOf(root), kept, `${who}: a post`);
        const reply = await b(who, "POST", "/messages", {
          re: root,
          text: SAID,
        });
        assert.equal(await textOf(root), kept);
        assert.equal(
          (await b("alice", "GET", `/messages/${root}`)).data.replies.find(
            (r: { id: unknown }) => r.id === reply.data.message.id,
          ).text,
          kept,
          `${who}: a reply`,
        );
        const plain = (
          await b(who, "POST", "/messages", { channel: "dev", text: "a word" })
        ).data.message.id;
        assert.equal(
          (await b(who, "POST", `/messages/${plain}/edit`, { text: SAID }))
            .status,
          200,
        );
        assert.equal(await textOf(plain), kept, `${who}: an edit`);

        const task = await b(who, "POST", "/tasks", {
          channel: "work",
          text: SAID,
        });
        assert.equal(await textOf(task.data.task.id), kept, `${who}: a task`);
        const claim = (
          await b(who, "POST", `/tasks/${task.data.task.id}/claim`, {})
        ).data.claim;
        assert.equal(
          (
            await b(who, "POST", `/tasks/${task.data.task.id}/complete`, {
              ...claim,
              result: SAID,
            })
          ).status,
          200,
        );
        const batch = await b(who, "POST", "/tasks/batch", {
          channel: "work",
          tasks: [{ text: SAID }, { text: "plain" }],
        });
        assert.ok(
          [200, 201].includes(batch.status),
          JSON.stringify(batch.data),
        );
        const failing = (
          await b(who, "POST", "/tasks", { channel: "work", text: "to fail" })
        ).data.task.id;
        const held = (await b(who, "POST", `/tasks/${failing}/claim`, {})).data
          .claim;
        assert.equal(
          (
            await b(who, "POST", `/tasks/${failing}/fail`, {
              ...held,
              reason: SAID,
            })
          ).status,
          200,
        );
        const later = await b(who, "POST", "/schedules", {
          channel: "later",
          text: SAID,
          at: new Date(Date.now() + 3600_000).toISOString(),
        });
        assert.ok(
          [200, 201].includes(later.status),
          JSON.stringify(later.data),
        );
        // Everything the board holds of it: the messages, the tasks, the log, what is still to be sent.
        const all = JSON.stringify([
          await b("alice", "GET", "/events?last=200"),
          await b("alice", "GET", "/tasks?channel=work"),
          await b("alice", "GET", "/schedules"),
        ]);
        if (who === "alice.pod")
          assert.ok(
            !all.includes(KEY),
            "nothing the agent wrote holds the key",
          );
        else
          assert.ok(
            all.includes(KEY),
            "what a person wrote is kept as they wrote it",
          );
      }
    } finally {
      await stopped(s);
    }
  });

  test("a hook's words are an agent's; what a person writes through a page they signed in to is theirs", async () => {
    const board = await serveBoard({ name: "pages" });
    try {
      const text = async (profile: string) =>
        (
          await board
            .as("alice", { "x-board-profile": profile })
            .post("dev", SAID)
        ).text;
      assert.equal(await text("ci"), KEPT);
      assert.equal(await text("web-notes-example-com"), SAID);
    } finally {
      await board.close();
    }
  });

  test("an agent's post sent twice with one id is still one post, and what it ordinarily writes is kept to the letter", async () => {
    const s = await testServer();
    try {
      assert.equal(
        (await call(s.url, "alice", "POST", "/b", { name: "keys" })).status,
        201,
      );
      const b = (
        method: string,
        p: string,
        body: { channel: string; text: string },
      ) => call(s.url, "alice.pod", method, `/b/keys${p}`, body);
      const body = { channel: "dev", text: SAID, id: "gw.test.once" };
      const one = await b("POST", "/messages", body);
      const two = await b("POST", "/messages", body);
      assert.equal(
        two.data.message?.id,
        one.data.message.id,
        JSON.stringify(two.data),
      );
      assert.equal(two.data.message.text, KEPT);
      const prose =
        'Pass the bearer token in the header; see /issues?state=open and `sk-learn-contrib-tools`.\n\n```sh\ncurl -H "authorization: Bearer $BOARD_TOKEN"\n```\n';
      assert.equal(
        (await b("POST", "/messages", { channel: "dev", text: prose })).data
          .message.text,
        prose,
      );
    } finally {
      await stopped(s);
    }
  });
});
