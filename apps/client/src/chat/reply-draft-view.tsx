// src/chat/reply-draft-view.tsx -- "Draft reply" where the reply is written: above the message box of a thread that tags me,
// one tap has my agent write my answer INTO the box. The box is its while it writes and mine when it is done: I change
// it, send it, or take it back. Nothing starts and nothing is sent without me (src/chat/reply-draft.ts reads where it stands).

import { useEffect, useRef, useState } from "react";
import { PenLine } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import type { Message } from "@/api/answers.ts";
import { askSubject } from "@/chat/ask-text.ts";
import { CHAT } from "@/copy/index.ts";
import { getDraft, setDraft } from "@/composer/drafts.ts";
import type { Errand } from "@/chat/errand.ts";
import { draftOf } from "@/chat/reply-draft.ts";
import { boardPath } from "@/team/workspace.ts";
import { useApp } from "@/app/app-context.tsx";
import { Decide } from "@/home/decide.tsx";
import { useAsk } from "@/chat/use-ask.ts";
import { useRead } from "@/app/use-read.ts";
import { opened, useChat } from "./chat-provider.tsx";

/** Which draft this box took, and what stood in it before; `before` is null once it was taken back. */
interface Took {
  readonly root: string;
  readonly before: string | null;
}
const tookOf = (key: string): Took | null =>
  JSON.parse(getDraft(`${key}:took`) || "null") as Took | null;

export interface Drafting {
  /** My agent has the box: what it wrote so far, and what the box says until there is something. */
  readonly writing: {
    readonly text: string;
    readonly says: string;
    readonly stop: (() => void) | null;
  } | null;
  /** What stands above the box. */
  readonly band: React.ReactNode;
}

/** The draft of my reply to `tag` in the box kept under `key`: `text` is what stands in it, `put` changes it. */
export function useReplyDraft(
  tag: Message | null,
  key: string,
  text: string,
  put: (text: string) => void,
): Drafting {
  const { state, board, defaultBoard, sidebar, agentsHere, actions } =
    useChat();
  const { navigate } = useApp();
  const { draftReply, available } = useAsk();
  // My agents answer on the workspace's own board only.
  const here =
    tag && agentsHere && available && board === defaultBoard ? tag : null;
  const channels = here
    ? sidebar.myAgents.map((g) => store.agentChannel(g.id))
    : [];
  useRead(
    actions && channels.length
      ? () => Promise.all(channels.map((c) => actions.openChannel(c)))
      : null,
    [actions, channels.join(" ")],
  );
  const [took, setTook] = useState(() => tookOf(key));
  useEffect(() => setTook(tookOf(key)), [key]);
  const d = here ? draftOf(state, here) : null;
  const offline = !!d && store.agentState(state, d.agent) === "offline";
  const busy =
    !!d &&
    !offline &&
    (d.state === "sending" || d.state === "asked" || d.state === "writing");
  const wasBusy = useRef(false);
  const keep = (t: Took) => {
    setDraft(`${key}:took`, JSON.stringify(t));
    setTook(t);
  };
  const fresh = d?.state === "ready" && took?.root !== d.root ? d : null;
  const take = (r: Errand) => {
    keep({ root: r.root, before: text });
    put(r.text);
  };
  useEffect(() => {
    // What I typed meanwhile is not written over: then the draft waits for a tap.
    if (fresh && (wasBusy.current || !text)) take(fresh);
    wasBusy.current = busy;
  });
  if (!here) return { writing: null, band: null };
  const name = d ? store.nameOf(state, d.agent) : "";
  const start = (
    <Button
      key="start"
      type="button"
      variant="outline"
      size="sm"
      className="rounded-(--radius-pill) pointer-coarse:h-11"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => draftReply(here, text)}
      data-testid="draft-reply"
    >
      <PenLine />
      {CHAT.draftReply}
    </Button>
  );
  const read =
    d && board
      ? () => navigate(boardPath(board, { channel: d.channel, thread: d.root }))
      : undefined;
  const row =
    "mb-2 flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground";
  let band: React.ReactNode = <div className={row}>{start}</div>;
  if (busy) band = null;
  else if (d?.state === "unsent") {
    const post = state.pending.find((p) => p.key === d.root);
    band = (
      <div className={row}>
        <span role="alert" className="text-destructive">
          {CHAT.draftUnsent}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => post && opened(actions).retry(post)}
        >
          {CHAT.tryAgain}
        </Button>
      </div>
    );
  } else if (d?.state === "needs" && d.ask) {
    const wants = askSubject(d.ask.wants);
    band = (
      <div
        className="mb-2 flex flex-col gap-2 text-sm"
        data-testid="draft-asks"
      >
        <span className="text-xs text-muted-foreground">
          {CHAT.draftAsks(name)}
        </span>
        {wants ? (
          <code className="line-clamp-6 rounded-(--radius-inline) bg-muted px-2 py-1.5 font-mono text-[13px] break-words whitespace-pre-wrap">
            {wants}
          </code>
        ) : null}
        <Decide ask={d.ask.id} id="draft" />
      </div>
    );
  } else if (offline && d && d.state !== "ready" && d.state !== "none")
    band = <p className={row}>{CHAT.agentOffline(name)}</p>;
  else if (fresh)
    band = (
      <div className={row}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => take(fresh)}
          data-testid="draft-use"
        >
          {CHAT.draftUse}
        </Button>
      </div>
    );
  else if (d?.state === "none")
    band = (
      <div className={row}>
        {start}
        <button
          type="button"
          className="tap underline"
          onClick={read}
          data-testid="draft-none"
        >
          {CHAT.draftNone(name)}
        </button>
      </div>
    );
  else if (d && took?.root === d.root && took.before !== null && text) {
    const before = took.before;
    band = (
      <div className={row}>
        <button
          type="button"
          className="tap hover:text-foreground"
          onClick={read}
          data-testid="draft-by"
        >
          {CHAT.draftedBy(name)}
        </button>
        <button
          type="button"
          className="tap font-medium text-foreground"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            keep({ root: d.root, before: null });
            put(before);
          }}
          data-testid="draft-undo"
        >
          {CHAT.undo}
        </button>
      </div>
    );
  }
  const run = d?.run;
  return {
    writing:
      busy && d
        ? {
            text: d.text,
            says: CHAT.drafting(name),
            stop: run
              ? () =>
                  void opened(actions)
                    .stop(run)
                    .catch(() => {})
              : null,
          }
        : null,
    band,
  };
}
