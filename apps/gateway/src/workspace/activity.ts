// What an agent is DOING, as the workspace shows it: a run that started or finished, where (a channel's name, or "a direct
// message", never a message's text), the steps' titles, how long, the files and lines of what it committed. The
// conversation itself stays private. Everything is bounded and reshaped here; anything else is dropped.
import { isObject } from "@clankerlabs/common/core/values";
import { plainText } from "../shared/text.ts";
import { Refused } from "../shared/http.ts";
import { at, type JsonObject, list } from "../shared/json.ts";

export const ACTIVITY_MAX = {
  steps: 30,
  title: 300,
  where: 120,
  files: 50,
  path: 400,
  error: 300,
} as const;

const KINDS = ["run.started", "run.finished"] as const;
type ActivityKind = (typeof KINDS)[number];
const RUN_STATES = ["running", "done", "failed", "cancelled"] as const;
type RunState = (typeof RUN_STATES)[number];
const STEP_STATUSES = ["running", "done", "failed"] as const;

export interface Activity {
  readonly kind: ActivityKind;
  readonly run: string | null;
  readonly where: string;
  readonly conversation: string | null;
  readonly asked_by: string | null;
  readonly state: RunState;
  readonly steps: readonly {
    readonly title: string;
    readonly status: (typeof STEP_STATUSES)[number];
  }[];
  readonly duration_ms: number;
  readonly files: readonly string[];
  readonly added: number;
  readonly removed: number;
  /** Null when the harness reports none: the overview then says so instead of showing a zero. */
  readonly tokens: { readonly input: number; readonly output: number } | null;
  readonly error: string | null;
}

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? plainText(value).slice(0, max) : "";
/** A count somebody reports: a whole number from 0 to a billion. */
export const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), 1e9)
    : 0;

function tokensOf(usage: unknown): Activity["tokens"] {
  if (!isObject(usage)) return null;
  const input = count(usage.input);
  const output = count(usage.output);
  return input || output ? { input, output } : null;
}

/** One thing an agent did, as the workspace's feed shows it. */
export function activityOf(input: JsonObject): Activity {
  const kind = KINDS.find((k) => k === input.kind);
  if (!kind)
    throw new Refused(
      400,
      "bad_activity",
      `kind is one of ${KINDS.join(", ")}`,
    );
  return {
    kind,
    run: text(input.run, 64) || null,
    where: text(input.where, ACTIVITY_MAX.where) || "a direct message",
    conversation: text(input.conversation, 64) || null,
    asked_by: text(input.asked_by, 100) || null,
    state:
      RUN_STATES.find((s) => s === input.state) ??
      (kind === "run.started" ? "running" : "done"),
    steps: list(input.steps)
      .slice(-ACTIVITY_MAX.steps)
      .map((step) => ({
        title: text(at(step, "title"), ACTIVITY_MAX.title) || "a tool",
        status: STEP_STATUSES.find((s) => s === at(step, "status")) ?? "done",
      })),
    duration_ms: count(input.duration_ms),
    files: list(input.files)
      .slice(0, ACTIVITY_MAX.files)
      .map((file) =>
        text(
          typeof file === "string" ? file : at(file, "path"),
          ACTIVITY_MAX.path,
        ),
      )
      .filter(Boolean),
    added: count(input.added),
    removed: count(input.removed),
    tokens: tokensOf(input.usage),
    error: text(input.error, ACTIVITY_MAX.error) || null,
  };
}
