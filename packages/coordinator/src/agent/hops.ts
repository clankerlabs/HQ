// How long agents have been starting each other with no person in between.
import type { BoardMessage, Writer } from "../client/wire.ts";
import { isFrontendProfile } from "./addressing.ts";
import { messagesOf, type BoardPosts } from "./board-posts.ts";

/**
 * How many runs in a row agents may start for each other with no person in between: the next one asks the owner
 * first. A run's own answer never starts another agent, but what an agent posts with a tool does, so two agents can
 * keep each other going. Each run says where it stands in its label `run.hops`: 0 when a person started it, else one
 * more than the run it came from.
 */
export const MAX_HOPS = 10;

const hopsIn = (run: BoardMessage | undefined): number =>
  Number(run?.labels?.["run.hops"]) || 0;
const writtenAt = (m: BoardMessage): number => Date.parse(m.createdAt ?? "");

/** An agent's runs that began before `m`, in the threads that hold the label. */
async function runsBefore(
  posts: BoardPosts,
  m: BoardMessage,
  agent: string,
  label: string,
  limit: number,
): Promise<BoardMessage[]> {
  const { threads = [] } = await posts.threadsWith(label, agent, limit);
  const whole = await Promise.all(
    threads.map((t) => t.message && posts.threadIfThere(t.message.id)),
  );
  return whole
    .flatMap(messagesOf)
    .filter(
      (run) =>
        run.labels?.run !== undefined &&
        run.by?.actor === agent &&
        writtenAt(run) <= writtenAt(m),
    );
}

const wroteAsAgent = (by: Writer | undefined): by is { actor: string } =>
  !!by?.actor && !!by.profile && !isFrontendProfile(by.profile);

/**
 * How many runs in a row agents started to get to message `m`: 0 when a person wrote it. Read off the board (the runs
 * of the agent that wrote it: the ones under way when it did, else its last), so it holds however the message was
 * posted and no agent has to say it of itself. A read that fails is thrown, and the message is tried again, never
 * counted on a guess.
 */
export async function hopsOf(
  posts: BoardPosts,
  m: BoardMessage,
): Promise<number> {
  if (!wroteAsAgent(m.by)) return 0;
  const { actor } = m.by;
  const open = (await runsBefore(posts, m, actor, "run=running", 20)).filter(
    (run) => run.labels?.run === "running",
  );
  if (open.length) return 1 + Math.max(...open.map(hopsIn));
  const [last] = (await runsBefore(posts, m, actor, "run", 10)).sort(
    (a, b) => writtenAt(b) - writtenAt(a),
  );
  return 1 + hopsIn(last);
}
