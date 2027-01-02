import test from "node:test";
import assert from "node:assert/strict";

import { parsePatch } from "../src/review/diff.ts";
import {
  anchorKey,
  canDecide,
  draftBatch,
  dropDraft,
  fileTree,
  findHits,
  isShort,
  highlight,
  isViewed,
  marksWith,
  offered,
  peopleOf,
  readingNow,
  viewedBy,
  viewedCounts,
  lineAnchor,
  otherRevisions,
  parseDrafts,
  putDraft,
  reviewFiles,
  reviewPath,
  sendable,
  serializeDrafts,
  splitRows,
  threadsOf,
  unresolvedIn,
  type Anchored,
  type SplitRow,
} from "../src/review/review.ts";
import type {
  Anchor,
  Decision,
  ReviewState,
  Side,
} from "../src/review/review-shape.ts";

// The gateway's own test patch (apps/gateway/test/reviews.test.ts): a removed `--- ` line inside a hunk.
const PATCH = [
  "diff --git a/src/a.js b/src/a.js",
  "index 1111111..2222222 100644",
  "--- a/src/a.js",
  "+++ b/src/a.js",
  "@@ -1,3 +1,4 @@",
  " one",
  "-two",
  "--- not a header",
  "+two!",
  "+three",
  "+four",
  "diff --git a/README.md b/README.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/README.md",
  "@@ -0,0 +1,2 @@",
  "+# hi",
  "+there",
  "",
].join("\n");
const FILES = [
  { path: "src/a.js", status: "M", added: 3, removed: 2 },
  { path: "README.md", status: "A", added: 2, removed: 0 },
  { path: "config/.env", status: "M", added: 1, removed: 1 },
];

test("a change of a few files and lines is read in the conversation; a longer one is not", () => {
  const file = (lines: number) =>
    ({
      path: "a",
      status: "M",
      added: lines,
      removed: 0,
      withheld: false,
      diff: { lines: Array.from({ length: lines }) },
    }) as unknown as Parameters<typeof isShort>[0][number];
  assert.equal(isShort([file(40), file(40)]), true);
  assert.equal(isShort([file(81)]), false);
  assert.equal(isShort([file(1), file(1), file(1), file(1)]), false);
});

test("only a person decides; each is offered what they have not decided already", () => {
  assert.equal(canDecide("ada"), true);
  assert.equal(canDecide("ada.pod"), false);
  assert.equal(canDecide(null), false);
  const review = (
    state: ReviewState,
    decision: Decision | null = null,
  ): Parameters<typeof offered>[0] => ({
    state,
    decisions: decision ? [{ login: "Ada", decision }] : [],
  });
  assert.deepEqual(offered(review("open"), "ada"), [
    "approved",
    "changes_requested",
  ]);
  assert.deepEqual(offered(review("open", "approved"), "ada"), [
    "changes_requested",
  ]);
  assert.deepEqual(
    offered(review("approved", "approved"), "bob"),
    ["approved", "changes_requested"],
    "what ada decided takes nothing from bob",
  );
  assert.deepEqual(offered(review("closed"), "ada"), []);
  assert.equal(reviewPath("rv_1"), "/reviews/rv_1");
});

test("a revision's files: each with its lines; a file listed with no lines whose path looks like a secret is withheld", () => {
  const files = reviewFiles(FILES, PATCH);
  assert.deepEqual(
    files.map((f) => [f.path, !!f.diff, f.withheld]),
    [
      ["src/a.js", true, false],
      ["README.md", true, false],
      ["config/.env", false, true],
    ],
  );
  // A binary file with no lines is not called a secret.
  assert.equal(
    reviewFiles([{ path: "logo.png", status: "M" }], "")[0]?.withheld,
    false,
  );
  // A file the patch has and the list lacks is still shown.
  assert.deepEqual(
    reviewFiles([], PATCH).map((f) => [f.path, f.status]),
    [
      ["src/a.js", "M"],
      ["README.md", "A"],
    ],
  );
});

test("the tree: top-level files first, then each folder once with its files under it", () => {
  const rows = fileTree(
    reviewFiles([...FILES, { path: "src/b.js" }, { path: "Z.md" }], PATCH),
  );
  assert.deepEqual(
    rows.map((r) =>
      r.kind === "dir" ? `${r.path}/` : `${"  ".repeat(r.depth)}${r.name}`,
    ),
    ["README.md", "Z.md", "config/", "  .env", "src/", "  a.js", "  b.js"],
  );
});

test("anchors: a removed line is on the old side, an added line and context on the new side; a hunk header takes none", () => {
  const [a] = parsePatch(PATCH);
  assert.ok(a);
  const kinds = a.lines.map((l) => [l.kind, lineAnchor(l)]);
  assert.deepEqual(kinds, [
    ["hunk", null],
    ["ctx", { side: "new", line: 1 }],
    ["del", { side: "old", line: 2 }],
    ["del", { side: "old", line: 3 }],
    ["add", { side: "new", line: 2 }],
    ["add", { side: "new", line: 3 }],
    ["add", { side: "new", line: 4 }],
  ]);
  assert.equal(
    anchorKey({ revision: 2, path: "src/a.js", side: "old", line: 3 }),
    "2|old|3|src/a.js",
  );
  assert.notEqual(
    anchorKey({ revision: 1, path: "a", side: "new", line: 3 }),
    anchorKey({ revision: 2, path: "a", side: "new", line: 3 }),
    "a revision is part of the anchor",
  );
});

test("split rows: context on both sides, removed lines paired with added ones, the hunk across both", () => {
  const [a] = parsePatch(PATCH);
  assert.ok(a);
  const rows = splitRows(a.lines);
  /** A row that has a left and a right. */
  const sides = (r: SplitRow | undefined) => {
    assert.ok(r && "left" in r, "a row of two sides");
    return r;
  };
  const first = rows[0];
  assert.ok(first && "full" in first && first.full.kind === "hunk");
  assert.equal(sides(rows[1]).left?.text, "one");
  assert.equal(sides(rows[1]).right?.text, "one");
  assert.deepEqual(
    rows.slice(2).map((r) => {
      const p = sides(r);
      return [p.left && p.left.text, p.right && p.right.text];
    }),
    [
      ["two", "two!"],
      ["-- not a header", "three"],
      [null, "four"],
    ],
  );
});

test("threads: a revision's comments by anchor, oldest first; the others stay with their own revision", () => {
  const comments: Anchored[] = [
    {
      id: 3,
      revision: 2,
      path: "src/a.js",
      side: "new",
      line: 3,
      resolved: false,
    },
    {
      id: 1,
      revision: 2,
      path: "src/a.js",
      side: "new",
      line: 3,
      resolved: true,
    },
    {
      id: 2,
      revision: 1,
      path: "README.md",
      side: "new",
      line: 1,
      resolved: false,
    },
  ];
  const t = threadsOf(comments, 2);
  assert.deepEqual([...t.keys()], ["2|new|3|src/a.js"]);
  assert.deepEqual(
    t.get("2|new|3|src/a.js")?.map((c) => c.id),
    [1, 3],
  );
  assert.deepEqual(
    otherRevisions(comments, 2).map((c) => c.id),
    [2],
  );
  assert.deepEqual(
    sendable(comments).map((c) => c.id),
    [3, 2],
    "only the unresolved ones go to the agent",
  );
  assert.equal(unresolvedIn(comments, 2, "src/a.js"), 1);
});

test("drafts: one per line, rewritten in place, an empty one taken away; Submit sends them in one batch, trimmed", () => {
  const at = (line: number, side: Side = "new", revision = 2): Anchor => ({
    revision,
    path: "src/a.js",
    side,
    line,
  });
  let d = putDraft([], at(3), "why three?");
  d = putDraft(d, at(2, "old"), "two was fine");
  d = putDraft(d, at(3), "  why three, really?  ");
  assert.equal(d.length, 2, "the same line holds one draft");
  assert.equal(d[0]?.body, "  why three, really?  ");
  d = putDraft(d, at(4), "   ");
  assert.equal(d.length, 2, "nothing written is no draft");
  assert.deepEqual(draftBatch(d), [
    {
      revision: 2,
      path: "src/a.js",
      side: "new",
      line: 3,
      body: "why three, really?",
    },
    {
      revision: 2,
      path: "src/a.js",
      side: "old",
      line: 2,
      body: "two was fine",
    },
  ]);
  // Kept in the browser and read back the same; a draft that is not one is dropped.
  const back = parseDrafts(serializeDrafts(d));
  assert.deepEqual(back, d);
  assert.deepEqual(parseDrafts('{"nope":1}'), []);
  assert.deepEqual(parseDrafts("not json"), []);
  assert.deepEqual(
    parseDrafts(
      JSON.stringify([
        { revision: 1, path: "a", side: "left", line: 1, body: "x" },
        { revision: 1, path: "a", side: "new", line: 0, body: "x" },
      ]),
    ),
    [],
  );
  d = putDraft(d, at(3), "");
  assert.deepEqual(
    d.map((x) => x.line),
    [2],
  );
  const only = d[0];
  assert.ok(only);
  assert.deepEqual(dropDraft(d, only.key), []);
});

test("the people of a review: who was asked, who decided anyway, who else is here; me only with a part in it", () => {
  const review = {
    reviewers: ["ada", "bob"],
    decisions: [
      { login: "Bob", decision: "approved" as const },
      { login: "zed", decision: "changes_requested" as const },
    ],
  };
  const readers = [
    { login: "me", path: null },
    { login: "ada", path: "src/a.js" },
    { login: "mia", path: "src/a.js" },
  ];
  assert.deepEqual(
    peopleOf(review, readers, "me").map((p) => [
      p.login,
      p.decision,
      p.asked,
      p.here,
    ]),
    [
      ["ada", null, true, true],
      ["bob", "approved", true, false],
      ["zed", "changes_requested", false, false],
      ["mia", null, false, true],
    ],
  );
  assert.deepEqual(readingNow(readers, "src/a.js", "ada"), ["mia"]);
  assert.deepEqual(readingNow(readers, "README.md", "ada"), []);
});

test("viewed: everybody's marks, mine as I just set them", () => {
  const files = [{ path: "src/a.js" }, { path: "README.md" }, { path: "x" }];
  const marks = [
    { path: "src/a.js", login: "Ada" },
    { path: "README.md", login: "bob" },
  ];
  assert.ok(isViewed(marks, "src/a.js", "ada"));
  assert.ok(!isViewed(marks, "README.md", "ada"));
  assert.deepEqual(viewedBy(marks, "README.md", "ada"), ["bob"]);
  assert.deepEqual(viewedBy(marks, "src/a.js", "ada"), []);
  assert.deepEqual(viewedCounts(marks, files, "ada"), { mine: 1, anybody: 2 });
  const now = marksWith(
    marks,
    new Map([
      ["src/a.js", false],
      ["x", true],
    ]),
    "ada",
  );
  assert.ok(!isViewed(now, "src/a.js", "ada"));
  assert.ok(isViewed(now, "x", "ada"));
  assert.deepEqual(viewedBy(now, "README.md", "ada"), ["bob"]);
});

test("find: every line that holds the words, any case; the text cut where they are", () => {
  const files = reviewFiles(FILES, PATCH);
  assert.deepEqual(findHits(files, "TWO"), [
    { path: "src/a.js", index: 2 },
    { path: "src/a.js", index: 4 },
  ]);
  assert.deepEqual(findHits(files, "  "), []);
  assert.deepEqual(
    findHits(files, "@@"),
    [],
    "a hunk header is not the change",
  );
  assert.deepEqual(highlight("Two and two", "two"), [
    { text: "Two", hit: true },
    { text: " and ", hit: false },
    { text: "two", hit: true },
  ]);
  assert.deepEqual(highlight("abc", ""), [{ text: "abc", hit: false }]);
  assert.deepEqual(highlight("", "x"), [{ text: "", hit: false }]);
});
