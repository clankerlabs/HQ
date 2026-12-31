import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

/**
 * What a client attached to a pod's tmux sees of the chat agents' status records, with a real tmux
 * server and the pod's own scripts (factory-start, factory-status-resend). The rig is
 * packages/orchestrator/scripts/check-chat-status.ts, which the base-image job of the CI workflow
 * also runs against the built image's tmux; this runs it against the tmux of the machine and
 * pins every check by name. Where tmux (3.3 or later), script, jq or flock is missing the run is
 * skipped and says so.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const RIG = path.join(
  ROOT,
  "packages",
  "orchestrator",
  "scripts",
  "check-chat-status.ts",
);

type Report = {
  skipped?: string;
  tmux?: string;
  checks?: { name: string; ok: boolean; detail?: string }[];
};

const run = spawnSync(process.execPath, [RIG], {
  env: { ...process.env, FACTORY_BIN_DIR: path.join(ROOT, "images", "bin") },
  encoding: "utf8",
  timeout: 90_000,
});
const report: Report = (() => {
  try {
    return JSON.parse(run.stdout) as Report;
  } catch {
    return {
      checks: [
        {
          name: "the rig printed a report",
          ok: false,
          detail: `status ${run.status}, signal ${run.signal}, error ${run.error?.message ?? "none"}\n${`${run.stdout}${run.stderr}`.slice(-3000)}`,
        },
      ],
    };
  }
})();
const skipped =
  run.status === 2 ? (report.skipped ?? "the rig cannot run here") : "";
if (skipped) console.warn(`chat-status-tmux: skipped, ${skipped}`);

const EXPECTED = [
  "factory-start made the windows",
  "the pod has a window for each chat agent and one that is not",
  "the runner of each chat window started",
  "passthrough is on for each chat window",
  "passthrough is not set for a window that is not a chat window",
  "passthrough is off for everything else (the server's default)",
  "the runner of each window runs under its own label and with the Codex adapter's setting that keeps the runner's server",
  "a client that attaches gets the record of the window it shows (the hook asks that runner to send it again)",
  "a window the client does not show sends it nothing",
  "a change in the window the client shows arrives",
  "switching to a chat window brings its current record",
  "a report from a window that is not shown is not passed on",
  "when that window comes up the reader gets its current state, not an older one",
  "returning to the session brings the shown window's record",
  "a plain clipboard write, a wrapped one and a wrapped status record from a window that is not a chat window do not reach the client",
  "a window named with shell syntax is not run by the hooks",
  "the restart loop clears the agent's records after the runner is gone",
  "a runner that has no SIGUSR2 handler is left alone, and the helper says nothing",
  "the helper ignores a window that is not a chat window",
];

(skipped ? describe.skip : describe)(
  "chat status through a real tmux server",
  () => {
    it("runs every check the page's claims rest on", () => {
      const noReport = report.checks?.find(
        (c) => c.name === "the rig printed a report",
      );
      if (noReport)
        throw new Error(`the rig printed no report: ${noReport.detail}`);
      assert.deepEqual(
        (report.checks ?? []).map((c) => c.name),
        EXPECTED,
      );
    });

    for (const name of EXPECTED)
      it(`${name}`, () => {
        const check = report.checks?.find((c) => c.name === name);
        assert.deepEqual(
          { name, ok: check?.ok, detail: check?.detail },
          {
            name,
            ok: true,
            detail: undefined,
          },
        );
      });
  },
);
