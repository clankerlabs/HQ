// src/main.tsx -- the app: the providers, the shell and the routes.
//
//   /login                     the one route anyone may load
//   /                          Home, on the workspace's own board: where my agents answer
//   /boards/:board             Home: the one list; on a wide screen, beside it, a new conversation. Another
//                              space's opens its Team
//   /boards/:board/c/<channel> one channel (its path may hold slashes); `?thread=<message>` opens one
//                              conversation instead of it
//   /boards/:board/team        Team: the people, the channels, the tasks
//   /boards/:board/search      words in its messages (?q=)
//   /boards/:board/access?of=<channel>   who can read a channel, and the apps that post in it
//   /team/:login               one person: their agents, and what the two did
//   /reviews/:id               one review: its files, its comments, its decision (src/review/review-view.tsx)
//   /you                       You, with /you/connectors (where a service's consent page returns, with
//                              `?connected=` / `?connect_error=`), /you/automations and /you/agent
//
// A board's pages are under `/boards`, never `/b`: that prefix is the boards'
// API, which the app's worker forwards (apps/client/pages/_worker.ts).
//
// Which of the three places (Home, Team, You) an address is in, and whether the phone's bar shows
// there, is one table: src/app/places.ts. The map for people is docs/app.md.

import {
  StrictMode,
  Suspense,
  lazy,
  useEffect,
  type ComponentType,
} from "react";
import { createRoot } from "react-dom/client";
import { Redirect, Route, Switch, useLocation, useSearch } from "wouter";
import { MessagesSquare } from "lucide-react";

import "./index.css";
import "./device/theme.ts";
import { Toaster } from "@clankerlabs/common/ui";
import { AppProvider, useApp } from "@/app/app-context.tsx";
import { isGatewayId } from "@/api/gateways.ts";
import { ChatGate } from "@/app/gate.tsx";
import { Login } from "@/session/login.tsx";
import { StatePanel, type StatePanelAction } from "@clankerlabs/common/ui";
import { boardAt, useNarrow, useViewportHeight } from "@/app/hooks.ts";
import { ChatProvider, useChat } from "@/chat/chat-provider.tsx";
import { Channel } from "@/chat/channel.tsx";
import { Create } from "@/team/create.tsx";
import { FirstRun } from "@/home/first-run.tsx";
import { Sidebar } from "@/home/sidebar.tsx";
import { PhoneTabs } from "@/app/tabs.tsx";
import * as store from "@/chat/chat-store.ts";
import { GatewaysProvider, useManyBoards } from "@/team/gateways.tsx";
import { usePush } from "@/device/push.ts";
import { useMyAgent } from "@/chat/use-ask.ts";
import { useWaiting } from "@/home/use-waiting.ts";
import { boardPath, parseBoardPath } from "@/team/workspace.ts";
import { APP_NAME, CHAT, LOGIN, LOGIN_PATH, TITLES } from "@/copy/index.ts";

// The screens away from the channel load when first opened, so the first
// channel on a phone does not wait for them.
function named<K extends string, P>(
  load: () => Promise<Record<K, ComponentType<P>>>,
  name: K,
) {
  return lazy(() => load().then((m) => ({ default: m[name] })));
}
const AccountPage = named(
  () => import("@/connectors/account-page.tsx"),
  "AccountPage",
);
const AppInstalled = named(
  () => import("@/connectors/app-installed.tsx"),
  "AppInstalled",
);
const AppMade = named(() => import("@/connectors/app-made.tsx"), "AppMade");
const AccountReturn = named(
  () => import("@/connectors/account-return.tsx"),
  "AccountReturn",
);
const Approve = named(() => import("@/connectors/approve.tsx"), "Approve");
const ApproveRun = named(
  () => import("@/connectors/approve.tsx"),
  "ApproveRun",
);
const ManageApp = named(
  () => import("@/connectors/manage-app.tsx"),
  "ManageApp",
);
const AppCode = named(() => import("@/connectors/app-code.tsx"), "AppCode");
const WebhookPage = named(
  () => import("@/connectors/webhook-page.tsx"),
  "WebhookPage",
);
const ToolCalls = named(
  () => import("@/connectors/tool-calls.tsx"),
  "ToolCalls",
);
const Groups = named(() => import("@/connectors/groups.tsx"), "Groups");
const Team = named(() => import("@/team/team-view.tsx"), "Team");
const PersonPage = named(() => import("@/team/person.tsx"), "PersonPage");
const You = named(() => import("@/app/you.tsx"), "You");
const ConnectorsPage = named(() => import("@/app/you.tsx"), "ConnectorsPage");
const AutomationsPage = named(
  () => import("@/connectors/automations.tsx"),
  "AutomationsPage",
);
const MyAgent = named(() => import("@/team/my-agent.tsx"), "MyAgent");
const ReviewPage = named(
  () => import("@/review/review-view.tsx"),
  "ReviewPage",
);
const Search = named(() => import("@/app/search.tsx"), "Search");
const ChannelSettings = named(
  () => import("@/chat/channel-settings.tsx"),
  "ChannelSettings",
);

// The tab's title: the screen, and in front the count of what needs you (Home's own,
// src/home/use-waiting.ts), so a background tab says so.
function useDocumentTitle() {
  const [path] = useLocation();
  const { state } = useChat();
  const { count } = useWaiting();
  const at = parseBoardPath(path);
  const titles: Readonly<Record<string, string | undefined>> = TITLES;
  const leaf = at
    ? at.channel
      ? store.titleOf(state, at.channel)
      : titles[`/${at.page || ""}`] || at.board
    : titles[path] || null;
  useEffect(() => {
    const base = leaf ? `${leaf} · ${APP_NAME}` : APP_NAME;
    document.title = count ? `(${count}) ${base}` : base;
  }, [leaf, count]);
  // The same count on the app's icon, where the phone or computer shows one.
  useEffect(() => {
    navigator.setAppBadge?.(count)?.catch(() => {});
  }, [count]);
}

function NotFound() {
  const { navigate } = useApp();
  return (
    <StatePanel
      testID="not-found"
      title={CHAT.noPage}
      body={CHAT.noPageBody}
      actions={[
        { label: CHAT.back, onPress: () => navigate("/", { replace: true }) },
      ]}
    />
  );
}

type BoardPage = NonNullable<Parameters<typeof boardPath>[1]>["page"];

// `/`, and the addresses of Team and of the search that name no board (src/chat/chat-provider.tsx says which it is).
function ToBoard({ page = null }: { page?: BoardPage }) {
  const { board, setCreating } = useChat();
  const search = useSearch();
  if (board)
    return (
      <Redirect
        to={`${boardPath(board, { page })}${page === "search" && search ? `?${search}` : ""}`}
        replace
      />
    );
  return (
    <StatePanel
      testID="no-board"
      icon={<MessagesSquare className="size-10 text-primary" />}
      title={CHAT.noBoardTitle}
      body={CHAT.noBoardBody}
      actions={[
        {
          label: CHAT.newBoard,
          variant: "default",
          testID: "no-board-new",
          onPress: () => setCreating("board"),
        },
      ]}
    />
  );
}

// A board's home: the list on a phone; beside it on a wide screen, a new conversation with my agent.
function BoardHome() {
  const narrow = useNarrow();
  const { board, homeBoard, agentsHere, sidebar: sb } = useChat();
  const { agent } = useMyAgent();
  // Home is one, and another space is its channels and tasks.
  if (board && board !== homeBoard)
    return <Redirect to={boardPath(board, { page: "team" })} replace />;
  if (narrow) return <Sidebar full />;
  if (agent && agentsHere)
    return <Channel channel={store.agentChannel(agent.id)} thread={null} />;
  // With no agent the list stands beside the team's channels: none is opened, and so read, by itself.
  return sb.channels.length && board ? (
    <Redirect to={boardPath(board, { page: "team" })} replace />
  ) : (
    <FirstRun />
  );
}

// Everything under /boards/<board>: the address is read here, because a
// channel's path holds slashes of its own.
function BoardRoute() {
  const [path] = useLocation();
  const { navigate } = useApp();
  const { board, phase, defaultBoard, boards, createBoard } = useChat();
  const params = new URLSearchParams(useSearch());
  const at = parseBoardPath(path);
  if (!at) return <NotFound />;
  if (phase === "missing" && board) {
    // No such board. The team's own can be made here; any other is a wrong address.
    const own = board === defaultBoard;
    const actions: StatePanelAction[] = [];
    if (own)
      actions.push({
        label: CHAT.createThisBoard,
        variant: "default",
        testID: "board-create",
        onPress: () => createBoard(board).catch(() => {}),
      });
    if (boards && boards.length && !own)
      actions.push({
        label: CHAT.back,
        onPress: () => navigate("/", { replace: true }),
      });
    return (
      <StatePanel
        testID="board-missing"
        tone="warning"
        title={CHAT.noSuchBoard(board)}
        body={own ? CHAT.noSuchBoardOwn : null}
        actions={actions}
      />
    );
  }
  if (at.channel)
    return (
      <Channel channel={at.channel} thread={params.get("thread") || null} />
    );
  if (at.page === "search") return <Search />;
  if (at.page === "team") return <Team />;
  if (at.page === "access") {
    const of = params.get("of");
    return of ? <ChannelSettings channel={of} /> : <NotFound />;
  }
  if (!at.page) return <BoardHome />;
  return <NotFound />;
}

/**
 * The team's connectors are the person's and their agents' from the moment they open the app: nobody turns them on.
 * Where it does not work it is said in Settings, which tries it again.
 */
function useLinked() {
  const { api, me, gateway } = useApp();
  const login = gateway ? null : (me?.login ?? null);
  useEffect(() => {
    if (login) api.link().catch(() => {});
  }, [api, login]);
}

function Shell({ login }: { login: boolean }) {
  useViewportHeight();
  useDocumentTitle();
  usePush();
  const { authReady, navigate } = useApp();
  const { ready, board, boards, creating, setCreating } = useChat();
  useManyBoards(!!boards && boards.length > 1);
  const narrow = useNarrow();
  useLinked();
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
              <Route path="/you">
                <You />
              </Route>
              <Route path="/you/connectors">
                <ConnectorsPage />
              </Route>
              <Route path="/you/automations">
                <AutomationsPage />
              </Route>
              <Route path="/you/agent">
                <ChatGate>
                  <MyAgent />
                </ChatGate>
              </Route>
              <Route path="/team">
                <ChatGate>
                  <ToBoard page="team" />
                </ChatGate>
              </Route>
              <Route path="/team/:login">
                {(at) => (
                  <ChatGate>
                    <PersonPage key={at.login} login={at.login} />
                  </ChatGate>
                )}
              </Route>
              <Route path="/reviews/:id">
                <ChatGate>
                  <ReviewPage />
                </ChatGate>
              </Route>
              <Route path="/account/return">
                <AccountReturn />
              </Route>
              <Route path="/account/installed">
                <AppInstalled />
              </Route>
              <Route path="/account/:integration/:connection/app">
                {(at) => (
                  <AppMade
                    integration={at.integration}
                    connection={at.connection}
                  />
                )}
              </Route>
              <Route path="/account/:integration/:connection">
                {(at) => (
                  <AccountPage
                    key={at.connection}
                    integration={at.integration}
                    connection={at.connection}
                  />
                )}
              </Route>
              <Route path="/approve/run/:id">
                {(at) => <ApproveRun key={at.id} id={at.id} />}
              </Route>
              <Route path="/manage/:integration/activity">
                {(at) => <ToolCalls integration={at.integration} />}
              </Route>
              <Route path="/manage/:integration/groups">
                {(at) => <Groups integration={at.integration} />}
              </Route>
              <Route path="/manage/:integration/apps/:app">
                {(at) => (
                  <ManageApp
                    key={at.app}
                    integration={at.integration}
                    app={at.app}
                  />
                )}
              </Route>
              <Route path="/manage/:integration/apps/:app/code">
                {(at) => (
                  <AppCode
                    key={at.app}
                    integration={at.integration}
                    app={at.app}
                  />
                )}
              </Route>
              <Route path="/manage/:integration/apps/:app/webhooks/:webhook">
                {(at) => (
                  <WebhookPage
                    key={at.webhook}
                    integration={at.integration}
                    app={at.app}
                    webhook={at.webhook}
                  />
                )}
              </Route>
              <Route path="/approve/:id">
                {(at) => <Approve key={at.id} id={at.id} />}
              </Route>
              <Route path="/search">
                <ChatGate>
                  <ToBoard page="search" />
                </ChatGate>
              </Route>
              <Route path="/boards/*">
                <ChatGate>
                  <BoardRoute />
                </ChatGate>
              </Route>
              <Route path="/">
                <ChatGate>
                  <ToBoard />
                </ChatGate>
              </Route>
              <Route>
                <NotFound />
              </Route>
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
          navigate(
            "board" in made
              ? boardPath(made.board, { page: "team" })
              : boardAt(board, { channel: made.channel }),
          );
        }}
      />
    </div>
  );
}

// The app of one gateway: home's (`gateway` is '') or another team's under `/g/<id>`, where the router's base
// is that prefix, so every screen below reads its own paths (`/boards/ops`) as it always did. A person's
// gateways are listed once above both, so the switcher and the inbox span them (src/team/gateways.tsx).
function Scope({
  gateway = "",
  login = false,
}: {
  gateway?: string;
  login?: boolean;
}) {
  return (
    <AppProvider key={gateway || "home"} paused={login} gateway={gateway}>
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
          {(p) =>
            isGatewayId(p.gw) ? (
              <Scope gateway={p.gw} />
            ) : (
              <StatePanel
                testID="not-found"
                title={CHAT.noPage}
                body={CHAT.noPageBody}
              />
            )
          }
        </Route>
        <Route>
          <Scope login={login} />
        </Route>
      </Switch>
    </GatewaysProvider>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("the page has no #root");
createRoot(rootElement).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
