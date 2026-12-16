// src/main.tsx -- the app: the providers, the shell and the routes.
//
//   /login                     the one route anyone may load
//   /                          the board last open here, or the workspace's own
//   /boards/:board             a board: on a phone its channel list; on a wide
//                              screen the channel you had open last, or its first
//   /boards/:board/c/<channel> one channel (its path may hold slashes);
//                              `?thread=<message>` opens a thread beside it or
//                              (on a phone) instead of it
//   /boards/:board/inbox       what is waiting on me there (src/inbox.ts)
//   /boards/:board/search      words in its messages (?q=)
//   /boards/:board/tasks       its tasks: take one, finish it, give it back (src/tasks.ts)
//   /boards/:board/access?of=<channel>   who can read a channel, and the apps that post in it
//   /agents                    the agents: ?tab=now (default), reviews, history
//   /reviews/:id               one review: its files, its comments, its decision (src/review/Review.tsx)
//   /settings                  You: the account, the permissions (one card per service your agents and
//                              this app use; `?connected=` / `?connect_error=`, where the service's
//                              consent page returns, land here), notifications, appearance, the state
//   /pod /overview /review /activity   the old addresses of /agents (now / now / reviews / history)
//
// A board's pages are under `/boards`, never `/b`: that prefix is the boards'
// API, which the app's worker forwards (apps/client/pages/_worker.js).
//
// The four places are Home (a board's list), Inbox, Agents and You: a bar along
// the bottom on a phone (src/app/Tabs.tsx), the foot of the channel list on a
// wide screen. A channel, a thread and a search are full screen on a phone and
// hide the bar.

import { StrictMode, Suspense, lazy, useEffect, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { Redirect, Route, Switch, useLocation, useSearch } from 'wouter';
import { MessagesSquare } from 'lucide-react';

import './index.css';
import './app/theme.ts';
import { Toaster } from '@clankerlabs/common/ui';
import { AppProvider, useApp } from '@/app/AppContext.tsx';
import { GatewaysProvider } from '@/app/Gateways.tsx';
import { isGatewayId } from '@/gateways.ts';
import { ChatGate } from '@/app/Gate.tsx';
import { Login } from '@/app/Login.tsx';
import { StatePanel, type StatePanelAction } from '@clankerlabs/common/ui';
import { boardAt, useNarrow, useViewportHeight } from '@/app/hooks.ts';
import { ChatProvider, useChat } from '@/chat/ChatProvider.tsx';
import { Channel } from '@/chat/Channel.tsx';
import { Create } from '@/chat/Create.tsx';
import { FirstRun } from '@/chat/FirstRun.tsx';
import { Sidebar } from '@/chat/Sidebar.tsx';
import { PhoneTabs } from '@/app/Tabs.tsx';
import * as store from '@/chat-store.ts';
import { attention } from '@/inbox.ts';
import { boardPath, parseBoardPath } from '@/view.ts';
import { APP_NAME, CHAT, LOGIN, LOGIN_PATH, TITLES } from '@/copy.ts';

// The screens away from the channel load when first opened, so the first
// channel on a phone does not wait for them.
function named<K extends string, P>(load: () => Promise<Record<K, ComponentType<P>>>, name: K) {
  return lazy(() => load().then((m) => ({ default: m[name] })));
}
const Settings = named(() => import('@/app/Settings.tsx'), 'Settings');
const Inbox = named(() => import('@/app/Inbox.tsx'), 'Inbox');
const Agents = named(() => import('@/app/Agents.tsx'), 'Agents');
const ReviewPage = named(() => import('@/review/Review.tsx'), 'ReviewPage');
const Search = named(() => import('@/app/Search.tsx'), 'Search');
const Tasks = named(() => import('@/app/Tasks.tsx'), 'Tasks');
const ChannelSettings = named(() => import('@/app/ChannelSettings.tsx'), 'ChannelSettings');

// The tab's title: the screen, and in front the count of what wants you --
// the questions waiting and the mentions not read (inbox.ts `attention`) -- so
// a background tab says so.
function useDocumentTitle() {
  const [path] = useLocation();
  const { state } = useChat();
  const count = attention(state);
  const at = parseBoardPath(path);
  const titles: Readonly<Record<string, string | undefined>> = TITLES;
  const leaf = at ? (at.channel ? store.titleOf(state, at.channel) : titles[`/${at.page || ''}`] || at.board) : titles[path] || null;
  useEffect(() => {
    const base = leaf ? `${leaf} · ${APP_NAME}` : APP_NAME;
    document.title = count ? `(${count}) ${base}` : base;
  }, [leaf, count]);
}

// The Agents screen, but the consent page's return (`?connected=<name>`, `?connect_error=<code>`) is
// about the permissions, which are on You: an old address with that query is sent there.
function AgentsRoute() {
  const search = useSearch();
  const p = new URLSearchParams(search);
  if (p.has('connected') || p.has('connect_error')) return <Redirect to={`/settings?${search}`} replace />;
  return (
    <ChatGate>
      <Agents />
    </ChatGate>
  );
}

function NotFound() {
  const { navigate } = useApp();
  return <StatePanel testID="not-found" title="Not found" body="There is nothing at this address." actions={[{ label: CHAT.back, onPress: () => navigate('/', { replace: true }) }]} />;
}

type BoardPage = NonNullable<Parameters<typeof boardPath>[1]>['page'];

// `/`, and the old addresses of the inbox and search: the board this browser shows.
function ToBoard({ page = null }: { page?: BoardPage }) {
  const { board, setCreating } = useChat();
  const search = useSearch();
  if (board) return <Redirect to={`${boardPath(board, { page })}${page && search ? `?${search}` : ''}`} replace />;
  return <StatePanel testID="no-board" icon={<MessagesSquare className="size-10 text-primary" />} title={CHAT.noBoardTitle} body={CHAT.noBoardBody} actions={[{ label: CHAT.newBoard, variant: 'default', testID: 'no-board-new', onPress: () => setCreating('board') }]} />;
}

// A board's home: the list on a phone; on a wide screen where you were, else the first place to be.
function BoardHome() {
  const narrow = useNarrow();
  const { settings } = useApp();
  const { board, agentsHere, sidebar: sb } = useChat();
  if (narrow) return <Sidebar full />;
  const last = settings && settings.last ? parseBoardPath(settings.last) : null;
  if (last && last.board === board && last.channel) return <Redirect to={boardPath(board, { channel: last.channel })} replace />;
  const first = sb.channels[0] ? sb.channels[0].path : agentsHere && sb.myAgents[0] ? store.agentChannel(sb.myAgents[0].id) : null;
  if (first) return <Redirect to={boardAt(board, { channel: first })} replace />;
  return <FirstRun />;
}

// Everything under /boards/<board>: the address is read here, because a
// channel's path holds slashes of its own.
function BoardRoute() {
  const [path] = useLocation();
  const { navigate } = useApp();
  const { board, missing, defaultBoard, boards, createBoard } = useChat();
  const params = new URLSearchParams(useSearch());
  const at = parseBoardPath(path);
  if (!at) return <NotFound />;
  // `missing` holds only for a named board.
  if (missing && board) {
    // No such board. The team's own can be made here; any other is a wrong address.
    const own = board === defaultBoard;
    const actions: StatePanelAction[] = [];
    if (own) actions.push({ label: CHAT.createThisBoard, variant: 'default', testID: 'board-create', onPress: () => createBoard(board).catch(() => {}) });
    if (boards && boards.length && !own) actions.push({ label: CHAT.back, onPress: () => navigate('/', { replace: true }) });
    return <StatePanel testID="board-missing" tone="warning" title={CHAT.noSuchBoard(board)} body={own ? CHAT.noSuchBoardOwn : null} actions={actions} />;
  }
  if (at.channel) return <Channel channel={at.channel} thread={params.get('thread') || null} />;
  if (at.page === 'inbox') return <Inbox />;
  if (at.page === 'search') return <Search />;
  if (at.page === 'tasks') return <Tasks />;
  if (at.page === 'access') {
    const of = params.get('of');
    return of ? <ChannelSettings channel={of} /> : <NotFound />;
  }
  if (!at.page) return <BoardHome />;
  return <NotFound />;
}

function Shell({ login }: { login: boolean }) {
  useViewportHeight();
  useDocumentTitle();
  const { authReady, navigate } = useApp();
  const { ready, board, creating, setCreating } = useChat();
  const narrow = useNarrow();
  if (login) return <Login />;
  if (!authReady) {
    return <StatePanel testID="auth-checking" busy title={LOGIN.checking} />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="shell-body">
      <div className="flex min-h-0 flex-1">
        {!narrow && ready ? <Sidebar /> : null}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Suspense fallback={<StatePanel busy title={CHAT.loading} />}>
            <Switch>
              <Route path="/settings"><Settings /></Route>
              <Route path="/agents"><AgentsRoute /></Route>
              <Route path="/pod"><Redirect to="/agents?tab=now" replace /></Route>
              <Route path="/overview"><Redirect to="/agents?tab=now" replace /></Route>
              <Route path="/review"><Redirect to="/agents?tab=reviews" replace /></Route>
              <Route path="/reviews/:id"><ChatGate><ReviewPage /></ChatGate></Route>
              <Route path="/activity"><Redirect to="/agents?tab=history" replace /></Route>
              <Route path="/inbox"><ChatGate><ToBoard page="inbox" /></ChatGate></Route>
              <Route path="/search"><ChatGate><ToBoard page="search" /></ChatGate></Route>
              <Route path="/boards/*"><ChatGate><BoardRoute /></ChatGate></Route>
              <Route path="/"><ChatGate><ToBoard /></ChatGate></Route>
              <Route><NotFound /></Route>
            </Switch>
          </Suspense>
        </main>
      </div>
      {narrow ? <PhoneTabs /> : null}
      <Create
        kind={creating}
        onClose={() => setCreating(null)}
        onCreated={(made) => {
          setCreating(null);
          navigate('board' in made ? boardPath(made.board) : boardAt(board, { channel: made.channel }));
        }}
      />
    </div>
  );
}

// The app of one gateway: home's (`gateway` is '') or another team's under `/g/<id>`, where the router's base
// is that prefix, so every screen below reads its own paths (`/boards/ops`) as it always did. A person's
// gateways are listed once above both, so the switcher and the inbox span them (src/app/Gateways.tsx).
function Scope({ gateway = '', login = false }: { gateway?: string; login?: boolean }) {
  return (
    <AppProvider key={gateway || 'home'} paused={login} gateway={gateway}>
      <ChatProvider>
        <Shell login={login} />
      </ChatProvider>
      <Toaster />
    </AppProvider>
  );
}

function Root() {
  const [path] = useLocation();
  const login = path === LOGIN_PATH;
  return (
    <GatewaysProvider enabled={!login}>
      <Switch>
        <Route path="/g/:gw" nest>
          {(p) => (isGatewayId(p.gw) ? <Scope gateway={p.gw} /> : <StatePanel testID="not-found" title="Not found" body="There is nothing at this address." />)}
        </Route>
        <Route>
          <Scope login={login} />
        </Route>
      </Switch>
    </GatewaysProvider>
  );
}

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('the page has no #root');
createRoot(rootElement).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
