// src/review/review-finish-lifecycle.ts -- what a person says of a change as ONE lifecycle: their drafts, their
// decision with its words and what the agent is sent go with one press, in this order, each step only when there is something to do.
//
//   choosing  nothing is pressed yet: comment, approve or ask for changes
//   posting   the drafts are being posted as comments
//   deciding  the decision is being set
//   sending   the open comments are on their way to the agent that asked
//   failed    a step did not take: what went before it stands, and Try again goes on FROM that step
//             (so a comment is never posted twice and a decision is not taken again)
//   done      all of it went
//
// The decision goes before the message to the agent: an agent that answers at once with a new revision
// puts the review back to open, and a decision taken after that would be about work nobody has read.
//
// `createFinish` runs it; the buttons are src/review/finish-review.tsx; both are decided in
// review-finish-lifecycle.test.ts.

import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

import { anchorKey } from "./review.ts";
import type { ReviewComment, ReviewState } from "./review-shape.ts";
import type { DraftComment } from "./review.ts";

const steps = {
  post: { to: "posting" },
  decide: { to: "deciding" },
  send: { to: "sending" },
} as const;

export const finishing = defineLifecycle({
  name: "finish_review",
  initial: "choosing",
  events: ["post", "decide", "send", "finish", "fail"],
  states: {
    choosing: { on: steps },
    posting: {
      on: {
        decide: steps.decide,
        send: steps.send,
        finish: { to: "done" },
        fail: { to: "failed" },
      },
    },
    deciding: {
      on: { send: steps.send, finish: { to: "done" }, fail: { to: "failed" } },
    },
    sending: { on: { finish: { to: "done" }, fail: { to: "failed" } } },
    failed: { on: steps },
    done: { terminal: true },
  },
});

export type FinishState = (typeof finishing.stateNames)[number];
type Step = "post" | "decide" | "send";

/** What one press asks for. `decision` null is only the comments; `note` is what is said with the decision; `send` holds the comments already there to send. */
export interface FinishPlan {
  drafts: readonly DraftComment[];
  decision: ReviewState | null;
  note: string | null;
  toAgent: boolean;
  send: readonly number[];
}

export interface FinishCalls {
  /** The comments the review holds now (read before posting is tried again). */
  comments(): Promise<readonly ReviewComment[]>;
  post(drafts: readonly DraftComment[]): Promise<readonly ReviewComment[]>;
  /** The drafts are comments now: the browser's copies go. */
  posted(): void;
  decide(state: ReviewState, note: string | null): Promise<unknown>;
  send(ids: readonly number[]): Promise<unknown>;
}

export interface FinishSnapshot {
  state: FinishState;
  error: unknown;
}

/** Is there anything for this press to do? */
export const planned = (p: FinishPlan): boolean =>
  p.drafts.length > 0 ||
  p.decision !== null ||
  (p.toAgent && p.send.length > 0);

export function createFinish({
  me,
  calls,
  onChange,
}: {
  me: string;
  calls: FinishCalls;
  onChange: (s: FinishSnapshot) => void;
}) {
  let snap: FinishSnapshot = { state: finishing.initial, error: null };
  let left: Step[] = [];
  let plan: FinishPlan | null = null;
  let posted: number[] = [];

  const move = (
    event: (typeof finishing.events)[number],
    error: unknown = null,
  ): boolean => {
    const r = transition(finishing, snap.state, event);
    if (!r.ok) return false;
    snap = { state: r.state, error };
    onChange(snap);
    return true;
  };

  // A post whose answer was lost may have landed: what is there already, word for word, is not posted again.
  const post = async (p: FinishPlan, again: boolean) => {
    const mine = again
      ? (await calls.comments()).filter((c) => c.author === me)
      : [];
    const landed = (d: DraftComment) =>
      mine.find((c) => anchorKey(c) === anchorKey(d) && c.body === d.body);
    const there = p.drafts.flatMap((d) => landed(d)?.id ?? []);
    const rest = p.drafts.filter((d) => !landed(d));
    const made = rest.length ? await calls.post(rest) : [];
    posted = [...there, ...made.map((c) => c.id)];
    calls.posted();
  };

  const run = async (again: boolean): Promise<boolean> => {
    if (!plan) return false;
    const p = plan;
    let first = again;
    for (let at = left[0]; at; at = left[0]) {
      if (!move(at)) return false;
      try {
        if (at === "post") await post(p, first);
        else if (at === "decide" && p.decision)
          await calls.decide(p.decision, p.note);
        else if (at === "send")
          await calls.send([...new Set([...p.send, ...posted])]);
      } catch (e) {
        move("fail", e);
        return false;
      }
      first = false;
      left = left.slice(1);
    }
    return move("finish");
  };

  return {
    snapshot: () => snap,
    /** One press: everything in `p`, in order. Refused while one is under way. */
    async start(p: FinishPlan): Promise<boolean> {
      if (snap.state !== "choosing" || !planned(p)) return false;
      plan = p;
      left = [
        ...(p.drafts.length ? (["post"] as const) : []),
        ...(p.decision ? (["decide"] as const) : []),
        ...(p.toAgent && (p.send.length || p.drafts.length || p.note)
          ? (["send"] as const)
          : []),
      ];
      return run(false);
    },
    /** Try again, from the step that failed. */
    async retry(): Promise<boolean> {
      return snap.state === "failed" ? run(true) : false;
    },
  };
}
