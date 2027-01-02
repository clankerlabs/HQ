// src/chat/channel.tsx -- what is open, in ONE column:
//
//   NewConversation  my agent's own channel with nothing chosen: what to ask, and the message box
//   Conversation     one thread: its messages, the answer as it is written, the review it led to, the message box. Its
//                    one-line header names it and holds Stop
//   Channel          a channel of the team's (or a teammate's agent's): its threads, the one written in last at the
//                    bottom, each with how the answer there stands and its reply count
//
// The list (home.tsx) stands beside it on a wide screen; on a phone each takes the whole screen.

import { useEffect } from "react";
import { ArrowLeft, ExternalLink, Settings, WifiOff } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import { writable } from "@/chat/access.ts";
import * as store from "@/chat/chat-store.ts";
import { rows } from "@/chat/chat-view.ts";
import { threadDraft } from "@/chat/ask.ts";
import { CHAT, HOME, SHARED, SHARING, TEAM } from "@/copy/index.ts";
import { TEAM_NOTES } from "@/team/team.ts";
import { boardPath, type BoardPathOptions } from "@/team/workspace.ts";
import { titleOfThread } from "@/home/recent.ts";
import { reviewPath } from "@/review/review.ts";
import { ReviewCards, useReviewsHere } from "@/review/review-card.tsx";
import { useApp } from "@/app/app-context.tsx";
import { useNarrow } from "@/app/hooks.ts";
import { useAsk, useFollow } from "@/chat/use-ask.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { StatePanel } from "@clankerlabs/common/ui";
import { opened, useChat } from "./chat-provider.tsx";
import { Composer } from "../composer/composer.tsx";
import { Suggestions } from "../home/suggestions.tsx";
import { messageOf } from "@/api/failure.ts";
import { Message, Pending } from "./message.tsx";
import { DayDivider, Timeline } from "./timeline.tsx";

const AGENT_STATUS: Readonly<Record<string, string>> = CHAT.agentStatus;

// Where a board's page is: a screen of a board always has one open; home is where a missing one would go.
const boardTo = (board: string | null, opts?: BoardPathOptions): string =>
  board ? boardPath(board, opts) : "/";

const HEADER =
  "flex min-h-14 shrink-0 items-center gap-2 border-b border-border bg-background px-2 pt-[env(safe-area-inset-top)] sm:px-4";

function Back({ onBack, testID }: { onBack: () => void; testID: string }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={onBack}
      data-testid={testID}
      aria-label={CHAT.back}
    >
      <ArrowLeft className="size-5" />
    </Button>
  );
}

/** Where the message box would be, in a channel I only read. */
function OnlySome() {
  return (
    <p
      className="border-t border-border px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-center text-sm text-muted-foreground"
      data-testid="only-some"
    >
      {SHARING.onlySome}
    </p>
  );
}

/** Said over what is open while nothing new can arrive. */
function Offline() {
  const { live, side } = useChat();
  const text =
    side && side.fatal
      ? CHAT.sideLost
      : !live.live && live.error
        ? CHAT.offline
        : null;
  if (!text) return null;
  return (
    <p
      className="flex items-center gap-2 border-b border-border bg-card px-4 py-2 text-xs text-warning"
      role="status"
      data-testid={side && side.fatal ? "side-fatal" : "offline"}
    >
      <WifiOff className="size-3.5 shrink-0" />
      {text}
    </p>
  );
}

function Header({
  channel,
  onBack,
}: {
  channel: string;
  onBack: (() => void) | null;
}) {
  const { state, board } = useChat();
  const { navigate } = useApp();
  const agent = store.channelAgent(channel);
  const status = agent ? store.agentState(state, agent) : null;
  const from = store.remoteOf(state);
  const partner = store.sharedWith(state, channel)?.partner;
  const outside = from
    ? SHARED.from(from.hq)
    : partner && SHARED.header(partner);
  return (
    <header className={HEADER} data-testid="channel-header">
      {onBack ? <Back onBack={onBack} testID="channel-back" /> : null}
      <h1 className="flex min-w-0 flex-1 items-baseline gap-2 pl-2 text-base font-semibold sm:pl-0">
        <span className="truncate" data-testid="channel-title">
          {store.titleOf(state, channel)}
        </span>
        {agent && status ? (
          <span
            className="shrink-0 text-xs font-normal text-muted-foreground"
            data-testid="channel-status"
          >
            {AGENT_STATUS[status] || status}
          </span>
        ) : null}
        {outside ? (
          <span
            className="shrink-0 text-xs font-normal text-primary"
            data-testid="channel-outside"
          >
            {outside}
          </span>
        ) : null}
      </h1>
      {/* Who can read a channel, and the apps that post in it: an agent's own channel has neither, and another company's is set there. */}
      {!agent && !from ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={() =>
            navigate(boardTo(board, { page: "access", of: channel }))
          }
          data-testid="channel-settings"
          aria-label={SHARING.button}
          title={SHARING.button}
        >
          <Settings className="size-5" />
        </Button>
      ) : null}
    </header>
  );
}

/** Where a conversation with my agent begins. What is sent opens as the conversation it is. */
function NewConversation({
  channel,
  agent,
  onBack,
}: {
  channel: string;
  agent: string;
  onBack: (() => void) | null;
}) {
  const { state, me, board } = useChat();
  const { navigate } = useApp();
  const follow = useFollow();
  const pending = store.pendingIn(state, channel, null);
  const name = store.nameOf(state, agent);
  const auth = store.agentAuth(state, agent);
  const status = store.agentState(state, agent);
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="new-conversation"
    >
      {onBack ? (
        <header className={HEADER}>
          <Back onBack={onBack} testID="channel-back" />
        </header>
      ) : null}
      <Offline />
      <div
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        data-testid="threads"
      >
        {pending.length ? (
          <div className="mx-auto mt-auto w-full max-w-3xl pb-3">
            {pending.map((p) => (
              <Pending
                key={p.key}
                p={p}
                onLanded={(sent) => follow(channel, sent)}
              />
            ))}
          </div>
        ) : (
          <div
            className="m-auto flex w-full flex-col items-center gap-3 px-6 py-8 text-center"
            data-testid="channel-empty"
          >
            <h1 className="text-xl font-semibold" data-testid="channel-title">
              {HOME.start}
            </h1>
            {/* Only what keeps it from answering is said of it. */}
            {auth === "needed" ? (
              <p className="text-sm text-warning" data-testid="channel-signin">
                {CHAT.signInHint}
              </p>
            ) : status === "offline" ? (
              <p
                className="text-sm text-muted-foreground"
                data-testid="channel-status"
              >
                {CHAT.agentOffline(name)}
              </p>
            ) : null}
            {me ? <Suggestions agent={agent} /> : null}
          </div>
        )}
      </div>
      <Composer
        channel={channel}
        placeholder={HOME.what}
        autoFocus={!onBack}
        onSent={(sent) => follow(channel, sent)}
        onAgent={(id) =>
          navigate(boardTo(board, { channel: store.agentChannel(id) }), {
            replace: true,
          })
        }
      />
    </div>
  );
}

// One thread. `id` may be any message of it (a link from an alert names the question, not the root): the thread around
// it is read, and its root is what the conversation is called by.
function Conversation({ channel, id }: { channel: string; id: string }) {
  const narrow = useNarrow();
  const { state, me, actions, board } = useChat();
  const { navigate } = useApp();
  const { ask, available } = useAsk();
  const read = useRead(actions ? () => actions.openThread(id) : null, [
    id,
    actions,
  ]);
  const stopping = useSubmit(); // a refusal is said by the provider
  const known = state.messages[id];
  const root = known && known.re ? known.re : id;
  const list = store.thread(state, root);
  const newest = list.at(-1)?.id ?? null;
  // Read up to its newest message, while I am looking (what Home counts as seen).
  useEffect(() => {
    if (newest && actions) actions.threadSeen(root);
  }, [root, newest, actions]);
  const agent = store.channelAgent(channel);
  const mine =
    !!agent &&
    store.ownerOf(agent).toLowerCase() === String(me || "").toLowerCase();
  const reviews = useReviewsHere(agent, root);
  const first = state.messages[root];
  const latest = store.latestRun(state, root);
  const run = latest ? store.runOf(state, latest) : null;
  const going = !!run && run.mine && (run.running || run.stopping);
  // Back: to Home from a conversation of mine, which the wide list shows anyway; else to the channel it is in.
  const back = mine
    ? narrow
      ? () => navigate(boardTo(board))
      : null
    : () => navigate(boardTo(board, { channel }), { replace: true });
  if (!list.length) {
    const out = {
      label: CHAT.back,
      onPress: () => navigate(boardTo(board, { channel }), { replace: true }),
    };
    // Not there is final; a failed read has a way to try again.
    if (read.state === "failed")
      return (
        <StatePanel
          tone="warning"
          title={CHAT.couldNotLoad}
          detail={messageOf(read.error)}
          testID="thread-retry"
          actions={[{ label: CHAT.tryAgain, onPress: read.again }, out]}
        />
      );
    if (read.state === "missing")
      return (
        <StatePanel
          tone="warning"
          title={CHAT.notHere}
          detail={messageOf(read.error)}
          testID="thread-missing"
          actions={[out]}
        />
      );
  }
  const host = mine ? store.previewOf(state, agent) : null;
  const tag = store.tagOf(state, root);
  const title =
    (first && titleOfThread(first)) || store.titleOf(state, channel);
  const shown = rows(list, { now: Date.now() });
  const days = shown.filter((r) => r.type === "day").length > 1;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="conversation">
      <header className={HEADER}>
        {back ? <Back onBack={back} testID="pane-back" /> : null}
        <h1
          className={cn(
            "min-w-0 flex-1 truncate text-base font-semibold",
            back && "pl-1",
          )}
          data-testid="conversation-title"
        >
          {title}
        </h1>
        {/* A teammate's agent answers only them: what I want to know of it, I ask mine, which reads the same thread. */}
        {mine || !available ? null : (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              ask(threadDraft(root, title, agent && store.ownerOf(agent)))
            }
            data-testid="ask-mine"
          >
            {CHAT.askMine}
          </Button>
        )}
        {reviews[0] && !narrow ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              reviews[0] &&
              navigate(reviewPath(reviews[0].id), {
                state: { from: boardTo(board, { channel, thread: root }) },
              })
            }
            data-testid="conversation-changes"
          >
            {HOME.changes}
          </Button>
        ) : null}
        {host && !narrow ? (
          <Button asChild variant="ghost" size="sm">
            <a
              href={`https://${host}`}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="conversation-preview"
            >
              {HOME.preview}
              <ExternalLink />
            </a>
          </Button>
        ) : null}
        {going && run ? (
          <Button
            variant="outline"
            size="sm"
            disabled={
              run.stopping || stopping.busy || stopping.state === "done"
            }
            onClick={() => stopping.run(() => opened(actions).stop(run.id))}
            data-testid="run-stop"
          >
            {run.stopping || stopping.busy || stopping.state === "done"
              ? CHAT.stopping
              : CHAT.stop}
          </Button>
        ) : null}
      </header>
      <Offline />
      <Timeline
        testID={`thread-${root}`}
        more={store.hasOlderReplies(state, root)}
        onOlder={() => opened(actions).olderReplies(root)}
        moreLabel={CHAT.loadEarlierReplies}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          {shown.map((r) =>
            r.type === "day" ? (
              days ? (
                <DayDivider key={r.key} label={r.label} />
              ) : null
            ) : (
              <Message
                key={r.key}
                m={r.message}
                head={r.head}
                me={me}
                inThread
                plain={mine}
              />
            ),
          )}
          {store.pendingIn(state, channel, root).map((p) => (
            <Pending key={p.key} p={p} />
          ))}
          <ReviewCards reviews={reviews} channel={channel} root={root} />
        </div>
      </Timeline>
      {agent || writable(state.me?.can ?? null, channel) ? (
        <Composer
          channel={channel}
          re={root}
          tag={tag}
          placeholder={
            agent && !mine
              ? CHAT.writeTo(store.ownerOf(agent))
              : CHAT.replyPlaceholder
          }
          testID="thread-composer"
          autoFocus={!narrow}
        />
      ) : (
        <OnlySome />
      )}
    </div>
  );
}

export function Channel({
  channel,
  thread,
}: {
  channel: string;
  thread?: string | null;
}) {
  const narrow = useNarrow();
  const { navigate } = useApp();
  const { state, me, board, actions, feed } = useChat();
  const list = state.lists[channel];
  const read = useRead(
    actions && board ? () => actions.openChannel(channel) : null,
    [channel, board, actions],
  );

  useEffect(() => {
    if (!actions) return undefined;
    actions.setActive({ channel, thread });
    return () => actions.setActive(null);
  }, [channel, thread, actions]);

  // A thread covers the channel: the rest of it is not being read then.
  const covered = !!thread;
  useEffect(() => {
    if (!actions) return undefined;
    actions.setCovered(covered);
    return () => actions.setCovered(false);
  }, [covered, actions]);

  // Reading: whatever arrives while you are looking is seen.
  const count = state.channels[channel]
    ? state.channels[channel].messages
    : null;
  const loaded = !!(list && list.loaded);
  // Looked at means its threads were read since the feed last began again: a list from before a gap
  // does not show what the board counts now (src/chat/chat-store.ts `listCurrent`).
  const current = store.listCurrent(state, channel);
  useEffect(() => {
    if (!actions || !loaded || !current || covered) return undefined;
    actions.markSeen(channel);
    // Back to this tab or window: what came while away is seen now.
    const back = () => actions.markSeen(channel);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [channel, count, loaded, current, actions, covered]);

  const openThread = (id: string) =>
    navigate(boardTo(board, { channel, thread: id }));

  // Refused for good (no access to this board): said once, as a panel with a way out, not a banner that
  // reads "reconnecting" for ever.
  if (feed && feed.fatal && feed.fatal.reason === "forbidden") {
    return (
      <StatePanel
        tone="warning"
        title={CHAT.noAccessTitle}
        detail={feed.fatal.message}
        testID="feed-fatal"
        actions={[
          { label: CHAT.reload, onPress: () => globalThis.location.reload() },
        ]}
      />
    );
  }

  if (!loaded) {
    const back = {
      label: CHAT.back,
      onPress: () => navigate(boardTo(board), { replace: true }),
    };
    // "Not here" is for a channel the board does not have; a network that failed is "could not load", with a retry.
    if (read.state === "failed")
      return (
        <StatePanel
          tone="warning"
          title={CHAT.couldNotLoad}
          detail={messageOf(read.error)}
          testID="channel-retry"
          actions={[{ label: CHAT.tryAgain, onPress: read.again }, back]}
        />
      );
    if (read.state === "missing")
      return (
        <StatePanel
          tone="warning"
          title={CHAT.notHere}
          detail={messageOf(read.error)}
          testID="channel-missing"
          actions={[back]}
        />
      );
    return <StatePanel busy title={CHAT.opening} testID="channel-loading" />;
  }

  if (thread)
    return <Conversation key={thread} channel={channel} id={thread} />;

  const title = store.titleOf(state, channel);
  const agent = store.channelAgent(channel);
  const mineAgent =
    agent &&
    store.ownerOf(agent).toLowerCase() === String(me || "").toLowerCase();
  if (agent && mineAgent)
    return (
      <NewConversation
        channel={channel}
        agent={agent}
        onBack={narrow ? () => navigate(boardTo(board)) : null}
      />
    );
  const threads = store.threadsOf(state, channel);
  const pending = store.pendingIn(state, channel, null);
  const empty = !threads.length && !pending.length;
  const notes = channel === TEAM_NOTES && !store.remoteOf(state);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Header
        channel={channel}
        onBack={() => navigate(boardTo(board, { page: "team" }))}
      />
      <Offline />
      <Timeline
        resetKey={channel}
        more={!!list.older}
        onOlder={() => opened(actions).older(channel)}
        testID="threads"
        header={
          <div
            className="flex flex-col items-center gap-2 px-6 py-8 text-center"
            data-testid={empty ? "channel-empty" : "channel-start"}
          >
            <p className="max-w-sm text-sm text-muted-foreground">
              {agent
                ? CHAT.agentChannelStart(
                    store.nameOf(state, agent),
                    store.ownerOf(agent),
                  )
                : notes
                  ? TEAM.notesStart
                  : CHAT.emptyChannel(title)}
            </p>
            {empty && !agent ? (
              <p className="max-w-sm text-xs text-muted-foreground">
                {notes ? TEAM.notesHint : CHAT.emptyHint}
              </p>
            ) : null}
          </div>
        }
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          {threads.map((t) => (
            <div key={t.root.id} data-testid="thread-row" data-id={t.root.id}>
              <Message
                m={t.root}
                head
                me={me}
                thread={t}
                onThread={() => openThread(t.root.id)}
              />
            </div>
          ))}
          {pending.map((p) => (
            <Pending key={p.key} p={p} />
          ))}
        </div>
      </Timeline>
      {agent ? null : !writable(state.me?.can ?? null, channel) ? (
        <OnlySome />
      ) : (
        <Composer
          channel={channel}
          placeholder={CHAT.composer(title)}
          autoFocus={!narrow}
        />
      )}
    </div>
  );
}
