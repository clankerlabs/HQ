// src/chat/use-ask.ts -- writing to one of the person's OWN agents from anywhere: `ask` puts a draft in the message box of
// a new conversation (nothing is sent; the person edits and sends it), `tell` sends a line of our own, and `useFollow`
// goes to the conversation a message began. Only the owner's agents are offered (an agent answers its owner by
// default), and always on the workspace's own board: that is where they answer.

import { useCallback } from "react";

import * as store from "@/chat/chat-store.ts";
import {
  choiceLabels,
  rememberedChoice,
  withChoice,
  type ModelChoice,
} from "@/chat/models.ts";
import type { Labels, Message } from "@/api/answers.ts";
import { replyDraft } from "@/chat/ask.ts";
import { checkDraft, checkKey } from "@/review/agent-check.ts";
import type { ReviewSummary } from "@/review/review-shape.ts";
import { boardPath } from "@/team/workspace.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { useApp } from "../app/app-context.tsx";

export interface Ask {
  /** Put `text` in the message box of a new conversation with `agent` (default: the one I last wrote to) and go there. */
  ask: (text: string, agent?: string) => void;
  /** Send `text` to `agent` as a new conversation (default: the one I last wrote to) and go there: only for words of ours, which the person pressed as they read. */
  tell: (text: string, agent?: string) => void;
  /** Have my agent draft my reply to the message `m`, which tagged me, from what I `typed` of it. It is written to me alone, into the box of that thread (src/chat/reply-draft-view.tsx). */
  draftReply: (m: Message, typed?: string) => void;
  /** Have my `agent` check a change for me. Its answer stands on the review (src/review/agent-check-view.tsx). */
  checkReview: (review: ReviewSummary, agent: string) => void;
  /** The model chosen for one of my agents, as the labels of a message to it. */
  modelLabels: (agent?: string) => Labels;
  /** Is this agent mine (its owner is the person)? */
  mine: (agent: string | null | undefined) => boolean;
  available: boolean;
}

/** Which of my agents, and which of its models, a new conversation is with: the ones chosen last, else the first agent and its own model. */
export function useMyAgent(): {
  agent: store.AgentRow | null;
  all: store.AgentRow[];
  choiceOf: (agent: store.AgentRow) => ModelChoice | null;
  /** `choice` null: the agent alone, on the model it had. */
  choose: (agent: string, choice: ModelChoice | null) => void;
} {
  const { settings, remember } = useApp();
  const all = useChat().sidebar.myAgents;
  const agent = all.find((g) => g.id === settings?.agent) ?? all[0] ?? null;
  return {
    agent,
    all,
    choiceOf: (row) => rememberedChoice(settings?.models, row),
    choose: (id, choice) =>
      void remember({
        agent: id,
        ...(choice ? { models: withChoice(settings?.models, id, choice) } : {}),
      }),
  };
}

/** Shows a message on its way where conversations begin, then the conversation it began, unless the person went elsewhere. */
export function useFollow(): (
  channel: string,
  sent: Promise<Message | null>,
) => void {
  const { navigate } = useApp();
  const { defaultBoard: board } = useChat();
  return useCallback(
    (channel, sent) => {
      if (!board) return;
      const waiting = boardPath(board, { channel });
      navigate(waiting);
      void sent.then((m) => {
        const { pathname, search } = globalThis.location;
        if (m && pathname.endsWith(waiting) && !search)
          navigate(boardPath(board, { channel, thread: m.id }), {
            replace: true,
          });
      });
    },
    [board, navigate],
  );
}

export function useAsk(): Ask {
  const { navigate } = useApp();
  const {
    me,
    defaultBoard: board,
    setCompose,
    actions,
    agentsHere,
  } = useChat();
  const { agent: last, all, choiceOf } = useMyAgent();
  const first = last?.id;
  const modelLabels = (agent?: string): Labels => {
    const row = all.find((g) => g.id === agent);
    return choiceLabels(row ? choiceOf(row) : null);
  };
  const follow = useFollow();
  const mine = useCallback(
    (agent: string | null | undefined) =>
      !!agent &&
      store.isAgent(agent) &&
      store.ownerOf(agent).toLowerCase() === String(me || "").toLowerCase(),
    [me],
  );
  const ask = useCallback(
    (text: string, agent?: string) => {
      const to = agent || first;
      if (!board || !mine(to)) return;
      const channel = store.agentChannel(to);
      setCompose({ channel, re: null, text, nonce: Date.now() });
      navigate(boardPath(board, { channel }));
    },
    [board, first, mine, navigate, setCompose],
  );
  const tell = (text: string, agent?: string) => {
    const to = agent || first;
    if (!board || !agentsHere || !actions || !mine(to)) return;
    const channel = store.agentChannel(to);
    follow(channel, actions.send({ channel, text, labels: modelLabels(to) }));
  };
  const draftReply = (m: Message, typed = "") => {
    const thread = m.re ?? m.id;
    if (first && actions)
      void actions.send({
        channel: store.agentChannel(first),
        text: replyDraft(thread, m.text, store.authorOf(m), typed),
        labels: {
          [store.REPLY_IN]: m.channel,
          [store.REPLY_TO]: thread,
          ...modelLabels(first),
        },
      });
  };
  const checkReview = (review: ReviewSummary, agent: string) => {
    if (actions && mine(agent))
      void actions.send({
        channel: store.agentChannel(agent),
        text: checkDraft(review),
        labels: { [store.CHECK_OF]: checkKey(review), ...modelLabels(agent) },
      });
  };
  return {
    ask,
    tell,
    draftReply,
    checkReview,
    modelLabels,
    mine,
    available: !!first && !!board,
  };
}
