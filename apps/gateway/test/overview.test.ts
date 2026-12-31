// The workspace's numbers (src/workspace/overview.ts): pure rows in, one answer out.
import test from "node:test";
import assert from "node:assert/strict";
import { dayStart, overview } from "../src/workspace/overview.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 8, 15, 0, 0); // Sun 8 Nov 2026, 15:00 UTC
const run = (over: Record<string, unknown>) => ({
  run: "r",
  agent: "alice.pod",
  at: NOW - 1000,
  state: "done",
  where_: "#api",
  conversation: "c1",
  duration_ms: 120_000,
  steps: 3,
  files: 2,
  added: 10,
  removed: 4,
  tokens_in: null,
  tokens_out: null,
  error: null,
  ...over,
});

test("a day is the reader's: the same instant lands in different days for different offsets", () => {
  const t = Date.UTC(2026, 10, 8, 23, 30); // 23:30 UTC
  assert.equal(dayStart(t, 0), Date.UTC(2026, 10, 8));
  assert.equal(dayStart(t, 120), Date.UTC(2026, 10, 9) - 120 * 60_000); // UTC+2: already the 9th
  assert.equal(dayStart(t, -300), Date.UTC(2026, 10, 8) + 300 * 60_000); // UTC-5: still the 8th
});

test("totals add up what ran, what failed and what changed; the window is whole days ending today", () => {
  const o = overview({
    now: NOW,
    days: 7,
    runs: [
      run({ run: "a" }),
      run({
        run: "b",
        state: "failed",
        error: "the agent stopped: max_tokens",
        at: NOW - 3 * DAY,
      }),
      run({
        run: "c",
        state: "cancelled",
        added: 0,
        removed: 0,
        at: NOW - 6 * DAY,
      }),
      run({ run: "old", at: NOW - 30 * DAY }),
    ],
    commits: [NOW - 1000, NOW - 2 * DAY, NOW - 40 * DAY],
  });
  assert.equal(o.byDay.length, 7);
  assert.equal(o.byDay.at(-1)!.day, dayStart(NOW));
  assert.deepEqual(
    [
      o.totals.runs,
      o.totals.done,
      o.totals.failed,
      o.totals.commits,
      o.totals.added,
      o.totals.removed,
    ],
    [3, 1, 1, 2, 20, 8],
  );
  assert.equal(o.totals.minutes, 6);
  assert.equal(
    o.byDay.reduce((n, d) => n + d.runs, 0),
    3,
  );
  assert.equal(
    o.byDay.reduce((n, d) => n + d.commits, 0),
    2,
  );
});

test("tokens are unknown, not zero, until a run reports them", () => {
  assert.equal(overview({ now: NOW, runs: [run({})] }).totals.tokens, null);
  const o = overview({
    now: NOW,
    runs: [run({ tokens_in: 1000, tokens_out: 250 }), run({ run: "x" })],
  });
  assert.equal(o.totals.tokens, 1250);
  assert.equal(o.totals.tokens_reported, 1);
});

test("attention: yesterday-or-newer failures, and repos that are well behind or diverged -- newest first, bounded", () => {
  const o = overview({
    now: NOW,
    runs: [
      run({ run: "f1", state: "failed", error: "boom", at: NOW - 60_000 }),
      run({ run: "f2", state: "failed", at: NOW - 3 * DAY }),
    ],
    repos: [
      {
        agent: "bob.pod",
        repo: "api",
        status: "behind",
        behind: 4,
        ahead: 0,
        updated_at: NOW - 1000,
      },
      {
        agent: "bob.pod",
        repo: "one",
        status: "behind",
        behind: 1,
        ahead: 0,
        updated_at: NOW - 500,
      }, // a push not fetched yet is not news
      {
        agent: "bob.pod",
        repo: "web",
        status: "synced",
        behind: 0,
        ahead: 0,
        updated_at: NOW,
      },
      {
        agent: "bob.pod",
        repo: "docs",
        status: "diverged",
        behind: 2,
        ahead: 1,
        updated_at: NOW - 5000,
      },
      {
        agent: "bob.pod",
        repo: "lib",
        status: "behind",
        behind: 0,
        ahead: 0,
        updated_at: NOW,
      },
    ].map((row) => ({
      head: null,
      branch: null,
      dirty: 0,
      detail: null,
      ...row,
    })),
  });
  assert.deepEqual(
    o.attention.map((a) => [
      a.kind,
      (a as { repo?: string }).repo ?? (a as { error?: string | null }).error,
    ]),
    [
      ["behind", "api"],
      ["diverged", "docs"],
      ["failed", "boom"],
    ],
  );
  assert.equal((o.attention[0]! as { behind?: number }).behind, 4);
  const many = overview({
    now: NOW,
    runs: Array.from({ length: 30 }, (_, i) =>
      run({ run: `f${i}`, state: "failed", at: NOW - i * 1000 }),
    ),
  });
  assert.equal(many.attention.length, 8);
  assert.equal(
    many.attention_total,
    30,
    "the list is bounded, the count is not",
  );
});

test("recent work: the newest finished runs, with what they changed", () => {
  const o = overview({
    now: NOW,
    runs: Array.from({ length: 12 }, (_, i) =>
      run({ run: `r${i}`, at: NOW - i * 60_000 }),
    ),
  });
  assert.equal(o.recent.length, 8);
  assert.equal(o.recent[0]!.run, "r0");
  assert.deepEqual(Object.keys(o.recent[0]!).sort(), [
    "added",
    "agent",
    "at",
    "conversation",
    "duration_ms",
    "files",
    "removed",
    "run",
    "state",
    "where",
  ]);
});

test("an unknown window falls back to a week; a month is the longest", () => {
  assert.equal(overview({ now: NOW, days: 5 }).days, 7);
  assert.equal(overview({ now: NOW, days: 90 }).days, 7);
  assert.equal(overview({ now: NOW, days: 30 }).byDay.length, 30);
});
