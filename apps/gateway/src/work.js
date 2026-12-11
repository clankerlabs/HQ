// src/work.js -- what an agent is DOING, as the workspace sees it: the pure
// shape the gateway accepts from a pod's agent (packages/coordinator/src/agent.mjs) and keeps for
// everyone in the workspace (src/index.js).
//
//   activity  a run started / finished: where (a channel's name, or "a
//             direct message" -- never a DM's text), the steps' titles, how
//             long, the files and lines of what it committed. The
//             conversation itself stays private.
//
// Everything is bounded and reshaped here; anything else is dropped.

export class WorkError extends Error {}

export const ACTIVITY_MAX = { steps: 30, title: 300, where: 120, files: 50, path: 400, error: 300 };

const str = (v, n) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, n) : "");
export const int = (v) => (Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1e9) : 0);

// {input, output} token counts as a harness reports them, or null when it reports none.
function normalizeTokens(u) {
  if (!u || typeof u !== "object") return null;
  const input = int(u.input);
  const output = int(u.output);
  return input || output ? { input, output } : null;
}

const ACTIVITY_KINDS = new Set(["run.started", "run.finished"]);
const RUN_STATES = new Set(["running", "done", "failed", "cancelled"]);

// One thing an agent did, as the workspace feed shows it.
export function normalizeActivity(input) {
  if (!input || typeof input !== "object") throw new WorkError("activity must be an object");
  const kind = String(input.kind ?? "");
  if (!ACTIVITY_KINDS.has(kind)) throw new WorkError(`kind is one of ${[...ACTIVITY_KINDS].join(", ")}`);
  const out = {
    kind,
    run: str(input.run, 64) || null,
    where: str(input.where, ACTIVITY_MAX.where) || "a direct message",
    conversation: str(input.conversation, 64) || null,
    asked_by: str(input.asked_by, 100) || null,
    state: RUN_STATES.has(input.state) ? input.state : kind === "run.started" ? "running" : "done",
    steps: (Array.isArray(input.steps) ? input.steps : [])
      .slice(-ACTIVITY_MAX.steps)
      .map((s) => ({ title: str(s?.title, ACTIVITY_MAX.title) || "a tool", status: s?.status === "failed" ? "failed" : s?.status === "running" ? "running" : "done" })),
    duration_ms: int(input.duration_ms),
    files: (Array.isArray(input.files) ? input.files : [])
      .slice(0, ACTIVITY_MAX.files)
      .map((f) => str(typeof f === "string" ? f : f?.path, ACTIVITY_MAX.path))
      .filter(Boolean),
    // What the run cost and changed, for the overview's numbers. Each is
    // optional: a harness that does not report tokens leaves them null, and the
    // overview then says so instead of showing a zero.
    added: int(input.added),
    removed: int(input.removed),
    tokens: normalizeTokens(input.usage),
    error: str(input.error, ACTIVITY_MAX.error) || null,
  };
  return out;
}
