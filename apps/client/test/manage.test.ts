// test/manage.test.ts -- how the pages that manage an app say a name out of code, a schedule's time and a webhook's state.

import test from "node:test";
import assert from "node:assert/strict";

import { timingOf, webhookState, wordsOf } from "../src/connectors/manage.ts";

test("a name out of code is read as words", () => {
  for (const [name, words] of [
    ["syncEveryHour", "Sync every hour"],
    ["daily-digest", "Daily digest"],
    ["issue_events.v2", "Issue events v2"],
    ["x", "X"],
    ["", ""],
  ] as const)
    assert.equal(wordsOf(name), words);
});

test("when a schedule runs: a span in its largest whole unit, one time a day as a clock, anything else as it is written", () => {
  const table = [
    [{ every: 3_600_000 }, "Every hour"],
    [{ every: 90 * 60_000 }, "Every 90 minutes"],
    [{ every: 2 * 86_400_000 }, "Every 2 days"],
    [{ every: 0 }, ""],
    [
      { cron: "30 9 * * *", timezone: "America/Sao_Paulo" },
      "Every day at 09:30",
    ],
    [{ cron: "12 5 * * *", timezone: "UTC" }, "Every day at 02:12"],
    [{ cron: "12 1 * * *" }, "Every day at 22:12"],
    [
      { cron: "30 9 * * *", timezone: "Nowhere/Known" },
      "Every day at 09:30 (Nowhere/Known)",
    ],
    [{ cron: "0 9 * * 1-5" }, "On the timetable 0 9 * * 1-5"],
  ] as const;
  for (const [schedule, said] of table)
    assert.equal(
      timingOf(schedule, Date.UTC(2026, 11, 29), "America/Sao_Paulo"),
      said,
    );
});

test("what a webhook shows: over once only its removal is left, off before it is made, and a failure before anything it was", () => {
  const settings = { fields: [], set: true };
  assert.equal(
    webhookState({ settings: null, id: "w", status: "disabled" }),
    "over",
  );
  assert.equal(webhookState({ settings }), "off");
  assert.equal(
    webhookState({ settings, id: "w", status: "setup-required" }),
    "setup",
  );
  assert.equal(
    webhookState({ settings, id: "w", status: "active", failed: true }),
    "failed",
  );
  assert.equal(
    webhookState({ settings, id: "w", status: "active", failed: false }),
    "on",
  );
  assert.equal(
    webhookState({ settings, id: "w", status: "pending", failed: false }),
    "soon",
  );
});
