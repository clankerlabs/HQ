// test/workflow-run-lifecycle.test.ts -- every (state, event) pair of running a workflow from a
// channel is decided.

import test from "node:test";
import assert from "node:assert/strict";

import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { enumerate } from "@clankerlabs/common/core/lifecycle";
import { workflowRun } from "../src/composer/workflow-run-lifecycle.ts";

const no = { refused: true } as const;
const reload = { to: "loading", effects: ["fetch-list"] };

test("the workflow run lifecycle: every (state, event) pair is decided", () => {
  const pairs = expectTable(workflowRun, {
    idle: {
      open: reload,
      listed: no,
      list_failed: no,
      need_connect: no,
      submit: no,
      invalid: no,
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: no,
    },
    loading: {
      open: [
        { ...reload, ctx: { stale: true } }, // a read that has hung too long is asked again
        { refused: "guard-refused", ctx: { stale: false } },
      ],
      listed: { to: "ready" },
      list_failed: { to: "error" },
      need_connect: { to: "not_connected" },
      submit: no,
      invalid: no,
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: no,
    },
    ready: {
      open: { to: "ready" }, // reopened with the form as it was
      listed: no,
      list_failed: no,
      need_connect: no,
      submit: { to: "submitting", effects: ["post-run"] },
      invalid: { to: "ready" },
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: no,
    },
    submitting: {
      open: { to: "submitting" }, // reopened while it goes: busy, and a second tap is refused
      listed: no,
      list_failed: no,
      need_connect: { to: "not_connected" },
      submit: no,
      invalid: no,
      run_announced: { to: "announced", effects: ["say-started"] },
      run_started: { to: "started", effects: ["say-started-unannounced"] },
      run_failed: { to: "ready", effects: ["say-error"] },
      dismiss: no,
    },
    started: {
      open: reload,
      listed: no,
      list_failed: no,
      need_connect: no,
      submit: no,
      invalid: no,
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: { to: "idle" },
    },
    announced: {
      open: reload,
      listed: no,
      list_failed: no,
      need_connect: no,
      submit: no,
      invalid: no,
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: { to: "idle" },
    },
    not_connected: {
      open: reload,
      listed: no,
      list_failed: no,
      need_connect: no,
      submit: no,
      invalid: no,
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: { to: "idle" },
    },
    error: {
      open: reload,
      listed: no,
      list_failed: no,
      need_connect: no,
      submit: no,
      invalid: no,
      run_announced: no,
      run_started: no,
      run_failed: no,
      dismiss: { to: "idle" },
    },
  });
  assert.equal(pairs, enumerate(workflowRun).length);
});
