// src/home/home.tsx -- Home: ONE list of what you asked for and what waits on you (src/home/home-list.ts), in three groups.
// "Needs you" is whoever asked and wherever it is: a question of your agent's (answered right in its row), a sign-in, a
// review, an answer that failed, a mention, on this board and on your other boards and teams, and a connector's scheduled run. "Working" says what each
// agent does at the moment. "Done" is the rest, the newest first. A line opens its conversation. On a phone the message
// box to your agent stands under it; beside a pointer a button starts a new conversation in the wide part.

import { useMemo, useState, type ReactNode } from "react";

import { Button, cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import { firstLine } from "@/chat/chat-view.ts";
import { CHAT, GATEWAYS, HOME } from "@/copy/index.ts";
import { homeList } from "@/home/home-list.ts";
import { itemPath, type InboxItem } from "@/home/inbox.ts";
import { draftOf } from "@/chat/reply-draft.ts";
import {
  recentOf,
  titleOfThread,
  type Recent,
  type Standing,
} from "@/home/recent.ts";
import { ago, boardPath, duration, plural } from "@/team/workspace.ts";
import { useApp } from "@/app/app-context.tsx";
import { Decide } from "@/home/decide.tsx";
import { rowPath, useMerged } from "@/team/gateways.tsx";
import { boardAt } from "@/app/hooks.ts";
import { useAsk, useFollow, useMyAgent } from "@/chat/use-ask.ts";
import { useRead } from "@/app/use-read.ts";
import { useWaiting } from "@/home/use-waiting.ts";
import { WaitingRunRow } from "@/home/waiting-run.tsx";
import { useChat } from "../chat/chat-provider.tsx";
import { Composer } from "../composer/composer.tsx";
import { Suggestions } from "./suggestions.tsx";

const SHOWN = 5;

type Tone = "needs" | "working" | "done";
const DOT: Record<Tone, string> = {
  needs: "bg-primary",
  working: "bg-warning",
  done: "bg-dim/60",
};

interface LineProps {
  testID: string;
  tone: Tone;
  title: string;
  sub: string;
  /** Written since I last looked at it. */
  unread?: boolean;
  open?: boolean;
  kind?: string;
  standing?: Standing;
  onOpen: () => void;
  children?: ReactNode;
}

function Line({
  testID,
  tone,
  title,
  sub,
  unread = false,
  open = false,
  kind,
  standing,
  onOpen,
  children,
}: LineProps) {
  return (
    <li
      data-kind={kind}
      data-standing={standing}
      className={cn("flex flex-col", open && "bg-accent")}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-current={open ? "page" : undefined}
        data-testid={testID}
        data-unread={unread ? "yes" : undefined}
        className="flex min-h-14 w-full min-w-0 items-start gap-3 px-4 py-2 text-left hover:bg-accent/60"
      >
        <span
          aria-hidden
          className={cn(
            "mt-2 size-2 shrink-0 rounded-(--radius-pill)",
            DOT[tone],
          )}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            className={cn(
              "truncate text-sm",
              tone === "done" && !unread
                ? "text-body"
                : "font-medium text-foreground",
            )}
          >
            {title}
          </span>
          <span className="truncate text-xs text-muted-foreground">{sub}</span>
        </span>
      </button>
      {children}
    </li>
  );
}

function Group({
  title,
  testID,
  children,
  action,
}: {
  title: string;
  testID: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="flex flex-col" data-testid={testID}>
      <div className="flex min-h-9 items-center gap-3 px-4">
        <h2 className="eyebrow">{title}</h2>
        {action}
      </div>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}

const joined = (...parts: (string | null | undefined | false)[]): string =>
  parts.filter(Boolean).join(" · ");

/** `thread`: the conversation open beside the list. */
export function HomeList({ thread }: { thread: string | null }) {
  const { state, sidebar, board, defaultBoard, actions, me } = useChat();
  const { navigate, go } = useApp();
  const { draftReply, available } = useAsk();
  const { here, runs, away, now } = useWaiting();
  const { labelled } = useMerged(board);
  const [shown, setShown] = useState(SHOWN);
  const mine = useMemo(
    () => sidebar.myAgents.map((g) => g.id),
    [sidebar.myAgents],
  );
  const channels = mine.map(store.agentChannel);
  // Read as a channel is when it is opened; the feed keeps it current.
  useRead(
    actions
      ? () => Promise.all(channels.map((c) => actions.openChannel(c)))
      : null,
    [actions, channels.join(" ")],
  );
  const list = homeList(
    here,
    recentOf(state, mine, now).filter(
      (r) => !store.isErrand(state.messages[r.root]),
    ),
  );
  const several = mine.length > 1;

  const nameOf = (agent: string) =>
    several ? store.nameOf(state, agent) : null;
  const conversation = (root: string, agent: string): string => {
    const m = state.messages[root];
    return (m && titleOfThread(m)) || store.nameOf(state, agent);
  };
  const need = (i: InboxItem) => {
    if (i.kind === "news")
      return (
        <Line
          key={i.id}
          testID={`need-${i.id}`}
          tone="needs"
          kind={i.kind}
          title={store.titleOf(state, i.channel)}
          sub={HOME.news(i.posts)}
          onOpen={() => navigate(itemPath(board, i))}
        />
      );
    const by =
      i.kind === "mention" || i.kind === "review"
        ? store.nameOf(state, i.by)
        : "";
    const root = i.kind === "review" ? (i.conversation?.root ?? null) : i.root;
    const title =
      i.kind === "review"
        ? root && state.messages[root]
          ? conversation(root, i.by)
          : i.title
        : i.kind === "mention"
          ? firstLine(i.text) || by
          : conversation(i.root, i.agent);
    const sub =
      i.kind === "review"
        ? joined(
            HOME.review(i.conversation ? null : by),
            `${plural(i.files, "file")} +${i.added} −${i.removed}`,
          )
        : i.kind === "mention"
          ? joined(HOME.mentioned(by), store.titleOf(state, i.channel))
          : joined(CHAT.inboxKinds[i.kind], nameOf(i.agent), ago(now, i.at));
    const tag =
      i.kind === "mention" && available ? store.tagOf(state, i.root) : null;
    const draft = tag && draftOf(state, tag, now);
    const drafted = draft && draft.state !== "none" ? draft : null;
    return (
      <Line
        key={i.id}
        testID={`need-${i.id}`}
        tone="needs"
        kind={i.kind}
        title={title}
        sub={sub}
        open={!!root && root === thread}
        onOpen={() =>
          navigate(itemPath(i.kind === "review" ? defaultBoard : board, i))
        }
      >
        {tag ? (
          <Button
            size="sm"
            variant="outline"
            className="mr-4 mb-3 ml-9 self-start max-sm:self-stretch"
            onClick={() => {
              if (!drafted) draftReply(tag);
              navigate(itemPath(board, i));
            }}
            data-testid={`need-${i.id}-draft`}
          >
            {!drafted
              ? CHAT.draftReply
              : drafted.state === "ready"
                ? CHAT.draftRead
                : CHAT.draftGoing}
          </Button>
        ) : null}
        {i.kind === "ask" ? (
          <span className="flex flex-col gap-2 pr-4 pb-3 pl-9">
            {i.wants ? (
              <code
                className="line-clamp-6 rounded-(--radius-inline) bg-muted px-2 py-1.5 font-mono text-[13px] break-words whitespace-pre-wrap"
                data-testid="need-wants"
              >
                {i.wants}
              </code>
            ) : null}
            <Decide ask={i.ask} id={`need-${i.id}`} />
          </span>
        ) : null}
      </Line>
    );
  };
  const line = (r: Recent, tone: Tone) => {
    const by = store.authorOf(state.messages[r.root]);
    const other =
      by &&
      !store.isAgent(by) &&
      by.toLowerCase() !== String(me || "").toLowerCase()
        ? by
        : null;
    const where =
      tone === "working"
        ? r.standing === "running"
          ? joined(r.doing || CHAT.runState.running, duration(now - r.since))
          : r.standing === "asked"
            ? HOME.asked
            : CHAT.runState[r.standing as "stale"]
        : joined(
            r.standing === "done" || r.standing === "asked"
              ? null
              : CHAT.runState[r.standing as "failed"],
            ago(now, r.at),
          );
    return (
      <Line
        key={r.root}
        testID={`recent-${r.root}`}
        tone={tone}
        standing={r.standing}
        title={r.title}
        sub={joined(other, nameOf(r.agent), where)}
        unread={tone === "done" && store.threadUnread(state, r.root)}
        open={r.root === thread}
        onOpen={() =>
          navigate(boardAt(board, { channel: r.channel, thread: r.root }))
        }
      />
    );
  };
  const more =
    list.done.length > shown || channels.some((c) => state.lists[c]?.older);
  const showMore = () => {
    setShown((n) => n + 20);
    if (list.done.length <= shown + 20)
      for (const c of channels) void actions?.older(c);
  };
  const mentions = here.filter((i) => i.kind === "mention");

  return (
    <>
      {here.length || runs.length || away.length ? (
        <Group
          title={HOME.needs}
          testID="home-needs"
          action={
            mentions.length > 1 ? (
              <button
                type="button"
                className="link-action ml-auto text-xs"
                onClick={() =>
                  mentions.forEach(
                    (i) => i.kind === "mention" && actions?.threadSeen(i.root),
                  )
                }
                data-testid="need-read-all"
              >
                {CHAT.inboxReadAll}
              </button>
            ) : null
          }
        >
          {runs.map((r) => (
            <WaitingRunRow key={r.run} waits={r} />
          ))}
          {list.needs.map(need)}
          {away.map((i) => (
            <Line
              key={i.id}
              testID={`need-${i.id}`}
              tone="needs"
              kind={i.kind}
              title={i.title}
              sub={joined(
                CHAT.inboxKinds[i.kind],
                labelled && (i.gatewayLabel || GATEWAYS.home),
                i.board,
              )}
              onOpen={() => go(rowPath(i.gateway, i.path))}
            >
              {i.kind === "ask" && i.wants ? (
                <code className="mr-4 mb-3 ml-9 line-clamp-6 rounded-(--radius-inline) bg-muted px-2 py-1.5 font-mono text-[13px] break-words whitespace-pre-wrap">
                  {i.wants}
                </code>
              ) : null}
            </Line>
          ))}
        </Group>
      ) : null}
      {list.working.length ? (
        <Group title={HOME.working} testID="home-working">
          {list.working.map((r) => line(r, "working"))}
        </Group>
      ) : null}
      {list.done.length ? (
        <Group title={HOME.done} testID="home-done">
          {list.done.slice(0, shown).map((r) => line(r, "done"))}
          {more ? (
            <li className="px-4">
              <button
                type="button"
                className="tap-row min-h-11 pl-5 text-sm text-muted-foreground hover:text-foreground"
                onClick={showMore}
                data-testid="home-more"
              >
                {HOME.more}
              </button>
            </li>
          ) : null}
        </Group>
      ) : null}
    </>
  );
}

/** The message box to my agent. What is sent opens as its conversation. */
export function AskBox() {
  const { defaultBoard } = useChat();
  const { settings } = useApp();
  const { agent } = useMyAgent();
  const follow = useFollow();
  if (!agent || !defaultBoard) return null;
  const channel = store.agentChannel(agent.id);
  return (
    <div className="border-t border-border bg-background">
      {/* While the first steps are there, they hold the examples. */}
      {settings?.firstSteps ? <Suggestions agent={agent.id} row /> : null}
      <Composer
        channel={channel}
        placeholder={HOME.start}
        testID="home-composer"
        onSent={(sent) => follow(channel, sent)}
      />
    </div>
  );
}

/** Beside a pointer: a new conversation opens in the wide part. */
export function AskNew() {
  const { defaultBoard } = useChat();
  const { navigate } = useApp();
  const { agent } = useMyAgent();
  if (!agent || !defaultBoard) return null;
  return (
    <Button
      variant="outline"
      className="mx-4"
      onClick={() =>
        navigate(
          boardPath(defaultBoard, { channel: store.agentChannel(agent.id) }),
        )
      }
      data-testid="ask-new"
    >
      {HOME.askNew}
    </Button>
  );
}
