// src/review/trial.ts -- "Try it": the app runs with a change before anybody approves it, on a copy of its database, at the dev
// address of my agent's computer (packages/coordinator/src/agent/trial.ts). What is being tried comes with that agent's news; my
// tap is a line to it (`/try`), so between the two its conversation says where it stands (src/chat/errand.ts). Plain TypeScript
// (trial.test.ts).

import * as store from "../chat/chat-store.ts";
import type { AgentRow, ChatState } from "../chat/chat-store.ts";
import { errandOf } from "../chat/errand.ts";
import { checkKey } from "./agent-check.ts";
import type { ReviewSummary } from "./review-shape.ts";

type Tried = Pick<ReviewSummary, "id" | "repo" | "revision" | "head">;

const STOP = "stop";

/** The line to my agent, and the label that says what it is about. */
export const tryAsk = (review: Tried | null) => ({
  text: `/try ${review ? review.id : STOP}`,
  labels: { [store.TRY_OF]: review ? checkKey(review) : STOP },
});

/**
 * `off`: it can be tried. `going`: on its way, `step` says what it is busy with. `runs`: at `url`; `old` when the review has a
 * newer version by now. `failed`: why is in the conversation `why`.
 */
export type Trial =
  | { at: "off"; agent: string; instead: boolean }
  | { at: "going"; agent: string; step: string }
  | { at: "stopping"; agent: string }
  | { at: "runs"; agent: string; url: string; old: boolean; mine: boolean }
  | {
      at: "failed";
      agent: string;
      why: { channel: string; root: string } | null;
    };

const urlOf = (g: AgentRow): string =>
  g.trial?.hostname ? `https://${g.trial.hostname}` : "";

/** The change one of these agents' computers is trying, of any review. */
export const nowTrying = (agents: readonly AgentRow[]) =>
  agents.flatMap((g) =>
    g.trial?.now && g.trial.now.state !== "FAILED"
      ? [{ agent: g.id, review: g.trial.now.review, url: urlOf(g) }]
      : [],
  )[0] ?? null;

/** Where trying this review stands for me: null when nobody tries it and no agent of mine can. */
export function trialOf(
  state: ChatState,
  review: Tried,
  mine: readonly AgentRow[],
  now?: number,
): Trial | null {
  const able = mine.find(
    (g) => g.state !== "offline" && g.trial?.repos.includes(review.repo),
  );
  const about = able?.trial?.now;
  const here = about?.review === review.id ? about : null;
  if (able) {
    const agent = able.id;
    const asked = (of: string) =>
      errandOf(state, store.TRY_OF, of, { read: (text) => text, now });
    const start = asked(checkKey(review));
    const isOnItsWay = (e: typeof start) =>
      e?.state === "sending" || e?.state === "asked" || e?.state === "writing";
    if (here?.state === "STOPPING" || (about && isOnItsWay(asked(STOP))))
      return { at: "stopping", agent };
    if (here?.state === "STARTING")
      return { at: "going", agent, step: here.step };
    if (here?.state === "RUNNING" && !isOnItsWay(start))
      return {
        at: "runs",
        agent,
        url: urlOf(able),
        old: here.head !== review.head,
        mine: true,
      };
    if (isOnItsWay(start)) return { at: "going", agent, step: "" };
    if (here?.state === "FAILED" && here.head === review.head)
      return {
        at: "failed",
        agent,
        why: start && { channel: start.channel, root: start.root },
      };
  }
  const theirs = Object.values(state.agents).find(
    (g) =>
      g.state !== "offline" &&
      g.trial?.now?.review === review.id &&
      g.trial.now.state === "RUNNING",
  );
  if (theirs)
    return {
      at: "runs",
      agent: theirs.id,
      url: urlOf(theirs),
      old: theirs.trial?.now?.head !== review.head,
      mine: false,
    };
  return able
    ? {
        at: "off",
        agent: able.id,
        instead: !!about && about.state !== "FAILED",
      }
    : null;
}
