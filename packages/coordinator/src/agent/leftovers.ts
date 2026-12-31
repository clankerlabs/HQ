// What the last runner of an agent left open when it died: a run that says `running`, a question nobody answered.
// Nobody else can finish them, so the next start says how they ended before it reads anything new.
import { messageOf } from "../client/errors.ts";
import { STATUS, type StatusEntry } from "./status-osc.ts";
import type { BoardMessage } from "../client/wire.ts";
import { messagesOf, sleep, type BoardPosts } from "./board-posts.ts";
import type { RunActivity, RunWhere } from "./run-report.ts";
import { PART_CHARS, WORKING, clip } from "./text.ts";

/** How many times it is tried, and how many pages of threads are read at most. */
const TRIES = 5;
const PAGES = 50;
/** What the board says of a run that was running when its runner died. */
const INTERRUPTED = "interrupted: the agent restarted";

export interface LeftoversHost {
  readonly posts: BoardPosts;
  /** The agent, as the board names it: what it wrote is its to close. */
  readonly actor: string;
  readonly owner: string;
  readonly retryMs: number;
  readonly stopped: boolean;
  whereOf(m: BoardMessage): RunWhere;
  activity(a: RunActivity): Promise<void>;
  showStatus(thread: string, entry: StatusEntry | undefined): void;
  log(line: string): void;
}

/** This agent's messages in every thread that holds a label. */
async function mineWith(
  { posts, actor }: LeftoversHost,
  label: string,
): Promise<BoardMessage[]> {
  const mine: BoardMessage[] = [];
  // The board answers the newest threads first and says where the older ones are.
  let before: string | null | undefined;
  for (let page = 0; page < PAGES; page++) {
    const { threads = [], older } = await posts.threadsWith(
      label,
      actor,
      200,
      before ?? "",
    );
    for (const { message } of threads) {
      if (!message) continue;
      // A thread that is gone has nothing left open; one that cannot be read now is not "empty": the error ends this
      // try, and the whole of it is tried again.
      const thread = await posts.threadIfThere(message.id);
      mine.push(...messagesOf(thread).filter((m) => m.by?.actor === actor));
    }
    before = older;
    if (!before) break;
  }
  return mine;
}

/** Ends a run its runner can no longer finish, with the reason on the board and on the feed. */
export async function interruptRun(
  host: LeftoversHost,
  m: BoardMessage,
): Promise<void> {
  const { posts } = host;
  host.log(`closing run ${m.id}: its runner died`);
  host.showStatus(m.re ?? m.id, STATUS.run.interrupted);
  const text =
    m.text && m.text !== WORKING
      ? `${m.text}\n\n_${INTERRUPTED}_`
      : INTERRUPTED;
  await posts.wrote(`edit the interrupted run ${m.id}`, () =>
    posts.edit(m.id, clip(text, PART_CHARS + 500)),
  );
  await posts.wrote(`label the interrupted run ${m.id}`, () =>
    posts.label(m.id, { run: "failed", "run.reason": "interrupted" }),
  );
  const startedAt = Date.parse(m.createdAt ?? "") || Date.now();
  await host.activity({
    kind: "run.finished",
    run: m.id,
    where: host.whereOf(m),
    conversation: null,
    asked_by: host.owner,
    state: "failed",
    steps: [],
    duration_ms: Math.max(0, Date.now() - startedAt),
    files: [],
    added: 0,
    removed: 0,
    usage: null,
    error: INTERRUPTED,
  });
}

async function closeQuestion(
  { posts, log }: LeftoversHost,
  { id, text }: BoardMessage,
): Promise<void> {
  log(`closing question ${id}: its runner died`);
  await posts.wrote(`close the question ${id}`, () =>
    posts.label(id, { answer: "expired" }),
  );
  await posts.wrote(`edit the question ${id}`, () =>
    posts.edit(
      id,
      `${text}\n\n_This question is closed: the agent restarted._`,
    ),
  );
}

/** Closes everything once. It lists what is still open, so doing it again only does what is left. */
async function closeAll(host: LeftoversHost): Promise<void> {
  const open = new Map<string, BoardMessage>();
  for (const label of ["run=running", "ask"])
    for (const m of await mineWith(host, label)) open.set(m.id, m);
  for (const m of open.values()) {
    if (m.labels?.run === "running") await interruptRun(host, m);
    else if (m.labels?.ask !== undefined && m.labels.answer === undefined)
      await closeQuestion(host, m);
  }
}

/** Closes what was left open; a refused read does not end it, because this is what makes `running` mean something. */
export async function closeLeftovers(host: LeftoversHost): Promise<void> {
  for (let attempt = 1; attempt <= TRIES && !host.stopped; attempt++) {
    try {
      return await closeAll(host);
    } catch (e) {
      host.log(
        `could not close what the last start left open (try ${attempt}): ${messageOf(e)}`,
      );
      if (attempt < TRIES) await sleep(host.retryMs * 2 ** (attempt - 1));
    }
  }
}
