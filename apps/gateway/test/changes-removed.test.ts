// The working-tree diffs a pod's agent used to report (`PUT/GET /agents/:id/changes`, `GET /review`)
// are gone: a working tree mid-edit has no base and moves under its reader. An older client or pod that
// still calls those routes is told so in the standard error shape, and a workspace that still holds
// the old table (and the feed lines it made) loses them when it starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { client, testServer } from "./helpers.ts";

const SHA = (n: number) => n.toString(16).padStart(40, "0");

test("the removed routes answer 404 not_found in the standard error shape, and the route list does not name them", async () => {
  const s = await testServer();
  try {
    const api = client(s.url, "gone-changes");
    await api("POST", "/agents/alice.pod/heartbeat?as=alice", {
      repos: { api: { head: SHA(1), branch: "main", status: "synced" } },
    });
    for (const [method, p, body] of [
      ["GET", "/agents/alice.pod/changes"],
      [
        "PUT",
        "/agents/alice.pod/changes?as=alice",
        {
          repos: {
            api: {
              files: [{ path: "a.js", status: "M", added: 1, removed: 0 }],
              patch: "+x\n",
              commits: [],
            },
          },
        },
      ],
      ["GET", "/review"],
    ] as [string, string, object?][]) {
      const r = await api(method, p, body);
      assert.equal(r.status, 404, `${method} ${p}`);
      assert.equal(r.data.code, "not_found", `${method} ${p}`);
      assert.equal(typeof r.data.detail, "string", `${method} ${p}`);
      assert.equal(r.data.error, r.data.detail, `${method} ${p}`);
    }
    const { routes } = await (await fetch(`${s.url}/help`))
      .text()
      .then(JSON.parse);
    assert.ok(
      routes.length > 10 &&
        !routes.some((line: string) => /\/changes\b|\/review\b/.test(line)),
      "the route list names none of them",
    );
    const alice = (await api("GET", "/agents")).data.find(
      (a: { id: string }) => a.id === "alice.pod",
    );
    assert.equal(
      "changes" in alice.repos.api,
      false,
      "an agent's repositories carry no diff summary",
    );
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("a workspace that still holds the old table drops it, and the feed lines it made, when it starts", async () => {
  const s = await testServer();
  const dataDir = s.dataDir;
  try {
    const api = client(s.url, "old-cell");
    await api("PUT", "/repos/api", { url: "https://example.com/u.git" });
    await s.stop();
    // The cell as an older gateway left it: the table, a row in it, and a feed line about it.
    const objects = path.join(dataDir, "objects", "clankbase-workspace");
    const file = readdirSync(objects)
      .filter((f) => f.endsWith(".sqlite"))
      .map((f) => path.join(objects, f))
      .find((f) => {
        const db = new DatabaseSync(f, { readOnly: true });
        try {
          return (
            db
              .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'repos'",
              )
              .get() &&
            db.prepare("SELECT 1 FROM repos WHERE name = 'api'").get()
          );
        } finally {
          db.close();
        }
      });
    assert.ok(file, "the workspace's database is on disk");
    let db = new DatabaseSync(file);
    // Written before the steps of its schema were numbered, so without what the later steps add.
    db.exec("DROP TABLE _sql_schema_migrations");
    db.exec("DROP TABLE review_decisions; DROP TABLE review_views");
    db.exec(
      "CREATE TABLE agent_changes (agent TEXT NOT NULL, repo TEXT NOT NULL, changes TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (agent, repo))",
    );
    db.prepare(
      "INSERT INTO agent_changes VALUES ('alice.pod', 'api', ?, 1)",
    ).run(
      JSON.stringify({ files: [{ path: "a.js" }], patch: "+x\n", commits: [] }),
    );
    db.prepare(
      "INSERT INTO events (ts, type, data) VALUES (?, 'agent.changes', ?)",
    ).run(
      Date.now(),
      JSON.stringify({
        agent: "alice.pod",
        repo: "api",
        changes: { files: 1, added: 1, removed: 0, commits: 0 },
        files: ["a.js"],
      }),
    );
    db.close();

    const s2 = await testServer({ dataDir });
    try {
      const api2 = client(s2.url, "old-cell");
      const feed = (await api2("GET", "/activity?limit=200")).data.events;
      assert.ok(
        feed.some((e: { type: string }) => e.type === "repo.added"),
        "the feed is still there",
      );
      assert.equal(
        feed.some((e: { type: string }) => e.type === "agent.changes"),
        false,
        "without the removed lines",
      );
      const all = (await api2("GET", "/events?since=0")).data.events;
      assert.equal(
        all.some((e: { type: string }) => e.type === "agent.changes"),
        false,
        "the event log does not hold them either",
      );
    } finally {
      await s2.stop();
    }
    db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_changes'",
          )
          .get(),
        undefined,
        "the table is dropped",
      );
      assert.ok(
        db.prepare("SELECT 1 FROM repos WHERE name = 'api'").get(),
        "and the rest is kept",
      );
    } finally {
      db.close();
    }
  } finally {
    s.cleanup();
  }
});
