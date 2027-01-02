// src/chat/reply-draft.ts -- the reply my agent drafts for me to a message that tagged me: an errand (src/chat/errand.ts) whose
// first message carries `reply.to`, the thread it is for. Plain TypeScript (reply-draft.test.ts).

import * as store from "./chat-store.ts";
import type { Message } from "../api/answers.ts";
import type { ChatState } from "./chat-store.ts";
import { errandOf, type Errand } from "./errand.ts";

/** What the agent is told to put on a line of its own before the reply: what stands above it is not for the reader. */
export const REPLY_LINE = "---";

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
export const draftOf = (
  state: ChatState,
  tag: Message,
  now: number = Date.now(),
): Errand | null =>
  errandOf(state, store.REPLY_TO, tag.re ?? tag.id, {
    since: store.at(tag),
    read: replyIn,
    now,
  });
