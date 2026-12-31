// src/chat/reply-draft.ts -- the reply my agent drafts for me to a message that tagged me, as the board knows it. The draft is
// a conversation of mine with my agent whose first message carries `reply.to` (the thread it is for); where it stands is
// read off that conversation, never kept beside it. Plain TypeScript (reply-draft.test.ts).

import * as store from "./chat-store.ts";
import type { Message } from "../api/answers.ts";
import type { ChatState } from "./chat-store.ts";
import { progressOf } from "../home/recent.ts";

/** What the agent is told to put on a line of its own before the reply: what stands above it is not for the reader. */
export const REPLY_LINE = "---";

/** `sending`: on its way to the board. `asked`: no agent has taken it up yet. `none`: it ended without a reply in it. */
type DraftState =
  | "sending"
  | "unsent"
  | "asked"
  | "writing"
  | "needs"
  | "ready"
  | "none";
export interface ReplyDraft {
  /** The conversation it is written in; a post on its way has only its key. */
  readonly root: string;
  readonly channel: string;
  readonly agent: string;
  readonly state: DraftState;
  /** The reply as far as it is written. */
  readonly text: string;
  /** The answer being written, to stop it. */
  readonly run: string | null;
  /** The question of the agent's that waits for me. */
  readonly ask: { readonly id: string; readonly wants: string } | null;
}

/** The reply in an answer: what follows its first line that is only `---`. */
export function replyIn(answer: string): string {
  const lines = answer.split("\n");
  const at = lines.findIndex((l) => l.trim() === REPLY_LINE);
  return at < 0
    ? ""
    : lines
        .slice(at + 1)
        .join("\n")
        .trim();
}

/** The newest draft of my reply to `tag`: one asked for before that message was written is of something else. */
export function draftOf(
  state: ChatState,
  tag: Message,
  now: number = Date.now(),
): ReplyDraft | null {
  const thread = tag.re ?? tag.id;
  const post = state.pending.findLast(
    (p) => p.labels?.[store.REPLY_TO] === thread,
  );
  if (post)
    return {
      root: post.key,
      channel: post.channel,
      agent: store.channelAgent(post.channel) ?? "",
      state: post.failed === null ? "sending" : "unsent",
      text: "",
      run: null,
      ask: null,
    };
  const root = Object.values(state.messages)
    .filter(
      (m) =>
        !m.re &&
        !m.deleted &&
        m.labels?.[store.REPLY_TO] === thread &&
        store.isMine(state, m) &&
        store.at(m) >= store.at(tag),
    )
    .sort((a, b) => store.at(a) - store.at(b))
    .at(-1);
  if (!root) return null;
  const is = {
    root: root.id,
    channel: root.channel,
    agent: store.channelAgent(root.channel) ?? "",
    text: "",
    run: null,
    ask: null,
  };
  const latest = store.latestRun(state, root.id);
  if (!latest) return { ...is, state: "asked" };
  const run = store.runOf(state, latest, now);
  const going = run.running || run.stopping;
  const text = replyIn(going ? progressOf(run.text).said : run.text);
  const ask = run.asks.find((a) => a.card === "pending");
  if (ask)
    return {
      ...is,
      state: "needs",
      text,
      run: run.id,
      ask: { id: ask.id, wants: ask.message.text },
    };
  if (going) return { ...is, state: "writing", text, run: run.id };
  return {
    ...is,
    state: run.state === "done" && text ? "ready" : "none",
    text,
  };
}
