// The board backend, over the Node seam: the upstream package's own conformance suite, run
// against `board({ backend })` served over HTTP the way the gateway serves a board. No check may
// fail, and the only ones that may be skipped are those the suite itself says a board with no
// team, no viewer role and no apps cannot be asked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { conformance } from "@vercel/board/conformance";
import { serveBoard } from "./board-http.ts";

const MAY_SKIP = [
  /this board names no team/,
  /a board without team roles caps no one/,
  /a local board has no apps/,
  /the board's own tests check it/,
  /grants across teams aren't specified yet/,
];

const live: { close: () => Promise<unknown> }[] = [];
after(async () => {
  for (const one of live) await one.close();
});

test(
  "the whole protocol, by the upstream conformance suite",
  { timeout: 300_000 },
  async () => {
    const board = await serveBoard({ name: "conformance" });
    live.push(board);
    const report = await conformance(board.as("alice"), {
      withHeaders: (headers) => board.as("alice", headers),
      withCan: (can) => board.as("alice", { "x-board-can": can }),
    });
    const failed = report.checks.filter((c) => c.status === "failed");
    assert.deepEqual(
      failed.map((c) => `${c.group}: ${c.name}: ${c.detail}`),
      [],
    );
    const skipped = report.checks.filter(
      (c) =>
        c.status === "skipped" &&
        !MAY_SKIP.some((re) => re.test(c.detail ?? "")),
    );
    assert.deepEqual(
      skipped.map((c) => `${c.group}: ${c.name}: ${c.detail}`),
      [],
    );
    // Every check of the pinned suite ran (94 in 0.64.0: 89 passed, 5 skipped for the reasons above): none dropped out.
    const passed = report.checks.filter((c) => c.status === "passed").length;
    assert.ok(
      report.checks.length >= 94 && passed >= 89,
      `ran ${report.checks.length} checks, ${passed} passed`,
    );
  },
);
