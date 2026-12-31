// What a pod's agent reports when a run finishes, beyond its steps: the files
// and lines of the commits it made (never a working tree mid-edit) and the
// tokens when the harness gives them.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  diffFiles,
  diffLines,
} from "@clankerlabs/coordinator/repositories/checkout";
import {
  committedFiles,
  committedLines,
} from "@clankerlabs/coordinator/agent/run-report";
import { usageOf } from "@clankerlabs/coordinator/agent/run-report";
import { git, tempDir } from "@clankerlabs/common/testing";
import { standIn } from "@clankerlabs/common/testing";

test("committedLines and committedFiles: the lines and files of commits made during the run, per repository whose head moved", async () => {
  const root = tempDir("gw-lines-");
  const dir = path.join(root, "api");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\nfour\n");
  writeFileSync(path.join(dir, "b c.txt"), "new\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "edit");
  const head = git(dir, "rev-parse", "HEAD");
  writeFileSync(path.join(dir, "unsaved.txt"), "not committed\n");

  assert.deepEqual(await diffLines(dir, base, head), { added: 3, removed: 1 });
  assert.deepEqual(await diffFiles(dir, base, head), ["a.txt", "b c.txt"]);
  assert.equal(
    await diffFiles(dir, "0".repeat(40), head),
    null,
    "a commit this checkout lacks is unknown, not empty",
  );
  assert.equal(
    await diffLines(dir, "0".repeat(40), head),
    null,
    "a commit this checkout lacks is unknown, not zero",
  );
  assert.deepEqual(
    await committedLines(root, { api: { head: base } }, { api: { head } }),
    { added: 3, removed: 1 },
  );
  assert.deepEqual(
    await committedFiles(root, { api: { head: base } }, { api: { head } }),
    ["api/a.txt", "api/b c.txt"],
    "what was committed, never the unsaved file",
  );
  assert.deepEqual(
    await committedFiles(root, { api: { head } }, { api: { head } }),
    [],
    "the head did not move",
  );
  assert.deepEqual(
    await committedFiles(root, {}, { api: { head } }),
    [],
    "a repository new to the run has no 'before'",
  );
  assert.deepEqual(
    await committedFiles(root, { gone: { head: base } }, { gone: { head } }),
    [],
    "an unreadable checkout lists nothing",
  );
  assert.deepEqual(
    await committedLines(root, { api: { head } }, { api: { head } }),
    { added: 0, removed: 0 },
    "the head did not move",
  );
  assert.deepEqual(
    await committedLines(root, {}, { api: { head } }),
    { added: 0, removed: 0 },
    "a repository new to the run has no 'before'",
  );
  assert.deepEqual(
    await committedLines(root, { gone: { head: base } }, { gone: { head } }),
    { added: 0, removed: 0 },
    "an unreadable checkout counts nothing",
  );
});

test("usageOf: the stable `usage_update` is read; the turn's own counts win when the agent sends them; `_meta` is never read; none reported is null, not zero", () => {
  // ACP's stable carrier: `used` is the tokens in the session's context now.
  assert.deepEqual(
    usageOf(
      standIn({ stopReason: "end_turn" }),
      standIn({
        sessionUpdate: "usage_update",
        used: 2400,
        size: 200000,
        cost: { amount: 0.02, currency: "USD" },
      }),
    ),
    { input: 2400, output: 0 },
  );
  // The turn's own counts (a field ACP has not made stable) are the better number.
  assert.deepEqual(
    usageOf({ usage: { inputTokens: 1200, outputTokens: 80 } }, { used: 9999 }),
    { input: 1200, output: 80 },
  );
  assert.deepEqual(usageOf({ usage: { inputTokens: 7 } }), {
    input: 7,
    output: 0,
  });
  // ACP: "implementations MUST NOT make assumptions about values at these keys"
  assert.equal(
    usageOf(
      standIn({ _meta: { usage: { input_tokens: 5, output_tokens: 6 } } }),
    ),
    null,
  );
  assert.equal(
    usageOf(standIn({ _meta: { tokenUsage: { inputTokens: 5 } } })),
    null,
  );
  assert.equal(usageOf(standIn({ stopReason: "end_turn" })), null);
  assert.equal(usageOf(standIn({ stopReason: "end_turn" }), { used: 0 }), null);
  assert.equal(usageOf({ usage: { inputTokens: 0, outputTokens: 0 } }), null);
  assert.equal(usageOf({ usage: { inputTokens: "many" } }), null);
  assert.equal(
    usageOf(standIn({ stopReason: "end_turn" }), { used: -3 }),
    null,
  );
  assert.equal(usageOf(null), null);
});
