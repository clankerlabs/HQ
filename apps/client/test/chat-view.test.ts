import test from "node:test";
import assert from "node:assert/strict";

import type { Labels } from "../src/api/answers.ts";
import * as V from "../src/chat/chat-view.ts";
import type { Block, Dated } from "../src/chat/chat-view.ts";
import { nth } from "../../../packages/common/src/testing/index.ts";

const at = (y: number, mo: number, d: number, h = 12, mi = 0): number =>
  new Date(y, mo, d, h, mi).getTime();
const iso = (y: number, mo: number, d: number, h = 12, mi = 0): string =>
  new Date(at(y, mo, d, h, mi)).toISOString();
const m = (
  id: number,
  actor: string,
  ts: string,
  labels: Labels = {},
): Dated => ({ id: String(id), by: { actor }, createdAt: ts, labels });

/** A block of that kind, which must be there. */
function block<K extends Block["type"]>(
  list: readonly Block[],
  i: number,
  type: K,
): Extract<Block, { type: K }> {
  const b = nth(list, i);
  if (b.type !== type)
    throw new Error(`block ${i} is a ${b.type}, not a ${type}`);
  return b as Extract<Block, { type: K }>;
}

test("rows: day dividers and author groups, over the board's ISO times", () => {
  const now = at(2026, 10, 3, 18);
  const list = [
    m(1, "gateway:user:bob", iso(2026, 10, 2, 9)),
    m(2, "gateway:user:bob", iso(2026, 10, 2, 9, 2)),
    m(3, "gateway:user:bob", iso(2026, 10, 2, 9, 20)), // a gap: a new group
    m(4, "gateway:user:ada", iso(2026, 10, 3, 9)),
    m(5, "gateway:user:bob", iso(2026, 10, 3, 9, 1)),
    m(6, "gateway:user:bob", iso(2026, 10, 3, 9, 2)),
    m(7, "gateway:user:ada+pod", iso(2026, 10, 3, 9, 3), { run: "done" }),
    m(8, "gateway:user:ada+pod", iso(2026, 10, 3, 9, 3), { run: "running" }),
    // an agent of ada is not ada: another author
    m(9, "gateway:user:ada", iso(2026, 10, 3, 9, 4)),
    m(10, "gateway:user:ada+other", iso(2026, 10, 3, 9, 4)),
  ];
  const r = V.rows(list, { now });
  assert.deepEqual(
    r.map((x) =>
      x.type === "message" ? `${x.message.id}${x.head ? "*" : ""}` : x.label,
    ),
    [
      "Yesterday",
      "1*",
      "2",
      "3*",
      "Today",
      "4*",
      "5*",
      "6",
      "7*",
      "8*",
      "9*",
      "10*",
    ],
  );
  assert.deepEqual(V.rows([]), []);
});

test("day labels and clock", () => {
  const now = at(2026, 10, 3, 18);
  assert.equal(V.dayLabel(at(2026, 10, 3, 1), now), "Today");
  assert.equal(V.dayLabel(at(2026, 10, 2, 23), now), "Yesterday");
  assert.equal(V.dayLabel(at(2026, 9, 6), now), "Tue 6 Oct");
  assert.equal(V.dayLabel(at(2025, 9, 6), now), "Mon 6 Oct 2025");
  assert.equal(V.clock(at(2026, 0, 1, 9, 5)), "09:05");
  // a message's own time is an ISO string
  assert.equal(V.clock(iso(2026, 0, 1, 9, 5)), "09:05");
  assert.equal(V.dayLabel(iso(2026, 10, 2, 23), now), "Yesterday");
  assert.equal(V.when(iso(2026, 10, 3, 9, 5), now), "09:05");
  assert.equal(V.when(iso(2026, 9, 6, 9, 5), now), "Tue 6 Oct 09:05");
});

test("markdown: blocks", () => {
  const b = V.markdown(
    "Hello **there**\nsecond line\n\n```js\nconst a = 1;\n<b>x</b>\n```\n> quoted `x`\n\n- one\n- two\n1. first",
  );
  assert.deepEqual(
    b.map((x) => x.type),
    ["para", "code", "quote", "list", "list"],
  );
  assert.deepEqual(block(b, 0, "para").spans, [
    { type: "text", text: "Hello " },
    { type: "bold", text: "there" },
    { type: "text", text: "\nsecond line" },
  ]);
  assert.deepEqual(nth(b, 1), {
    type: "code",
    lang: "js",
    text: "const a = 1;\n<b>x</b>",
  });
  assert.deepEqual(block(b, 2, "quote").spans, [
    { type: "text", text: "quoted " },
    { type: "code", text: "x" },
  ]);
  assert.equal(block(b, 3, "list").ordered, false);
  assert.equal(block(b, 3, "list").items.length, 2);
  assert.equal(block(b, 4, "list").ordered, true);
  // an unclosed fence runs to the end
  assert.deepEqual(V.markdown("```\nno end"), [
    { type: "code", lang: null, text: "no end" },
  ]);
});

test("markdown: inline spans, and only safe links survive", () => {
  assert.deepEqual(V.inline("see https://x.dev/a?b=1. ok"), [
    { type: "text", text: "see " },
    { type: "link", text: "https://x.dev/a?b=1", href: "https://x.dev/a?b=1" },
    { type: "text", text: ". ok" },
  ]);
  assert.deepEqual(
    V.inline("[docs](https://example.com/docs) and [bad](javascript:alert(1))"),
    [
      { type: "link", text: "docs", href: "https://example.com/docs" },
      { type: "text", text: " and [bad](javascript:alert(1))" },
    ],
  );
  assert.deepEqual(V.inline("hey @ada/pod, and mail@me.com"), [
    { type: "text", text: "hey " },
    { type: "mention", text: "@ada/pod", id: "ada/pod" },
    { type: "text", text: ", and mail@me.com" },
  ]);
  // A mention as the board keeps it once it knows who was meant: the same mention.
  assert.deepEqual(V.inline("over to @[gateway:user:ada+pod], cc @bob."), [
    { type: "text", text: "over to " },
    {
      type: "mention",
      text: "@ada/pod",
      id: "ada/pod",
      actor: "gateway:user:ada+pod",
    },
    { type: "text", text: ", cc " },
    { type: "mention", text: "@bob", id: "bob" },
    { type: "text", text: "." },
  ]);
  assert.deepEqual(V.inline("@[gateway:user:ada] hi"), [
    { type: "mention", text: "@ada", id: "ada", actor: "gateway:user:ada" },
    { type: "text", text: " hi" },
  ]);
  // Inside code a handle mentions nobody, and a path is not a mention.
  assert.deepEqual(V.inline("run `@ada/pod` in src/@types"), [
    { type: "text", text: "run " },
    { type: "code", text: "@ada/pod" },
    { type: "text", text: " in src/@types" },
  ]);
  assert.deepEqual(V.inline("an *aside* and _this_ but not snake_case_name"), [
    { type: "text", text: "an " },
    { type: "italic", text: "aside" },
    { type: "text", text: " and " },
    { type: "italic", text: "this" },
    { type: "text", text: " but not snake_case_name" },
  ]);
  assert.equal(V.safeHref("mailto:a@b.c"), "mailto:a@b.c");
  assert.equal(V.safeHref(" data:text/html,x"), null);
});

test("the composer's @mention: where it starts, who matches, what it becomes", () => {
  const text = "ping @ad";
  const q = V.mentionAt(text, text.length);
  assert.deepEqual(q, { start: 5, query: "ad" });
  assert.equal(V.mentionAt("mail@ad", 7), null);
  assert.equal(V.mentionAt("no mention", 10), null);
  assert.deepEqual(V.mentionAt("@", 1), { start: 0, query: "" });
  assert.deepEqual(
    V.mentionCandidates(["bob", "ada", "ada/pod", "cady"], "ad"),
    ["ada", "ada/pod", "cady"],
  );
  assert.deepEqual(V.applyMention("ping @ad please", q, 8, "ada/pod"), {
    text: "ping @ada/pod  please",
    cursor: 14,
  });
  // An agent's handle is typed through its slash.
  assert.deepEqual(V.mentionAt("ping @ada/p", 11), {
    start: 5,
    query: "ada/p",
  });
  assert.deepEqual(
    V.mentionCandidates(["ada", "ada/pod", "bob/pod"], "ada/p"),
    ["ada/pod"],
  );
});

test("headings are their own block, not a paragraph that starts with #", () => {
  const b = V.markdown(
    "# The plan\n\nship it\n## Next ##\n#hashtag is not a heading\n####### seven is too many",
  );
  assert.deepEqual(nth(b, 0), {
    type: "heading",
    level: 1,
    spans: [{ type: "text", text: "The plan" }],
  });
  assert.equal(nth(b, 1).type, "para");
  // a heading ends the paragraph above it, without a blank line between
  assert.deepEqual(nth(b, 2), {
    type: "heading",
    level: 2,
    spans: [{ type: "text", text: "Next" }],
  });
  assert.equal(nth(b, 3).type, "para");
  assert.match(
    block(b, 3, "para")
      .spans.map((s) => s.text)
      .join(""),
    /#hashtag is not a heading/,
  );
  assert.equal(
    V.markdown("    # indented four is code-ish, not a heading")[0]?.type,
    "para",
  );
});

test("firstLine: a preview is the first line with words, its mentions as handles", () => {
  assert.equal(
    V.firstLine("\n\n  hey @[gateway:user:ada+pod] look\nmore"),
    "hey @ada/pod look",
  );
  assert.equal(V.firstLine(""), "");
});

test("reactions: stored by short name, read as characters, in a steady order", () => {
  assert.deepEqual(
    V.reactionsOf({
      reactions: { thumbs_up: ["a", "b"], party: ["a"], gone: [], zany: ["c"] },
    }),
    [
      { name: "party", emoji: "🎉", actors: ["a"] },
      { name: "thumbs_up", emoji: "👍", actors: ["a", "b"] },
      { name: "zany", emoji: ":zany:", actors: ["c"] },
    ],
  );
  assert.deepEqual(V.reactionsOf({}), []);
  for (const name of V.REACTIONS)
    assert.ok(
      /^[a-z0-9_+-]+$/.test(name) && !V.emojiOf(name).startsWith(":"),
      name,
    );
});
