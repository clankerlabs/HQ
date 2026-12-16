// src/chat/Channel.tsx -- one channel of a board: its header, its threads
// (the one written in last at the bottom, each with the run answering there
// and its reply count), the composer that starts a thread, and (beside it on
// a wide screen, instead of it on a phone) one thread with its replies and
// the composer that replies.
//
// An agent's own channel (`agents/<owner>/<agent>`) is a channel like any
// other; whatever is written there is addressed to that agent.

import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Hash, MessageSquareReply, Settings, WifiOff, X } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { rows } from '@/chat-view.ts';
import { openFailure } from '@/open-state.ts';
import { CHAT, SHARING } from '@/copy.ts';
import { boardPath, plural, type BoardPathOptions } from '@/view.ts';
import { useApp } from '@/app/AppContext.tsx';
import { useNarrow } from '@/app/hooks.ts';
import { StatePanel } from '@clankerlabs/common/ui';
import { opened, useChat } from './ChatProvider.tsx';
import { Composer } from './Composer.tsx';
import { messageOf } from './failure.ts';
import { Message, Pending } from './Message.tsx';
import { DayDivider, Timeline } from './Timeline.tsx';
import { Who } from './Identity.tsx';
import type { ThreadRow } from '@/chat-store.ts';

const AGENT_STATUS: Readonly<Record<string, string>> = CHAT.agentStatus;

// Where a board's page is: a screen of a board always has one open; home is where a missing one would go.
const boardTo = (board: string | null, opts?: BoardPathOptions): string => (board ? boardPath(board, opts) : '/');

function Header({ channel, onBack }: { channel: string; onBack: (() => void) | null }) {
  const { me, state, board } = useChat();
  const { navigate } = useApp();
  const agent = store.channelAgent(channel);
  const status = agent ? store.agentState(state, agent) : null;
  const c = state.channels[channel];
  const line = agent
    ? `${(status && AGENT_STATUS[status]) || status} · @${agent}`
    : c && typeof c.threads === 'number'
      ? plural(c.threads, 'thread')
      : '';
  const mine = agent && store.ownerOf(agent).toLowerCase() === String(me || '').toLowerCase();
  return (
    <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border bg-background px-2 pt-[env(safe-area-inset-top)] sm:px-3" data-testid="channel-header">
      {onBack ? (
        <Button variant="ghost" size="icon" onClick={onBack} data-testid="channel-back" aria-label={CHAT.back}>
          <ArrowLeft className="size-5" />
        </Button>
      ) : null}
      <div className="flex min-w-0 flex-1 items-center gap-3 py-1.5 pl-1">
        {agent ? (
          <Who id={agent} size="size-9" status={status} />
        ) : (
          <span className="flex size-9 shrink-0 items-center justify-center border border-border bg-secondary text-subtle-foreground"><Hash className="size-4" /></span>
        )}
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-[15px] font-semibold" data-testid="channel-title">{store.titleOf(state, channel)}</span>
          {line ? <span className="truncate text-xs text-muted-foreground" data-testid={agent ? 'channel-status' : undefined}>{line}</span> : null}
          {mine && store.agentAuth(state, agent) === 'needed' ? (
            <span className="truncate text-xs text-warning" data-testid="channel-signin">{CHAT.signInHint}</span>
          ) : null}
        </span>
      </div>
      {/* Who can read a channel, and the apps that post in it: an agent's own channel has neither. */}
      {!agent ? (
        <Button variant="ghost" size="icon" onClick={() => navigate(boardTo(board, { page: 'access', of: channel }))} data-testid="channel-settings" aria-label={SHARING.button} title={SHARING.button}>
          <Settings className="size-5" />
        </Button>
      ) : null}
    </header>
  );
}

function PaneHeader({ title, icon, onClose, narrow }: { title: string; icon: ReactNode; onClose: () => void; narrow: boolean }) {
  return (
    <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border px-2 pt-[env(safe-area-inset-top)] sm:px-3">
      {narrow ? (
        <Button variant="ghost" size="icon" onClick={onClose} data-testid="pane-back" aria-label={CHAT.back}>
          <ArrowLeft className="size-5" />
        </Button>
      ) : (
        <span className="pl-2 text-muted-foreground">{icon}</span>
      )}
      <span className="label flex-1 truncate text-xs">{title}</span>
      {!narrow ? (
        <Button variant="ghost" size="icon" onClick={onClose} data-testid="pane-close" aria-label={CHAT.close}>
          <X className="size-5" />
        </Button>
      ) : null}
    </header>
  );
}

// One thread: its first message, every reply a person reads, and the composer.
// `id` may be any message of the thread (a link from the inbox names the
// question, not the root): the thread around it is read, and its root shown.
function ThreadPane({ channel, id }: { channel: string; id: string }) {
  const narrow = useNarrow();
  const { state, me, actions, board } = useChat();
  const { navigate } = useApp();
  const [missing, setMissing] = useState<unknown>(null); // what was thrown opening it
  const [attempt, setAttempt] = useState(0);
  const known = state.messages[id];
  const root = known && known.re ? known.re : id;
  useEffect(() => {
    setMissing(null);
    if (actions) actions.openThread(id).catch((e: unknown) => setMissing(e || new Error('')));
  }, [id, actions, attempt]);
  const list = store.thread(state, root);
  const newest = list.at(-1)?.id ?? null;
  // Read up to its newest message, while I am looking (the inbox's read position).
  useEffect(() => {
    if (newest && actions) actions.threadSeen(root);
  }, [root, newest, actions]);
  const agent = store.channelAgent(channel);
  // On a phone the thread is its own screen and the message it hangs from stays
  // pinned at the top (as in Slack) while the replies scroll under it. It is
  // capped, and scrolls inside itself, so a long one never leaves the replies
  // and the composer without room when the keyboard is up.
  const first = list[0];
  const pinned = narrow && first && first.id === root ? first : null;
  const shown = pinned ? list.slice(1) : list;
  if (missing && !list.length) {
    const back = { label: CHAT.back, onPress: () => navigate(boardTo(board, { channel }), { replace: true }) };
    // Not there is final; a failed read has a way to try again.
    return openFailure(missing) === 'retry' ? (
      <StatePanel tone="warning" title={CHAT.couldNotLoad} detail={messageOf(missing)} testID="thread-retry" actions={[{ label: CHAT.tryAgain, onPress: () => setAttempt((n) => n + 1) }, back]} />
    ) : (
      <StatePanel tone="warning" title={CHAT.notHere} detail={messageOf(missing)} testID="thread-missing" actions={[back]} />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {pinned ? (
        <div className="max-h-[30%] shrink-0 overflow-y-auto overscroll-contain border-b border-border bg-card/40 pb-1" data-testid="thread-parent">
          <Message m={pinned} head me={me} inThread />
        </div>
      ) : null}
      <Timeline testID={`thread-${root}`} more={store.hasOlderReplies(state, root)} onOlder={() => opened(actions).olderReplies(root)} moreLabel={CHAT.loadEarlierReplies}>
        {rows(shown, { now: Date.now() }).map((r) =>
          r.type === 'day' ? <DayDivider key={r.key} label={r.label} /> : <Message key={r.key} m={r.message} head={r.head} me={me} inThread />,
        )}
        {store.pendingIn(state, channel, root).map((p) => <Pending key={p.key} p={p} />)}
      </Timeline>
      <Composer channel={channel} re={root} placeholder={agent ? CHAT.replyAgentPlaceholder : CHAT.replyPlaceholder} testID="thread-composer" />
    </div>
  );
}

export function Channel({ channel, thread }: { channel: string; thread?: string | null }) {
  const narrow = useNarrow();
  const { remember, navigate } = useApp();
  const { state, me, board, actions, live, feed, side } = useChat();
  const list = state.lists[channel];
  const [error, setError] = useState<unknown>(null); // what was thrown opening it
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!actions) return undefined;
    actions.setActive({ channel, thread });
    return () => actions.setActive(null);
  }, [channel, thread, actions]);

  useEffect(() => {
    if (!actions) return;
    if (!board) return;
    remember({ board, last: boardPath(board, { channel }) }).catch(() => {});
    setError(null);
    actions.openChannel(channel).catch((e: unknown) => setError(e || new Error('')));
  }, [channel, board, actions, attempt]);

  // On a phone a thread covers the channel; it is not being read then.
  const covered = narrow && !!thread;
  useEffect(() => {
    if (!actions) return undefined;
    actions.setCovered(covered);
    return () => actions.setCovered(false);
  }, [covered, actions]);

  // Reading: whatever arrives while you are looking is seen.
  const count = state.channels[channel] ? state.channels[channel].messages : null;
  const loaded = !!(list && list.loaded);
  // Looked at means its threads were read since the feed last began again: a list from before a gap
  // does not show what the board counts now (src/chat-store.ts `listCurrent`).
  const current = store.listCurrent(state, channel);
  useEffect(() => {
    if (!actions || !loaded || !current || covered) return undefined;
    actions.markSeen(channel);
    // Back to this tab or window: what came while away is seen now.
    const back = () => actions.markSeen(channel);
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [channel, count, loaded, current, actions, covered]);

  const openThread = (id: string) => navigate(boardTo(board, { channel, thread: id }));
  const close = () => navigate(boardTo(board, { channel }), { replace: true });

  // Refused for good (no access to this board): said once, as a panel with a way out, not a banner that
  // reads "reconnecting" for ever.
  if (feed && feed.fatal && feed.fatal.reason === 'forbidden') {
    return <StatePanel tone="warning" title={CHAT.noAccessTitle} detail={feed.fatal.message} testID="feed-fatal" actions={[{ label: CHAT.reload, onPress: () => globalThis.location.reload() }]} />;
  }

  if (error && !loaded) {
    const back = { label: CHAT.back, onPress: () => navigate(boardTo(board), { replace: true }) };
    // "Not here" is for a channel the board does not have; a network that failed is "could not load", with a retry.
    return openFailure(error) === 'retry' ? (
      <StatePanel tone="warning" title={CHAT.couldNotLoad} detail={messageOf(error)} testID="channel-retry" actions={[{ label: CHAT.tryAgain, onPress: () => setAttempt((n) => n + 1) }, back]} />
    ) : (
      <StatePanel tone="warning" title={CHAT.notHere} detail={messageOf(error)} testID="channel-missing" actions={[back]} />
    );
  }
  if (!loaded) return <StatePanel busy title={CHAT.opening} testID="channel-loading" />;

  const title = store.titleOf(state, channel);
  const agent = store.channelAgent(channel);
  const mineAgent = agent && store.ownerOf(agent).toLowerCase() === String(me || '').toLowerCase();
  const threads = store.threadsOf(state, channel);
  const pending = store.pendingIn(state, channel, null);
  const empty = !threads.length && !pending.length;
  const main = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Header channel={channel} onBack={narrow ? () => navigate(boardTo(board)) : null} />
      {side && side.fatal ? (
        <div className="flex items-center gap-2 border-b border-border border-l-[3px] border-l-warning bg-card px-4 py-2 label text-warning" data-testid="side-fatal">
          <WifiOff className="size-3.5" />
          {CHAT.sideLost}
        </div>
      ) : null}
      {!live.live && live.error ? (
        <div className="flex items-center gap-2 border-b border-border border-l-[3px] border-l-warning bg-card px-4 py-2 label text-warning" data-testid="offline">
          <WifiOff className="size-3.5" />
          {CHAT.offline}
        </div>
      ) : null}
      <Timeline
        resetKey={channel}
        more={!!list.older}
        onOlder={() => opened(actions).older(channel)}
        testID="threads"
        header={
          <div className="flex flex-col items-center gap-2 px-6 py-8 text-center" data-testid={empty ? 'channel-empty' : 'channel-start'}>
            {agent ? <Who id={agent} size="size-16" /> : (
              <span className="flex size-16 items-center justify-center border border-border bg-secondary text-subtle-foreground"><Hash className="size-7" /></span>
            )}
            <span className="label text-sm">{title}</span>
            <p className="max-w-sm text-sm text-muted-foreground">{agent ? CHAT.agentChannelStart(store.nameOf(state, agent)) : CHAT.emptyChannel(title)}</p>
            <p className="max-w-sm text-xs text-muted-foreground">{agent ? CHAT.agentChannelHint : CHAT.emptyHint}</p>
          </div>
        }
      >
        {threads.map((t) => (
          <div key={t.root.id} data-testid="thread-row" data-id={t.root.id} className={cn(thread === t.root.id && 'bg-primary/5')}>
            {/* The thread open beside the list shows its run there: not twice. */}
            <Message m={t.root} head me={me} thread={thread === t.root.id ? { ...t, run: null } : t} onThread={() => openThread(t.root.id)} />
          </div>
        ))}
        {pending.map((p) => <Pending key={p.key} p={p} />)}
      </Timeline>
      {mineAgent && empty ? <p className="px-4 pb-1 text-xs text-muted-foreground">{CHAT.slashHelp}</p> : null}
      <Composer channel={channel} placeholder={agent ? CHAT.composerAgent(store.nameOf(state, agent)) : CHAT.composer(title)} autoFocus={!narrow && !thread} />
    </div>
  );

  const pane = thread ? (
    <>
      <PaneHeader title={CHAT.thread} icon={<MessageSquareReply className="size-4" />} onClose={close} narrow={narrow} />
      <ThreadPane channel={channel} id={thread} />
    </>
  ) : null;

  if (narrow) return pane ? <div className="flex min-h-0 flex-1 flex-col" data-testid="pane">{pane}</div> : main;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {main}
      {pane ? <aside className="flex min-h-0 w-[420px] shrink-0 flex-col border-l border-border bg-background" data-testid="pane">{pane}</aside> : null}
    </div>
  );
}
