import test from "node:test";
import assert from "node:assert/strict";

import type { ActivityData, ActivityEvent } from "../src/api/answers.ts";
import { type FeedLine, describe, feed } from "../src/team/activity.ts";

const name = (id: string): string => (id === "ada.pod" ? "Claude Code" : id);
const opts = { name, me: "bob" };
// Events as the gateway sends them: a type reads its own fields, and a few it no longer sends come along.
const ev = (
  type: string,
  data: Record<string, unknown>,
  seq = 1,
): ActivityEvent => ({ seq, ts: 1000, type, data: data as ActivityData });
/** A line that must be there. */
const must = (line: FeedLine | null): FeedLine => {
  assert.ok(line);
  return line;
};

test("a finished run reads as who, where, how long, its last steps and files -- never the conversation", () => {
  const d = must(
    describe(
      ev("agent.activity", {
        agent: "ada.pod",
        kind: "run.finished",
        where: "a direct message",
        asked_by: "ada",
        state: "done",
        steps: [
          { title: "Edit app.js", status: "done" },
          { title: "npm test", status: "failed" },
        ],
        duration_ms: 125_000,
        files: ["api/app.js"],
      }),
      opts,
    ),
  );
  assert.equal(d.text, "ada's Claude Code finished in a direct message");
  assert.equal(d.icon, "done");
  assert.equal(d.detail, "2m · 2 steps · 1 failed\n› Edit app.js\n✕ npm test");
  assert.deepEqual(d.files, ["api/app.js"]);
  const mine = must(
    describe(
      ev("agent.activity", {
        agent: "bob.pod",
        kind: "run.started",
        where: "a board thread",
        conversation: null,
        asked_by: "ada",
      }),
      opts,
    ),
  );
  assert.equal(
    mine.text,
    "Your bob.pod started work in a board thread for ada",
  );
  assert.equal(
    mine.link,
    undefined,
    "a line links nowhere: what was said stays on the board",
  );
  assert.equal(
    must(
      describe(
        ev("agent.activity", {
          agent: "ada.pod",
          kind: "run.finished",
          state: "failed",
          steps: [],
        }),
        opts,
      ),
    ).icon,
    "failed",
  );
});

test("pushes and repositories read as one line each; unknown events (a retired path claim and the retired working-tree changes among them) are dropped", () => {
  const lines = feed(
    [
      ev(
        "agent.changes",
        {
          agent: "ada.pod",
          repo: "api",
          changes: { files: 2, added: 3, removed: 1, commits: 0 },
          files: ["app.js", ".env"],
        },
        6,
      ),
      ev("agent.changes", { agent: "ada.pod", repo: "api", changes: null }, 5),
      ev(
        "claim.added",
        { agent: "ada.pod", repo: "api", path: "src", note: "refactor" },
        4,
      ),
      ev(
        "head",
        {
          agent: "bob.pod",
          repo: "api",
          branch: "main",
          sha: "abcdef1234",
          message: "fix",
        },
        3,
      ),
      ev("repo.added", { name: "api", branch: "main" }, 2),
      ev("chat.message", { message: {} }, 1),
    ],
    opts,
  );
  assert.deepEqual(
    lines.map((l) => l.text),
    ["Your bob.pod sent work to api (main)", "api was added (main)"],
  );
});

test("the default feed asks the gateway for what a person reads: runs, pushes and reviews -- never coordination", async () => {
  const { HEADLINE_TYPES } = await import("../src/team/activity.ts");
  assert.deepEqual(HEADLINE_TYPES.split(","), [
    "agent.activity",
    "head",
    "review.opened",
    "review.revised",
    "review.commented",
    "review.state",
  ]);
});

test("review events read as one line each that opens the review", () => {
  const lines = feed(
    [
      ev(
        "review.opened",
        {
          review: "rv_1",
          repo: "api",
          title: "Faster start",
          author: "ada",
          author_agent: "ada.pod",
          revision: 1,
          head: "abcdef1234",
          files: 2,
          added: 5,
          removed: 2,
        },
        6,
      ),
      ev(
        "review.revised",
        {
          review: "rv_1",
          revision: 2,
          head: "fedcba9876",
          by: "ada.pod",
          files: 1,
          added: 1,
          removed: 0,
        },
        5,
      ),
      ev(
        "review.commented",
        { review: "rv_1", by: "bob", comments: 3, ids: [1, 2, 3] },
        4,
      ),
      ev(
        "review.commented",
        { review: "rv_1", by: "bob", comment: 1, resolved: true },
        3,
      ),
      ev(
        "review.state",
        { review: "rv_1", state: "approved", previous: "open", by: "bob" },
        2,
      ),
      ev("review.state", { review: "rv_1", state: "merged", by: "bob" }, 1),
      ev(
        "review.state",
        { review: "rv_1", state: "open", decision: "approved", by: "cy" },
        0,
      ),
    ],
    opts,
  );
  assert.deepEqual(
    lines.map((l) => [l.icon, l.text, l.link]),
    [
      [
        "review",
        "ada's Claude Code asked for a review: Faster start (api)",
        "/reviews/rv_1",
      ],
      [
        "review",
        "ada's Claude Code added revision 2 to a review",
        "/reviews/rv_1",
      ],
      ["review", "You left 3 comments on a review", "/reviews/rv_1"],
      ["review", "You resolved a comment on a review", "/reviews/rv_1"],
      ["review", "You approved a review", "/reviews/rv_1"],
      ["review", "cy approved a review", "/reviews/rv_1"],
    ],
  );
  assert.equal(lines[0]?.who, "ada.pod");
  assert.equal(lines[0]?.detail, "2 files +5 −2");
});

test("a folder with more than five files is ONE row that opens: 500 files under a store are a row and a count, never 500 lines", async () => {
  const { groupByFolder } = await import("../src/team/activity.ts");
  const store = Array.from(
    { length: 500 },
    (_, i) => `.pnpm-store/v3/files/${String(i).padStart(3, "0")}`,
  );
  const rows = groupByFolder(["README.md", ...store, "src/a.js", "src/b.js"]);
  assert.equal(rows.length, 4, "README, the folder, and the two source files");
  assert.deepEqual(rows[0], { file: "README.md" });
  assert.equal(rows[1]?.folder, ".pnpm-store");
  assert.equal(rows[1]?.items?.length, 500);
  assert.deepEqual(
    rows.slice(2),
    [{ file: "src/a.js" }, { file: "src/b.js" }],
    "a folder with five or fewer stays as its files",
  );
  // Exactly the limit stays as files; one more is a row.
  const five = Array.from({ length: 5 }, (_, i) => `d/${i}`);
  assert.equal(groupByFolder(five).length, 5);
  assert.equal(groupByFolder([...five, "d/5"]).length, 1);
  // Objects are read by their `path` (or by what `path` says), order is kept.
  const objs = [
    { path: "x/1" },
    { path: "top" },
    ...Array.from({ length: 6 }, (_, i) => ({ path: `x/${i + 2}` })),
  ];
  const grouped = groupByFolder(objs);
  assert.deepEqual(
    grouped.map((r) => r.folder || r.file?.path),
    ["x", "top"],
  );
  assert.equal(grouped[0]?.items?.length, 7);
  assert.deepEqual(groupByFolder([]), []);
});

test('the lines of a repository joining or leaving are plain words, never "workspace"', () => {
  const lines = feed(
    [
      ev("agent.joined", { agent: "ada.pod" }, 2),
      ev("repo.removed", { name: "api" }, 1),
    ],
    opts,
  );
  assert.deepEqual(
    lines.map((l) => l.text),
    ["ada's Claude Code joined", "api was removed"],
  );
});

test("a line's files fold inside their repository: 500 files under web/.pnpm-store are one row of that folder", async () => {
  const { foldFiles } = await import("../src/team/activity.ts");
  const files = [
    "web/README.md",
    ...Array.from({ length: 500 }, (_, i) => `web/.pnpm-store/f${i}`),
  ];
  const rows = foldFiles(files, "web");
  assert.deepEqual(
    rows.map((r) => r.folder || r.file),
    ["web/README.md", "web/.pnpm-store"],
  );
  assert.equal(rows[1]?.items?.length, 500);
  // The repository is read from the files when the line does not name it (a run's files).
  assert.deepEqual(
    foldFiles(files).map((r) => r.folder || r.file),
    ["web/README.md", "web/.pnpm-store"],
  );
  // Files of two repositories: the top folder is the repository, as before.
  assert.deepEqual(
    foldFiles(["a/x", "b/y"]).map((r) => r.file),
    ["a/x", "b/y"],
  );
  assert.deepEqual(foldFiles(null), []);
});
