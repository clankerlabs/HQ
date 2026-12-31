// `coordinator board ...`: this CLI's own three verbs, and every other verb handed to the
// upstream board CLI with the board's URL and the caller's gateway identity.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import {
  parseBoardArgs,
  findBoardCli,
  boardVersion,
} from "@clankerlabs/coordinator/commands/board";
import { openName } from "@clankerlabs/coordinator/client/identity";
import { tempDir } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, fakeGithub, CLI } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
let home: string;
before(async () => {
  srv = await testServer({
    github: {
      GATEWAY_DEFAULT_WORKSPACE: "Team-Space",
      GATEWAY_DEFAULT_MANAGERS: "zed",
    },
  });
  home = tempDir("cb-board-cli-");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  rmSync(home, { recursive: true, force: true });
});

// The CLI runs as a child process and is waited for without blocking this one, so the
// test's own fake services (a fake GitHub, a fake agent) keep answering while it runs.
function gateway(args: string[], env = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd: home,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: home,
          GATEWAY_SERVER: srv.url,
          NO_COLOR: "1",
          ...env,
        },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, out, err }));
    },
  );
}

test("our options are read after `board`, before the upstream verb; the verb's own words are left alone", () => {
  const passed = parseBoardArgs([
    "--server",
    "http://s",
    "--board=ops",
    "post",
    "dev",
    "hi",
    "--as",
    "claude",
    "--board",
    "x",
  ]);
  assert.deepEqual({ ...passed.own }, { server: "http://s", board: "ops" });
  assert.deepEqual(passed.args, [
    "post",
    "dev",
    "hi",
    "--as",
    "claude",
    "--board",
    "x",
  ]);
  const empty = parseBoardArgs([]);
  assert.deepEqual([{ ...empty.own }, empty.args], [{}, []]);
  assert.deepEqual(
    { ...parseBoardArgs(["--quiet", "read"]).own },
    { quiet: true },
  );
  assert.throws(() => parseBoardArgs(["--board"]), /--board needs a value/);
  assert.throws(
    () => parseBoardArgs(["review", "frob"]),
    /unknown verb: board review frob/,
  );
  assert.equal(openName("Alice@laptop"), "Alice");
  assert.equal(openName("alice.code_review"), "alice.code_review");
  assert.equal(openName("we ird"), "we-ird");
  assert.ok(findBoardCli(), "the upstream CLI is this package's dependency");
  assert.match(boardVersion(), /^\d+\.\d+\.\d+$/);
});

test("the default board exists from the first start, named for the workspace, and the named manager manages it", async () => {
  const list = await gateway(["board", "list"], { GATEWAY_AGENT: "alice" });
  assert.equal(list.code, 0, list.err);
  assert.deepEqual(
    list.out
      .trim()
      .split("\n")
      .map((l: string) => JSON.parse(l))
      .map((b: { name: unknown; creator: unknown }) => [b.name, b.creator]),
    [["team-space", null]],
  );
  // No --board: the workspace's name, whatever its case.
  const url = await gateway(["board", "url"], {
    GATEWAY_WORKSPACE: "Team-Space",
  });
  assert.equal(url.out.trim(), `${srv.url}/b/team-space`);
  const me = await (
    await fetch(`${srv.url}/b/team-space/me`, {
      headers: { authorization: "Bearer zed" },
    })
  )
    .text()
    .then(JSON.parse);
  assert.ok(me.can["*"].includes("manage"));
  const other = await (
    await fetch(`${srv.url}/b/team-space/me`, {
      headers: { authorization: "Bearer yan" },
    })
  )
    .text()
    .then(JSON.parse);
  assert.ok(
    !other.can["*"].includes("manage"),
    "everyone else uses it and does not manage it",
  );
});

test("create, then the upstream verbs as this caller", async () => {
  const made = await gateway(["board", "create", "ops"], {
    GATEWAY_AGENT: "alice",
  });
  assert.equal(made.code, 0, made.err);
  assert.equal(JSON.parse(made.out).created, true);
  assert.equal(
    (await gateway(["board", "create"], { GATEWAY_AGENT: "alice" })).code,
    2,
  );
  assert.equal(
    (
      await gateway(["board", "create", "Not Valid"], {
        GATEWAY_AGENT: "alice",
      })
    ).code,
    1,
  );

  const who = await gateway(["board", "--board", "ops", "whoami"], {
    GATEWAY_AGENT: "alice",
  });
  assert.equal(who.code, 0, who.err);
  assert.match(who.out, /alice \(gateway:user:alice\)/);
  assert.match(who.out, new RegExp(`${srv.url}/b/ops`));
  // The board from the environment, the verb's own flags passed through untouched.
  const env = { GATEWAY_AGENT: "alice", GATEWAY_BOARD: "ops" };
  assert.equal(
    (await gateway(["board", "post", "dev", "from coordinator board"], env))
      .code,
    0,
  );
  assert.equal(
    (
      await gateway(
        ["board", "post", "dev", "as a profile", "--as", "fixer"],
        env,
      )
    ).code,
    0,
  );
  // An agent's identity is its token's, here the open server's name for it.
  assert.equal(
    (
      await gateway(["board", "post", "dev", "from the agent"], {
        GATEWAY_AGENT: "alice.claude",
        GATEWAY_BOARD: "ops",
      })
    ).code,
    0,
  );
  const read = await gateway(["board", "read", "dev", "--json"], {
    GATEWAY_AGENT: "bob",
    GATEWAY_BOARD: "ops",
  });
  assert.equal(read.code, 0, read.err);
  // Every message in the answer, wherever the upstream's JSON nests it: its text and who wrote it.
  const seen = new Map();
  const walk = (v: Json) => {
    if (!v || typeof v !== "object") return;
    if (typeof v.text === "string" && typeof v.by?.actor === "string")
      seen.set(v.text, v.by.actor);
    for (const child of Object.values(v)) walk(child);
  };
  walk(JSON.parse(read.out));
  assert.deepEqual([...seen].sort(), [
    ["as a profile", "gateway:user:alice+fixer"],
    ["from coordinator board", "gateway:user:alice"],
    ["from the agent", "gateway:user:alice+claude"],
  ]);
  // A task end to end, with the upstream's own verbs.
  assert.equal(
    (
      await gateway(
        ["board", "tasks", "create", "work", "review the plan"],
        env,
      )
    ).code,
    0,
  );
  // The next ready task of one's own owner: alice's agent takes what alice queued.
  const claimed = await gateway(
    ["board", "tasks", "claim", "--ready", "work", "--json"],
    { GATEWAY_AGENT: "alice.claude", GATEWAY_BOARD: "ops" },
  );
  assert.equal(claimed.code, 0, claimed.err);
  assert.match(claimed.out, /review the plan/);
  // The upstream's exit codes come back as they are: a board that is not there is a failure.
  assert.notEqual(
    (
      await gateway(["board", "--board", "nope", "whoami"], {
        GATEWAY_AGENT: "alice",
      })
    ).code,
    0,
  );
  // No verb is its help.
  const help = await gateway(["board"], env);
  assert.equal(help.code, 0);
  assert.match(help.out + help.err, /post/);
});

test("signed in, the gateway token is the identity and never appears on a command line", async () => {
  const gh = await fakeGithub({
    users: { ghp_octo: { login: "OctoCat", id: 1001 } },
    orgs: { clankerlabs: ["OctoCat"] },
  });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
  try {
    const minted = await (
      await fetch(`${s.url}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ github_token: "ghp_octo" }),
      })
    )
      .text()
      .then(JSON.parse);
    const env = { GATEWAY_SERVER: s.url, GATEWAY_TOKEN: minted.token };
    assert.equal((await gateway(["board", "create", "signed"], env)).code, 0);
    const who = await gateway(["board", "--board", "signed", "whoami"], env);
    assert.equal(who.code, 0, who.err);
    assert.match(who.out, /octocat \(gateway:user:octocat\)/);
    assert.ok(
      !who.out.includes(minted.token) && !who.err.includes(minted.token),
    );
    // Without a token a signed-in server knows nobody.
    assert.notEqual(
      (
        await gateway(["board", "--board", "signed", "whoami"], {
          GATEWAY_SERVER: s.url,
        })
      ).code,
      0,
    );
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});

// `board task create --wait` and `board task complete --body`: work handed to an agent, and its answer back.
test("task create --wait prints the body another client completes the task with", async () => {
  assert.equal(
    (await gateway(["board", "create", "waits"], { GATEWAY_AGENT: "alice" }))
      .code,
    0,
  );
  const lead = { GATEWAY_AGENT: "alice", GATEWAY_BOARD: "waits" };
  const worker = { GATEWAY_AGENT: "alice.claude", GATEWAY_BOARD: "waits" };
  const waiting = gateway(
    [
      "board",
      "task",
      "create",
      "work",
      "summarise the plan",
      "--to",
      "claude",
      "--wait",
      "--timeout",
      "30",
      "--json",
    ],
    lead,
  );
  // The worker takes what is assigned to it, once it is on the board, and finishes it with a body.
  let claimed!: Awaited<ReturnType<typeof gateway>>;
  for (let i = 0; i < 50; i++) {
    claimed = await gateway(
      ["board", "tasks", "claim", "--ready", "work", "--json"],
      worker,
    );
    if (claimed.code === 0 && /summarise the plan/.test(claimed.out)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.match(claimed.out, /summarise the plan/, claimed.err);
  const id =
    /"id":\s*"(\d+)"/.exec(claimed.out)?.[1] ?? /#(\d+)/.exec(claimed.out)?.[1];
  assert.ok(id, claimed.out);
  const body = `line one\nline two ${"é".repeat(2000)}`;
  const done = await gateway(
    ["board", "task", "complete", id, "--body", body],
    worker,
  );
  assert.equal(done.code, 0, done.err);
  const got = await waiting;
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(JSON.parse(got.out), { id, state: "completed", body });
});

test("task create --wait ends non-zero on a failed task, and 124 on a timeout", async () => {
  const lead = { GATEWAY_AGENT: "alice", GATEWAY_BOARD: "waits" };
  const worker = { GATEWAY_AGENT: "alice.claude", GATEWAY_BOARD: "waits" };
  // Nobody takes it: the wait runs out.
  const t0 = Date.now();
  const slow = await gateway(
    [
      "board",
      "task",
      "create",
      "idle",
      "nobody takes this",
      "--to",
      "claude",
      "--wait",
      "--timeout",
      "1",
    ],
    lead,
  );
  assert.equal(slow.code, 124, slow.err);
  assert.match(slow.err, /timed out after 1s/);
  assert.ok(Date.now() - t0 < 15000);
  // A task the worker fails ends the wait with 1 and says why.
  const waiting = gateway(
    [
      "board",
      "task",
      "create",
      "fails",
      "break it",
      "--to",
      "claude",
      "--wait",
      "--timeout",
      "30",
    ],
    lead,
  );
  let id;
  for (let i = 0; i < 50 && !id; i++) {
    const c = await gateway(
      ["board", "tasks", "claim", "--ready", "fails", "--json"],
      worker,
    );
    id = c.code === 0 ? /#?"?id"?:?\s*"?(\d+)/.exec(c.out)?.[1] : undefined;
    if (!id) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(id);
  assert.equal(
    (await gateway(["board", "tasks", "fail", id, "no database"], worker)).code,
    0,
  );
  const got = await waiting;
  assert.equal(got.code, 1, got.err);
  assert.match(got.err, /failed: no database/);
  // Misuse is 2.
  assert.equal(
    (await gateway(["board", "task", "create", "work"], lead)).code,
    2,
  );
  assert.equal(
    (
      await gateway(
        ["board", "task", "create", "work", "x", "--timeout", "5"],
        lead,
      )
    ).code,
    2,
  );
});

test("a completion body over 64 KB is refused, by the CLI and by the gateway", async () => {
  const worker = { GATEWAY_AGENT: "alice.claude", GATEWAY_BOARD: "waits" };
  const lead = { GATEWAY_AGENT: "alice", GATEWAY_BOARD: "waits" };
  const made = await gateway(
    [
      "board",
      "task",
      "create",
      "cap",
      "big answer",
      "--to",
      "claude",
      "--json",
    ],
    lead,
  );
  assert.equal(made.code, 0, made.err);
  const id = JSON.parse(made.out).id;
  const claim = await (
    await fetch(`${srv.url}/b/waits/tasks/${id}/claim`, {
      method: "POST",
      headers: {
        authorization: "Bearer alice.claude",
        "content-type": "application/json",
      },
      body: "{}",
    })
  )
    .text()
    .then(JSON.parse);
  const complete = (result: string) =>
    fetch(`${srv.url}/b/waits/tasks/${id}/complete`, {
      method: "POST",
      headers: {
        authorization: "Bearer alice.claude",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        epoch: claim.claim.epoch,
        token: claim.claim.token,
        result,
      }),
    });
  // The gateway: 64 KB exactly is kept, one byte more is a 400 that says so.
  const over = await complete("x".repeat(64 * 1024 + 1));
  assert.equal(over.status, 400);
  assert.match(
    (await over.text().then(JSON.parse)).error.message,
    /at most 65,536 bytes/,
  );
  // The CLI says it before sending anything.
  const cli = await gateway(
    ["board", "task", "complete", id, "--body", "x".repeat(64 * 1024 + 1)],
    worker,
  );
  assert.equal(cli.code, 2);
  assert.match(cli.err, /at most 65,536 bytes/);
  const exact = await complete("y".repeat(64 * 1024));
  assert.equal(exact.status, 200);
  const read = await (
    await fetch(`${srv.url}/b/waits/messages/${id}`, {
      headers: { authorization: "Bearer alice" },
    })
  )
    .text()
    .then(JSON.parse);
  assert.equal(read.message.task.result.length, 64 * 1024);
});
