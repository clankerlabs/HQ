// `hq board task create|complete`: handing work to an agent and hearing back, and finishing a task with a result.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Failure,
  ask,
  printJson,
  type Access,
  type Terminal,
} from "./board-access.ts";
import { messageOf } from "../client/errors.ts";
import { UsageError, textOption, type Values } from "../commands/table.ts";
import type {
  BoardCaller,
  BoardEvents,
  BoardMessage,
  Task,
  Thread,
} from "../client/wire.ts";

/** What a task's completion body may hold, in bytes: the gateway refuses more, and so does this CLI before it sends. */
export const BODY_MAX_BYTES = 64 * 1024;
/** The exit code of `task create --wait` that ran out of time: the one `timeout(1)` uses. */
export const EXIT_TIMEOUT = 124;
const WAIT_DEFAULT_S = 1800;
const POLL_S = 25;
const RETRY_MAX_S = 10;
/** A feed that answers at once with nothing new must not become a busy loop. */
const POLL_MIN_MS = 200;

/** A text given on the command line, or `@file` for the contents of a file. */
function textOf(value: string, what: string): string {
  if (!value.startsWith("@")) return value;
  const file = value.slice(1);
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    throw new Failure(`${what}: cannot read ${file}: ${messageOf(e)}`, 2);
  }
}

/** The actor `--to` names: an agent of the caller (`claude`, `alice.claude`), or an actor as the board spells it. */
function assignee(to: string, me: BoardCaller): string {
  if (to.includes(":")) return to;
  const [owner = ""] = me.handle.split("/");
  const profile = to.includes("+")
    ? to.split("+").pop()
    : owner && to.startsWith(`${owner}.`)
      ? to.slice(owner.length + 1)
      : to;
  return `${me.principal}+${profile}`;
}

/** How long `--wait` waits, in seconds. */
function waitSeconds(flags: Values): number {
  const given = textOption(flags, "timeout");
  if (given === undefined) return WAIT_DEFAULT_S;
  const seconds = Number(given);
  if (!flags.wait || !(seconds > 0))
    throw new UsageError(
      "--timeout is a number of seconds above 0, and goes with --wait",
      "board task create",
    );
  return seconds;
}

/**
 * `task create <channel> <text> [--to AGENT] [--wait [--timeout S]] [--json]`. With --wait it waits until the task
 * completes, fails or is canceled, and prints the completion body. Exit 0 completed, 1 failed or canceled, 124 out of
 * time, 2 misuse.
 */
export async function createTask(
  flags: Values,
  [channel, text = ""]: string[],
  board: Access,
  terminal: Terminal,
): Promise<number> {
  const { stdout, stderr } = terminal;
  const seconds = waitSeconds(flags);
  const to = textOption(flags, "to");
  const body = {
    channel,
    text: textOf(text, "text"),
    ...(to && {
      for: assignee(to, await ask<BoardCaller>(board, "GET", "/me")),
    }),
  };
  // Read before the task is made, so nothing that happens to it is missed.
  const { cursor = "" } = flags.wait
    ? await ask<BoardEvents>(board, "GET", "/events?last=1")
    : {};
  const { task: made } = await ask<{ task: BoardMessage & { task: Task } }>(
    board,
    "POST",
    "/tasks",
    body,
  );
  if (!flags.wait) {
    if (flags.json)
      printJson(terminal, {
        id: made.id,
        state: made.task.state,
        for: made.task.for,
      });
    else stdout.write(`${made.id}\n`);
    return 0;
  }
  stderr.write(
    `hq: task #${made.id} made${body.for ? ` for ${body.for}` : ""}; waiting up to ${seconds}s\n`,
  );
  const ended = await waitForEnd(made.id, cursor, seconds, board, terminal);
  if (!ended)
    throw new Failure(
      `timed out after ${seconds}s: task #${made.id} has not finished (it stays on the board)`,
      EXIT_TIMEOUT,
    );
  const { state, result = "", reason = "" } = ended;
  if (state === "completed") {
    if (flags.json) printJson(terminal, { id: made.id, state, body: result });
    else if (result)
      stdout.write(result.endsWith("\n") ? result : `${result}\n`);
    return 0;
  }
  if (flags.json) printJson(terminal, { id: made.id, state, reason });
  throw new Failure(
    `task #${made.id} ${state}${reason ? `: ${reason}` : ""}`,
    1,
  );
}

/** Follows a task on the board's own event feed until it ends. null: out of time. */
async function waitForEnd(
  id: string,
  cursor: string,
  seconds: number,
  board: Access,
  { stderr }: Terminal,
): Promise<Task | null> {
  const deadline = Date.now() + seconds * 1000;
  let after = cursor;
  let retryS = 1;
  for (;;) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left <= 0) return null;
    const polledAt = Date.now();
    const query = new URLSearchParams({
      re: id,
      after,
      wait: String(Math.min(POLL_S, left)),
    });
    try {
      const read = await ask<BoardEvents>(board, "GET", `/events?${query}`);
      after = read.cursor ?? after;
    } catch (e) {
      stderr.write(`hq: warning: ${messageOf(e)}; trying again\n`);
      await sleep(retryS * 1000);
      retryS = Math.min(retryS * 2, RETRY_MAX_S);
    }
    const { message } = await ask<Thread>(
      board,
      "GET",
      `/messages/${encodeURIComponent(id)}`,
    );
    const task = message?.task;
    if (task && ["completed", "failed", "canceled"].includes(task.state))
      return task;
    const waited = Date.now() - polledAt;
    if (waited < POLL_MIN_MS) await sleep(POLL_MIN_MS - waited);
  }
}

/**
 * `task complete <id> --body <text|@file>`: the words of the upstream `tasks complete` with the body as its result.
 */
export function completeTask(flags: Values, [id = ""]: string[]): string[] {
  const body = textOf(textOption(flags, "body") ?? "", "body");
  const size = Buffer.byteLength(body, "utf8");
  if (size > BODY_MAX_BYTES)
    throw new Failure(
      `body: a completion body is at most ${BODY_MAX_BYTES.toLocaleString("en-US")} bytes (64 KB), this one is ${size.toLocaleString("en-US")}`,
      2,
    );
  return ["tasks", "complete", id, ...(body ? [body] : [])];
}
