// src/chat/errand.ts -- something I had my own agent do for a place in the app (draft my reply, check a change), as the board
// knows it: a conversation of mine with my agent whose first message carries a label saying what it is about. Where it stands is
// read off that conversation, never kept beside it. Plain TypeScript (reply-draft.test.ts, agent-check.test.ts).

import * as store from "./chat-store.ts";
import type { ChatState } from "./chat-store.ts";
import { progressOf } from "../home/recent.ts";

/** `sending`: on its way to the board. `asked`: no agent has taken it up yet. `none`: it ended without what was asked for. */
type ErrandState =
  | "sending"
  | "unsent"
  | "asked"
  | "writing"
  | "needs"
  | "ready"
  | "none";
export interface Errand {
  /** The conversation it is done in; a post on its way has only its key. */
  readonly root: string;
  readonly channel: string;
  readonly agent: string;
  readonly state: ErrandState;
  /** What was asked for, as far as it is written. */
  readonly text: string;
  /** The answer being written, to stop it. */
  readonly run: string | null;
  /** The question of the agent's that waits for me. */
  readonly ask: { readonly id: string; readonly wants: string } | null;
}

/** The newest errand whose `label` says `about`. `read` takes what was asked for out of an answer, "" when it is not in it. */
export function errandOf(
  state: ChatState,
  label: string,
  about: string,
  {
    since = 0,
    read,
    now = Date.now(),
  }: { since?: number; read: (answer: string) => string; now?: number },
): Errand | null {
  const post = state.pending.findLast((p) => p.labels?.[label] === about);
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
        m.labels?.[label] === about &&
        store.isMine(state, m) &&
        store.at(m) >= since,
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
  const text = read(going ? progressOf(run.text).said : run.text);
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
