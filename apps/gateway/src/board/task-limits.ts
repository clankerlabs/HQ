// What one task may hold, and what a batch of them may be: checked before anything is written.
import type { HttpError } from "@vercel/board";
import { badRequest } from "./support.ts";
import type { Input } from "./types.ts";

type BatchTask = Input<"createTasks">["tasks"][number];
type Need = NonNullable<BatchTask["needs"]>[number];

const LEASE_MIN_S = 30;
export const LEASE_MAX_S = 3600;
const NEEDS_MAX = 20;
const OWNERS_MAX = 32;
const NOTE_MAX = 1000;
/** What a task completes with: a worker's whole answer, not a line. */
const RESULT_BYTES_MAX = 64 * 1024;
const BATCH_MAX = 100;
const KEY_MAX = 64;
const HOLD_KIND = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const grouped = (n: number): string => n.toLocaleString("en-US");

export function checkLease(seconds: number | undefined): void {
  if (
    seconds !== undefined &&
    !(seconds >= LEASE_MIN_S && seconds <= LEASE_MAX_S)
  )
    throw badRequest(
      `lease: a lease is ${LEASE_MIN_S} to ${LEASE_MAX_S} seconds`,
    );
}
export function checkNeeds(refs: readonly string[], field = "needs"): void {
  if (new Set(refs).size > NEEDS_MAX)
    throw badRequest(`${field}: a task waits for at most ${NEEDS_MAX} tasks`);
}
export function checkReason(reason: string): void {
  if (reason.length > NOTE_MAX)
    throw badRequest(
      `reason: a task's reason is at most ${grouped(NOTE_MAX)} characters`,
    );
}
export function checkResult(result: string | undefined): void {
  if (result !== undefined && Buffer.byteLength(result) > RESULT_BYTES_MAX)
    throw badRequest(
      `result: a task's result is at most ${grouped(RESULT_BYTES_MAX)} bytes (64 KB)`,
    );
}
export function checkHoldKind(kind: string | undefined): void {
  if (kind !== undefined && !HOLD_KIND.test(kind))
    throw badRequest(
      "kind: a kind is up to 64 lowercase letters, numbers, and _.-",
    );
}
export function checkOwners(owners: readonly string[] | undefined): void {
  if ((owners?.length ?? 0) > OWNERS_MAX)
    throw badRequest(
      `from: a claim takes tasks from at most ${OWNERS_MAX} owners`,
    );
}
export function checkBatch(tasks: readonly BatchTask[]): void {
  if (tasks.length > BATCH_MAX)
    throw badRequest(
      `a batch makes ${BATCH_MAX} tasks at most, and this one has ${tasks.length}: send it in parts`,
      "batch_too_large",
    );
  for (const [at, { key, needs = [] }] of tasks.entries()) {
    if ((key?.length ?? 0) > KEY_MAX)
      throw badRequest(
        `tasks.${at}.key: a task's key is at most ${KEY_MAX} characters`,
      );
    checkNeeds(
      needs.map((need) =>
        typeof need === "string" ? `id ${need}` : `key ${need.key}`,
      ),
      `tasks.${at}.needs`,
    );
  }
}

const badBatch = (problem: string): HttpError =>
  badRequest(`needs: ${problem}`, "invalid_needs");
const isKeyed = (need: Need): need is Exclude<Need, string> =>
  typeof need !== "string";

/**
 * For each task of a batch, the batch's tasks it waits for, by their place in it. Refused when two
 * tasks share a `key`, or a task waits for a `key` no task has, for itself, or for one that waits for it.
 */
export function planBatch(
  tasks: readonly BatchTask[],
): readonly (readonly number[])[] {
  const places = new Map<string, number>();
  for (const [at, { key }] of tasks.entries()) {
    if (key === undefined) continue;
    if (places.has(key))
      throw badBatch(
        `two tasks of the batch have the key ${JSON.stringify(key)}`,
      );
    places.set(key, at);
  }
  const waitsFor = tasks.map(({ needs = [] }, at) => {
    const inside = needs.filter(isKeyed).map(({ key }) => {
      const place = places.get(key);
      if (place === undefined)
        throw badBatch(
          `no task of the batch has the key ${JSON.stringify(key)}`,
        );
      if (place === at)
        throw badBatch(
          `the task with the key ${JSON.stringify(key)} waits for itself`,
        );
      return place;
    });
    return [...new Set(inside)];
  });
  // Depth first, with the path walked so far: a task met again on it waits for itself. A batch is at most 100 deep.
  const settled = new Set<number>();
  const visit = (at: number, path: readonly number[]): void => {
    if (settled.has(at)) return;
    const met = path.indexOf(at);
    if (met !== -1)
      throw badBatch(
        `the tasks with the keys ${path
          .slice(met)
          .map((place) => JSON.stringify(tasks[place]?.key))
          .join(", ")} wait for each other`,
      );
    for (const need of waitsFor[at] ?? []) visit(need, [...path, at]);
    settled.add(at);
  };
  for (const at of tasks.keys()) visit(at, []);
  return waitsFor;
}
