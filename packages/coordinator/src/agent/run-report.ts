// What a run changed and used, for the workspace's feed.
import path from "node:path";
import type { RunResult } from "./run.ts";
import {
  diffFiles,
  diffLines,
  type LineCounts,
} from "../repositories/checkout.ts";

/** Where each repository stands, as far as its head. */
export type Heads = Readonly<Record<string, { head: string | null }>>;

/** The repositories whose head moved, from the old head to the new. */
function movedHeads(before: Heads, after: Heads) {
  return Object.entries(after).flatMap(([repo, now]) => {
    const from = before[repo]?.head;
    return from && now.head && from !== now.head
      ? [{ repo, from, to: now.head }]
      : [];
  });
}

/** Lines in the commits a run made. */
export async function committedLines(
  root: string,
  before: Heads,
  after: Heads,
): Promise<LineCounts> {
  const each = await Promise.all(
    movedHeads(before, after).map(({ repo, from, to }) =>
      diffLines(path.join(root, repo), from, to),
    ),
  );
  return {
    added: each.reduce((n, d) => n + (d?.added ?? 0), 0),
    removed: each.reduce((n, d) => n + (d?.removed ?? 0), 0),
  };
}

/** The files of the commits a run made, as `repo/path`. */
export async function committedFiles(
  root: string,
  before: Heads,
  after: Heads,
): Promise<string[]> {
  const each = await Promise.all(
    movedHeads(before, after).map(async ({ repo, from, to }) =>
      ((await diffFiles(path.join(root, repo), from, to)) ?? []).map(
        (file) => `${repo}/${file}`,
      ),
    ),
  );
  return each.flat();
}

export interface TokenUsage {
  input: number;
  output: number;
}

const count = (v: unknown): number =>
  Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0;

/**
 * What a turn used, as the workspace's feed stores it. null is "not reported", which the overview shows as such,
 * never as zero.
 *
 * ACP's stable carrier is the `usage_update` session update: `used` (the tokens in the session's context now),
 * `size` (its window) and `cost`. `update` is the last one of the turn. An agent may also put the turn's own counts
 * on the prompt result (`usage`, with `inputTokens` and `outputTokens`: a field ACP has not made stable yet); when it
 * does they are the better number and are taken. Without them the tokens in context at the end of the turn are
 * reported as input: the least the turn read. `_meta` is never read: ACP forbids assuming anything about it.
 */
export function usageOf(
  result: { usage?: unknown } | null | undefined,
  update: { used?: unknown } | null = null,
): TokenUsage | null {
  const { inputTokens, outputTokens } = (result?.usage ?? {}) as Record<
    string,
    unknown
  >;
  const own = { input: count(inputTokens), output: count(outputTokens) };
  if (own.input || own.output) return own;
  const inContext = count(update?.used);
  return inContext ? { input: inContext, output: 0 } : null;
}

/** Where a run happened, as the feed says it: its readers may not all be in the board's channel, so never which one. */
export type RunWhere = "a direct message" | "a board thread";

export interface RunStep {
  title: string;
  status: "running" | "done" | "failed";
}

/** A run started or finished, for the workspace's feed: its steps' titles and what it changed, never the conversation. */
export type RunActivity = {
  run: string;
  where: RunWhere;
  conversation: null;
  asked_by: string;
} & (
  | { kind: "run.started" }
  | {
      kind: "run.finished";
      state: RunResult;
      steps: RunStep[];
      duration_ms: number;
      files: string[];
      added: number;
      removed: number;
      usage: TokenUsage | null;
      error?: string | null;
    }
);

/**
 * A run of another space than the workspace's own, for the same feed: that it ran and what it used, and nothing of what
 * it was about. Its id is its board's, so the board is named with it.
 */
export function inSpace(a: RunActivity, board: string): RunActivity {
  const run = `${a.run}@${board}`;
  return a.kind === "run.started"
    ? { ...a, run }
    : { ...a, run, steps: [], files: [], error: null };
}
